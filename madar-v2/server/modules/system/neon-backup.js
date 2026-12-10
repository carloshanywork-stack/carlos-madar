import { createReadStream, createWriteStream } from 'node:fs';
import { readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { getPgPool } from '../../database/neon-connection.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import {
  deleteFromGDrive,
  isGDriveConfigured,
  listGDriveFolder,
  uploadToGDrive,
} from '../gdrive-storage.js';

/**
 * MADAR V2 — Neon PostgreSQL → Google Drive backup snapshot.
 *
 * Exports every `public` table as newline-delimited JSON, gzip-compresses it
 * and stores it under `DB-Backups/neon-<timestamp>.json.gz` in Google Drive.
 * Old snapshots are pruned according to NEON_BACKUP_RETENTION_DAYS.
 *
 * The snapshot is streamed to a temporary file so memory stays flat even for
 * large tables (audit_log, rep_location_points, ...), then uploaded with a
 * resumable Drive session.
 */

export const NEON_BACKUP_FOLDER = 'DB-Backups';
const PAGE_SIZE = 2000;
const SNAPSHOT_PREFIX = 'neon-';
const SNAPSHOT_SUFFIX = '.json.gz';

function quoteIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function timestampLabel(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

async function listSnapshotTables(pool) {
  const result = await pool.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);
  return result.rows.map((row) => row.table_name);
}

async function tableHasNumericIdColumn(pool, table) {
  const result = await pool.query(
    `SELECT data_type FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'id'`,
    [table],
  );
  return ['bigint', 'integer', 'smallint'].includes(result.rows[0]?.data_type ?? '');
}

async function exportTable(pool, table, write) {
  const hasId = await tableHasNumericIdColumn(pool, table);
  let lastId = null;
  let pages = 0;

  for (;;) {
    let sql;
    const params = [];
    if (hasId) {
      sql = `SELECT COALESCE(json_agg(t ORDER BY t.id), '[]'::json)::text AS rows
             FROM (
               SELECT * FROM ${quoteIdentifier(table)}
               WHERE ($1::bigint IS NULL OR id > $1)
               ORDER BY id
               LIMIT ${PAGE_SIZE}
             ) t`;
      params.push(lastId);
    } else {
      sql = `SELECT COALESCE(json_agg(t), '[]'::json)::text AS rows
             FROM ${quoteIdentifier(table)} t`;
    }

    const result = await pool.query(sql, params);
    const rows = JSON.parse(result.rows[0]?.rows ?? '[]');
    if (rows.length === 0) break;

    pages += 1;
    await write(`${JSON.stringify({ table, page: pages, rows })}\n`);

    if (!hasId || rows.length < PAGE_SIZE) break;
    lastId = rows.at(-1).id;
  }

  return pages;
}

/**
 * Stream a full NDJSON snapshot into a gzip temporary file.
 * @returns {Promise<{ path: string, size: number, tables: string[], pages: number }>}
 */
async function writeSnapshotToTempFile() {
  const pool = getPgPool();
  const tables = await listSnapshotTables(pool);
  const tempPath = join(tmpdir(), `madar-neon-backup-${randomUUID()}.json.gz`);
  const startedAt = new Date();
  const gzip = createGzip({ level: 9 });
  const filePromise = pipeline(gzip, createWriteStream(tempPath));

  const write = (line) => new Promise((resolve, reject) => {
    gzip.write(line, (error) => (error ? reject(error) : resolve()));
  });

  let pages = 0;
  try {
    await write(`${JSON.stringify({
      format: 'madar-neon-ndjson',
      version: 1,
      createdAt: startedAt.toISOString(),
      tables,
    })}\n`);
    for (const table of tables) {
      pages += await exportTable(pool, table, write);
    }
    await write(`${JSON.stringify({ format: 'madar-neon-ndjson', end: true, pages })}\n`);
    gzip.end();
    await filePromise;
  } catch (error) {
    gzip.destroy();
    await filePromise.catch(() => {});
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }

  const metadata = await stat(tempPath);
  return { path: tempPath, size: metadata.size, tables, pages };
}

/**
 * Back up the Neon database to Google Drive.
 *
 * @param {{ retentionDays?: number, dryRun?: boolean }} [options]
 */
export async function backupNeonToGDrive({ retentionDays, dryRun = false } = {}) {
  if (!isNeonEnabled()) {
    throw new Error('Neon PostgreSQL is not enabled (DATABASE_URL is unset).');
  }
  if (!isGDriveConfigured()) {
    throw new Error('Google Drive is not configured; cannot store the Neon backup.');
  }

  const startedAt = Date.now();
  const fileName = `${SNAPSHOT_PREFIX}${timestampLabel()}.json.gz`;
  const remotePath = `${NEON_BACKUP_FOLDER}/${fileName}`;
  const snapshot = await writeSnapshotToTempFile();

  try {
    if (dryRun) {
      return {
        dryRun: true,
        remotePath,
        localPath: snapshot.path,
        size: snapshot.size,
        tables: snapshot.tables.length,
        pages: snapshot.pages,
        durationMs: Date.now() - startedAt,
      };
    }

    const uploaded = await uploadToGDrive(
      remotePath,
      { stream: createReadStream(snapshot.path), size: snapshot.size },
      'application/gzip',
    );

    const retention = Number.parseInt(
      retentionDays ?? process.env.NEON_BACKUP_RETENTION_DAYS ?? '30',
      10,
    );
    const pruned = Number.isFinite(retention) && retention > 0
      ? await pruneOldSnapshots(retention)
      : 0;

    return {
      remotePath,
      fileId: uploaded.id,
      size: snapshot.size,
      tables: snapshot.tables.length,
      pages: snapshot.pages,
      pruned,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    await rm(snapshot.path, { force: true }).catch(() => {});
  }
}

/** Delete Google Drive snapshots older than the retention window. */
export async function pruneOldSnapshots(retentionDays) {
  const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  const files = await listGDriveFolder(NEON_BACKUP_FOLDER);
  let deleted = 0;
  for (const file of files) {
    if (!file.name.startsWith(SNAPSHOT_PREFIX) || !file.name.endsWith(SNAPSHOT_SUFFIX)) continue;
    const modified = file.modifiedTime ? Date.parse(file.modifiedTime) : 0;
    if (modified >= cutoff) continue;
    await deleteFromGDrive(`${NEON_BACKUP_FOLDER}/${file.name}`);
    deleted += 1;
  }
  return deleted;
}

/** Remove snapshot temp files left behind by a crashed process. */
export async function cleanupStaleSnapshotFiles() {
  const directory = tmpdir();
  const entries = await readdir(directory).catch(() => []);
  let removed = 0;
  for (const entry of entries) {
    if (entry.startsWith('madar-neon-backup-') && entry.endsWith('.json.gz')) {
      await rm(join(directory, entry), { force: true }).catch(() => {});
      removed += 1;
    }
  }
  return removed;
}
