import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { ensureLocalV3Schema } from '../../src/db/local-schema-bootstrap.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaNames = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

async function schemaSources() {
  return Promise.all(schemaNames.map(async (name) => ({ name, sql: await readFile(resolve(root, 'db/design', name), 'utf8') })));
}

test('local schema bootstrap initializes only an empty target, seeds auth, and rejects silent drift', async () => {
  const db = new PGlite();
  try {
    const sources = await schemaSources();
    const initialized = await ensureLocalV3Schema(db, sources);
    assert.equal(initialized.status, 'initialized');
    assert.equal((await db.query('SELECT version FROM madar_v3_local_schema_state WHERE id=1')).rows[0].version, 2);
    assert.deepEqual(initialized.authorization, { roles: 3, permissions: 16, admin_grants: 16 });

    const repeated = await ensureLocalV3Schema(db, sources);
    assert.equal(repeated.status, 'already-current');
    assert.equal(repeated.fingerprint, initialized.fingerprint);
    assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM roles WHERE code IN ('admin', 'operations', 'rep')")).rows[0].count, 3);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM users')).rows[0].count, 0);

    const changed = sources.map((source) => source.name === schemaNames[0] ? { ...source, sql: source.sql + '\n-- changed' } : source);
    await assert.rejects(() => ensureLocalV3Schema(db, changed), (error) => error.code === 'LOCAL_SCHEMA_MIGRATION_REQUIRED');
  } finally {
    await db.close();
  }
});

test('local schema bootstrap refuses an untracked non-empty database', async () => {
  const db = new PGlite();
  try {
    await db.exec('CREATE TABLE users (id UUID PRIMARY KEY)');
    const sources = await schemaSources();
    await assert.rejects(() => ensureLocalV3Schema(db, sources), (error) => error.code === 'LOCAL_SCHEMA_STATE_MISSING');
    assert.equal((await db.query("SELECT COUNT(*)::int AS count FROM information_schema.tables WHERE table_schema='public'")).rows[0].count, 1);
  } finally {
    await db.close();
  }
});
