import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Pool } from 'pg';

const execFileAsync = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const localConnection = Object.freeze({
  host: '127.0.0.1', port: 55432, user: 'madar_v3_test', ssl: false,
  connectionTimeoutMillis: 2_000, max: 1, application_name: 'madar-v3-recovery-rehearsal'
});
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

function safeGeneratedDatabaseName(prefix, nonce) {
  const name = `${prefix}_${process.pid}_${nonce}`;
  if (!/^madar_v3_recovery_(?:source|restored)_\d+_[a-f0-9]{8}$/.test(name)) {
    throw new Error('Recovery rehearsal database name escaped its allowlist.');
  }
  return name;
}

async function openPool(database) {
  return new Pool({ ...localConnection, database });
}

async function verifyLoopback(pool, expectedDatabase) {
  const result = await pool.query(`
    SELECT inet_server_addr()::text AS address, inet_server_port()::int AS port,
           current_database() AS database, current_user AS username
  `);
  const row = result.rows[0];
  assert.ok(['127.0.0.1', '127.0.0.1/32'].includes(row?.address));
  assert.equal(row.port, 55432);
  assert.equal(row.database, expectedDatabase);
  assert.equal(row.username, localConnection.user);
}

async function schemaCounts(pool) {
  const result = await pool.query(`
    SELECT
      (SELECT COUNT(*)::int FROM information_schema.tables WHERE table_schema='public') AS tables,
      (SELECT COUNT(*)::int FROM information_schema.columns WHERE table_schema='public') AS columns,
      (SELECT COUNT(*)::int FROM pg_constraint c JOIN pg_class r ON r.oid=c.conrelid JOIN pg_namespace n ON n.oid=r.relnamespace WHERE n.nspname='public') AS constraints,
      (SELECT COUNT(*)::int FROM pg_indexes WHERE schemaname='public') AS indexes
  `);
  return result.rows[0];
}

export async function rehearseLocalRecovery() {
  const nonce = randomUUID().replaceAll('-', '').slice(0, 8);
  const sourceDatabase = safeGeneratedDatabaseName('madar_v3_recovery_source', nonce);
  const restoredDatabase = safeGeneratedDatabaseName('madar_v3_recovery_restored', nonce);
  const toolRoot = resolve(root, '.tools', 'postgresql-18.7', 'pgsql', 'bin');
  const pgDump = resolve(toolRoot, 'pg_dump.exe');
  const pgRestore = resolve(toolRoot, 'pg_restore.exe');
  const dataRoot = resolve(root, '.local-data');
  const temporaryRoot = await mkdtemp(join(dataRoot, 'recovery-rehearsal-'));
  const temporaryFull = resolve(temporaryRoot);
  if (!temporaryFull.startsWith(dataRoot + '\\')) throw new Error('Recovery artifact path escaped the V3 data root.');
  const dumpFile = join(temporaryFull, 'synthetic-v3.dump');
  const admin = await openPool('postgres');
  let sourcePool;
  let restoredPool;
  let sourceCreated = false;
  let restoredCreated = false;
  try {
    await verifyLoopback(admin, 'postgres');
    await admin.query(`CREATE DATABASE "${sourceDatabase}"`);
    sourceCreated = true;
    sourcePool = await openPool(sourceDatabase);
    await verifyLoopback(sourcePool, sourceDatabase);
    const client = await sourcePool.connect();
    try {
      await client.query('BEGIN');
      for (const file of schemaFiles) await client.query(await readFile(resolve(root, 'db', 'design', file), 'utf8'));
      await client.query(`CREATE TABLE recovery_probe (id UUID PRIMARY KEY, payload JSONB NOT NULL)`);
      await client.query('INSERT INTO recovery_probe (id,payload) VALUES ($1,$2::jsonb)', [randomUUID(), JSON.stringify({ source: 'synthetic-only', count: 3 })]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    const sourceCounts = await schemaCounts(sourcePool);
    assert.equal(sourceCounts.tables, 155);
    const toolArgs = ['--format=custom', '--no-owner', '--no-privileges', '--file', dumpFile,
      '--host', localConnection.host, '--port', String(localConnection.port), '--username', localConnection.user, '--dbname', sourceDatabase];
    await execFileAsync(pgDump, toolArgs, { cwd: root, windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 });
    const dumpInfo = await stat(dumpFile);
    assert.ok(dumpInfo.size > 0);
    await admin.query(`CREATE DATABASE "${restoredDatabase}"`);
    restoredCreated = true;
    const restoreArgs = ['--exit-on-error', '--no-owner', '--no-privileges', '--host', localConnection.host,
      '--port', String(localConnection.port), '--username', localConnection.user, '--dbname', restoredDatabase, dumpFile];
    await execFileAsync(pgRestore, restoreArgs, { cwd: root, windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 });
    restoredPool = await openPool(restoredDatabase);
    await verifyLoopback(restoredPool, restoredDatabase);
    assert.deepEqual(await schemaCounts(restoredPool), sourceCounts);
    const restoredProbe = await restoredPool.query('SELECT payload FROM recovery_probe');
    assert.deepEqual(restoredProbe.rows[0]?.payload, { source: 'synthetic-only', count: 3 });
    return Object.freeze({
      mode: 'local-loopback-synthetic-postgres-only',
      sourceDatabaseCreated: sourceCreated,
      restoredDatabaseCreated: restoredCreated,
      schema: sourceCounts,
      dumpBytes: dumpInfo.size,
      probe: restoredProbe.rows[0].payload,
      cleanup: 'temporary databases and dump removed'
    });
  } finally {
    await sourcePool?.end().catch(() => {});
    await restoredPool?.end().catch(() => {});
    const cleanupFailures = [];
    for (const [database, created, allowlist] of [
      [restoredDatabase, restoredCreated, /^madar_v3_recovery_restored_\d+_[a-f0-9]{8}$/],
      [sourceDatabase, sourceCreated, /^madar_v3_recovery_source_\d+_[a-f0-9]{8}$/]
    ]) {
      if (!created) continue;
      if (!allowlist.test(database)) {
        cleanupFailures.push(`refused to drop database outside allowlist: ${database}`);
        continue;
      }
      try {
        await admin.query(`DROP DATABASE "${database}" WITH (FORCE)`);
        const remaining = await admin.query('SELECT 1 FROM pg_database WHERE datname=$1', [database]);
        if (remaining.rowCount !== 0) cleanupFailures.push(`database remains after drop: ${database}`);
      } catch (error) {
        cleanupFailures.push(`could not remove temporary database ${database}: ${error?.message ?? 'unknown error'}`);
      }
    }
    await admin.end().catch((error) => cleanupFailures.push(`could not close admin pool: ${error?.message ?? 'unknown error'}`));
    try {
      await rm(temporaryFull, { recursive: true, force: true });
    } catch (error) {
      cleanupFailures.push(`could not remove temporary dump folder: ${error?.message ?? 'unknown error'}`);
    }
    if (cleanupFailures.length) throw new Error(`Recovery rehearsal cleanup failed: ${cleanupFailures.join('; ')}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.stdout.write(JSON.stringify(await rehearseLocalRecovery(), null, 2) + '\n');
  } catch (error) {
    process.stderr.write(`Recovery rehearsal failed: ${error?.message ?? 'unknown error'}\n`);
    process.exitCode = 1;
  }
}
