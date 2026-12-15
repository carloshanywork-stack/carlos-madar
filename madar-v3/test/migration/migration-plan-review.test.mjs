import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createSyntheticMigrationManifest, runSyntheticMigration } from '../../src/migration/synthetic-import.mjs';
import { createMigrationPlanReviewFixture } from '../../scripts/fixtures/migration-plan-review-fixture.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

test('Card 04 split, merge, finance, stock, file, credential and outbox patterns stay review-only', async () => {
  const { tables, secretMarkers } = createMigrationPlanReviewFixture();
  const sourceRowCount = Object.values(tables).reduce((total, rows) => total + rows.length, 0);
  const fixture = {
    manifest: createSyntheticMigrationManifest({
      sourceSystem: 'synthetic-migration-plan-review',
      batchKey: 'migration-plan-review-v1',
      tables
    }),
    tables
  };
  const db = new PGlite();

  try {
    for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));

    const first = await runSyntheticMigration(db, fixture);
    assert.equal(first.status, 'partial');
    assert.equal(first.imported.length, 0);
    assert.equal(first.reused.length, 0);
    assert.equal(first.unresolvedIssues, sourceRowCount);
    assert.deepEqual(first.tables.filter((table) => Object.hasOwn(tables, table.sourceTable)).map((table) => table.sourceTable).sort(), Object.keys(tables).sort());
    assert.ok(first.tables.filter((table) => Object.hasOwn(tables, table.sourceTable)).every((table) =>
      table.targetTable === null && table.status === 'unmapped' && table.issueCount === tables[table.sourceTable].length
      && table.importedCount === 0 && table.reusedCount === 0));

    const issueQuery = [
      'SELECT source_table, source_id, issue_code, redacted_evidence::text AS evidence',
      'FROM reconciliation_issues',
      'WHERE batch_id=$1',
      'ORDER BY source_table, source_id'
    ].join('\n');
    const issues = await db.query(issueQuery, [first.batchId]);
    assert.equal(issues.rows.length, sourceRowCount);
    assert.ok(issues.rows.every((row) => row.issue_code === 'REVIEW_TABLE'));
    assert.doesNotMatch(JSON.stringify(issues.rows), new RegExp(secretMarkers.join('|')));

    const reportsQuery = [
      'SELECT source_table, source_row_count, imported_count, reused_count, issue_count, status',
      'FROM migration_batch_tables',
      'WHERE batch_id=$1',
      'ORDER BY source_table'
    ].join('\n');
    const reports = await db.query(reportsQuery, [first.batchId]);
    assert.deepEqual(reports.rows, Object.keys(tables).sort().map((sourceTable) => ({
      source_table: sourceTable,
      source_row_count: tables[sourceTable].length,
      imported_count: 0,
      reused_count: 0,
      issue_count: tables[sourceTable].length,
      status: 'unmapped'
    })));

    const targetQuery = [
      'SELECT',
      '  (SELECT COUNT(*)::int FROM clients) AS clients,',
      '  (SELECT COUNT(*)::int FROM machines) AS machines,',
      '  (SELECT COUNT(*)::int FROM employees) AS employees,',
      '  (SELECT COUNT(*)::int FROM source_id_map) AS source_maps'
    ].join('\n');
    const targetRows = await db.query(targetQuery);
    assert.deepEqual(targetRows.rows[0], { clients: 0, machines: 0, employees: 0, source_maps: 0 });

    const second = await runSyntheticMigration(db, fixture);
    assert.equal(second.status, 'partial');
    assert.equal(second.imported.length, 0);
    assert.equal(second.reused.length, 0);
    assert.equal(second.unresolvedIssues, sourceRowCount);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM reconciliation_issues WHERE batch_id=$1', [first.batchId])).rows[0].count, sourceRowCount);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM migration_batches')).rows[0].count, 1);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM source_id_map')).rows[0].count, 0);
  } finally {
    await db.close();
  }
});
