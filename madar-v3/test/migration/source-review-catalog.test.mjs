import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createSyntheticMigrationManifest, runSyntheticMigration } from '../../src/migration/synthetic-import.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const supportedSyntheticTables = new Set(['clients', 'machines', 'employees']);
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

test('all source catalog tables without an approved synthetic rule are classified as review-only', async () => {
  const catalog = JSON.parse(await readFile(resolve(root, 'db/design/SOURCE-REVIEW-CATALOG.json'), 'utf8'));
  assert.equal(catalog.status, 'schema-review-only');
  assert.deepEqual(catalog.totals, {
    sourceFieldRows: 1889,
    uniqueTableNames: 168,
    sourceFamilies: 2,
    mappingStates: {
      'SAME-NAME-REVIEW': 562,
      'REVIEW-FIELD': 1268,
      'ARCHIVE-REVIEW': 23,
      'SPLIT-REVIEW': 36
    }
  });

  const sourceTables = Object.keys(catalog.tables).filter((table) => !supportedSyntheticTables.has(table));
  assert.ok(sourceTables.length > 0);
  const tables = Object.fromEntries(sourceTables.map((table, index) => [table, [{
    id: `SYN-CATALOG-${index + 1}`,
    probe_field: `sensitive-row-value-${index + 1}`
  }]]));
  const fixture = {
    manifest: createSyntheticMigrationManifest({
      sourceSystem: 'synthetic-catalog-coverage',
      batchKey: 'review-catalog-coverage-v1',
      tables
    }),
    tables
  };

  const db = new PGlite();
  try {
    for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
    const result = await runSyntheticMigration(db, fixture);
    assert.equal(result.status, 'partial');
    assert.equal(result.imported.length, 0);
    assert.equal(result.reused.length, 0);
    assert.equal(result.unresolvedIssues, sourceTables.length);
    assert.deepEqual(result.tables.map((table) => table.sourceTable).sort(), [...sourceTables].sort());
    assert.ok(result.tables.every((table) => table.targetTable === null && table.status === 'unmapped'
      && table.issueCount === 1 && table.exceptionCounts.REVIEW_TABLE === 1));

    const issueRows = await db.query(`
      SELECT issue_code, redacted_evidence::text AS evidence
      FROM reconciliation_issues WHERE batch_id=$1
    `, [result.batchId]);
    assert.equal(issueRows.rows.length, sourceTables.length);
    assert.ok(issueRows.rows.every((row) => row.issue_code === 'REVIEW_TABLE'));
    assert.doesNotMatch(JSON.stringify(issueRows.rows), /sensitive-row-value/);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM source_id_map WHERE batch_id=$1', [result.batchId])).rows[0].count, 0);

    const replay = await runSyntheticMigration(db, fixture);
    assert.equal(replay.unresolvedIssues, sourceTables.length);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM reconciliation_issues WHERE batch_id=$1', [result.batchId])).rows[0].count, sourceTables.length);
  } finally {
    await db.close();
  }
});
