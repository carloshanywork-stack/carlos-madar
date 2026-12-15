import { execFile } from 'node:child_process';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { DomainError } from '../src/core/api-errors.mjs';
import { fingerprintLocalSchema } from '../src/db/local-schema-bootstrap.mjs';
import { migrateLocalV3SchemaV2, LOCAL_V3_SCHEMA_V1_FINGERPRINT } from '../src/db/local-schema-migrations.mjs';

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const localConnection = Object.freeze({ host: '127.0.0.1', port: 55432, user: 'madar_v3_test', ssl: false,
  connectionTimeoutMillis: 2_000, max: 1, application_name: 'madar-v3-local-schema-migration-v2' });
const database = 'madar_v3_local';
const schemaFiles = ['POSTGRES-SCHEMA-DRAFT.sql', 'POSTGRES-FINANCE-DRAFT.sql', 'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql', 'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'];

async function main() {
  const sources = await Promise.all(schemaFiles.map(async (name) => ({ name, sql: await readFile(resolve(root, 'db/design', name), 'utf8') })));
  const currentFingerprint = fingerprintLocalSchema(sources);
  const pool = new Pool({ ...localConnection, database });
  try {
    const boundary = await pool.query(`
      SELECT inet_server_addr()::text AS address, inet_server_port()::int AS port,
             current_database() AS database, current_user AS username
    `);
    const endpoint = boundary.rows[0];
    if (!['127.0.0.1', '127.0.0.1/32'].includes(endpoint?.address) || endpoint.port !== 55432
        || endpoint.database !== database || endpoint.username !== localConnection.user) {
      throw new Error('Local V3 schema migration rejected an unexpected database boundary.');
    }
    const state = await pool.query('SELECT version, fingerprint FROM madar_v3_local_schema_state WHERE id=1');
    const current = state.rows[0];
    if (current?.version === 2 && current.fingerprint === currentFingerprint) {
      process.stdout.write('MADAR V3 local schema already uses version 2. No backup or change was needed.\n');
      return;
    }
    if (current?.version !== 1 || current.fingerprint !== LOCAL_V3_SCHEMA_V1_FINGERPRINT) {
      throw new DomainError('LOCAL_SCHEMA_MIGRATION_UNSUPPORTED', 409, 'قاعدة V3 المحلية مش مطابقة لمصدر الترحيل المدعوم؛ ما حصلش أي تغيير.');
    }

    const toolRoot = resolve(root, '.tools', 'postgresql-18.7', 'pgsql', 'bin');
    const pgDump = resolve(toolRoot, 'pg_dump.exe');
    const dataRoot = resolve(root, '.local-data');
    const backupDirectory = resolve(dataRoot, 'schema-migration-backups');
    if (backupDirectory !== dataRoot && !backupDirectory.startsWith(dataRoot + sep)) throw new Error('Local schema backup path escaped the V3 data root.');
    await mkdir(backupDirectory, { recursive: true });
    const backupFile = join(backupDirectory, `madar_v3_local-v1-${randomUUID()}.dump`);
    await execFileAsync(pgDump, ['--format=custom', '--no-owner', '--no-privileges', '--file', backupFile,
      '--host', localConnection.host, '--port', String(localConnection.port), '--username', localConnection.user, '--dbname', database],
    { cwd: root, windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 });
    const backup = await stat(backupFile);
    if (!backup.isFile() || backup.size === 0) throw new Error('Local V3 schema migration backup is empty. No schema change was made.');

    const client = await pool.connect();
    try {
      const result = await migrateLocalV3SchemaV2(client, currentFingerprint);
      process.stdout.write(`MADAR V3 local schema ${result.status}; version=${result.version}; backup=${backupFile}; backupBytes=${backup.size}.\n`);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  process.stderr.write(`MADAR V3 local schema migration failed: ${error?.code ?? 'LOCAL_SCHEMA_MIGRATION_FAILED'}\n`);
  process.exitCode = 1;
});
