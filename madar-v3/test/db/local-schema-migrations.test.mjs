import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { ensureLocalV3Schema, fingerprintLocalSchema } from '../../src/db/local-schema-bootstrap.mjs';
import { migrateLocalV3SchemaV2, LOCAL_V3_SCHEMA_V1_FINGERPRINT } from '../../src/db/local-schema-migrations.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const names = ['POSTGRES-SCHEMA-DRAFT.sql', 'POSTGRES-FINANCE-DRAFT.sql', 'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql', 'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'];

async function schemaSources() {
  return Promise.all(names.map(async (name) => ({ name, sql: await readFile(resolve(root, 'db/design', name), 'utf8') })));
}

test('local schema v1 to v2 migration only changes report note-selection checks and is repeatable', async () => {
  const db = new PGlite();
  try {
    const sources = await schemaSources();
    for (const source of sources) await db.exec(source.sql);
    await db.exec(`
      ALTER TABLE report_selections DROP CONSTRAINT report_selections_check;
      ALTER TABLE report_selections DROP CONSTRAINT report_selections_selection_kind_check;
      ALTER TABLE report_selections ADD CONSTRAINT report_selections_selection_kind_check
        CHECK (selection_kind IN ('photo','reason','action'));
      ALTER TABLE report_selections ADD CONSTRAINT report_selections_check CHECK (
        (selection_kind='photo' AND file_id IS NOT NULL AND reason_version_id IS NULL AND action_type_id IS NULL)
        OR (selection_kind='reason' AND file_id IS NULL AND reason_version_id IS NOT NULL AND action_type_id IS NULL)
        OR (selection_kind='action' AND file_id IS NULL AND reason_version_id IS NULL AND action_type_id IS NOT NULL)
      );
      CREATE TABLE madar_v3_local_schema_state (id SMALLINT PRIMARY KEY CHECK (id=1), version INTEGER NOT NULL CHECK (version>0), fingerprint TEXT NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'), applied_at TIMESTAMPTZ NOT NULL);
      INSERT INTO madar_v3_local_schema_state VALUES (1,1,'${LOCAL_V3_SCHEMA_V1_FINGERPRINT}',NOW());
    `);
    const fingerprint = fingerprintLocalSchema(sources);
    const client = {
      async query(sql, params) { return db.query(sql, params); }
    };
    const migrated = await migrateLocalV3SchemaV2(client, fingerprint);
    assert.equal(migrated.status, 'migrated');
    assert.equal(migrated.version, 2);
    assert.deepEqual((await db.query('SELECT version, fingerprint FROM madar_v3_local_schema_state WHERE id=1')).rows[0], { version: 2, fingerprint });
    const checks = await db.query(`SELECT conname, pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid='report_selections'::regclass AND contype='c'`);
    assert.equal(checks.rows.filter((row) => row.definition.includes('internal_note')).length, 2);
    assert.equal((await migrateLocalV3SchemaV2(client, fingerprint)).status, 'already-current');
    assert.equal((await ensureLocalV3Schema(db, sources)).status, 'already-current');

    await db.query("UPDATE madar_v3_local_schema_state SET version=1, fingerprint=$1 WHERE id=1", ['a'.repeat(64)]);
    await assert.rejects(() => migrateLocalV3SchemaV2(client, fingerprint), (error) => error?.code === 'LOCAL_SCHEMA_MIGRATION_UNSUPPORTED');
  } finally {
    await db.close();
  }
});
