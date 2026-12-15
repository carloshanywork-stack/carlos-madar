import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createSyntheticRehearsalFixture } from '../src/migration/synthetic-rehearsal-fixture.mjs';
import { createSyntheticMigrationManifest, runSyntheticMigration } from '../src/migration/synthetic-import.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const catalog = JSON.parse(await readFile(resolve(root, 'db/design/SOURCE-REVIEW-CATALOG.json'), 'utf8'));
const supportedTables = new Set(['clients', 'machines', 'employees']);
const reviewTableNames = Object.keys(catalog.tables).filter((table) => !supportedTables.has(table)).sort();
const reviewTables = Object.fromEntries(reviewTableNames.map((table, index) => [table, [{
  id: 'SYN-CATALOG-' + (index + 1),
  probe_field: 'synthetic-review-row-value-' + (index + 1)
}]]));
const reviewFixture = {
  manifest: createSyntheticMigrationManifest({
    sourceSystem: 'synthetic-catalog-coverage',
    batchKey: 'review-catalog-coverage-v1',
    tables: reviewTables
  }),
  tables: reviewTables
};

async function createTarget() {
  const db = new PGlite();
  for (const file of schemaFiles) {
    await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  }
  return db;
}

async function rehearseTarget(targetName) {
  const db = await createTarget();
  try {
    const fixture = createSyntheticRehearsalFixture();
    const first = await runSyntheticMigration(db, fixture);
    const second = await runSyntheticMigration(db, fixture);
    assert.equal(first.status, 'completed');
    assert.equal(first.imported.length, 3);
    assert.equal(first.reused.length, 0);
    assert.equal(first.unresolvedIssues, 0);
    assert.equal(second.status, 'completed');
    assert.equal(second.imported.length, 0);
    assert.equal(second.reused.length, 3);
    assert.equal(second.unresolvedIssues, 0);

    const reviewFirst = await runSyntheticMigration(db, reviewFixture);
    assert.equal(reviewFirst.status, 'partial');
    assert.equal(reviewFirst.imported.length, 0);
    assert.equal(reviewFirst.reused.length, 0);
    assert.equal(reviewFirst.unresolvedIssues, reviewTableNames.length);
    assert.deepEqual(reviewFirst.tables.map((table) => table.sourceTable).sort(), reviewTableNames);
    assert.ok(reviewFirst.tables.every((table) => table.targetTable === null
      && table.status === 'unmapped'
      && table.issueCount === 1
      && table.exceptionCounts.REVIEW_TABLE === 1));
    const issueRows = await db.query(
      'SELECT issue_code, source_table, redacted_evidence::text AS evidence FROM reconciliation_issues WHERE batch_id=$1 ORDER BY source_table',
      [reviewFirst.batchId]
    );
    assert.equal(issueRows.rows.length, reviewTableNames.length);
    assert.ok(issueRows.rows.every((row) => row.issue_code === 'REVIEW_TABLE'));
    assert.deepEqual(issueRows.rows.map((row) => row.source_table), reviewTableNames);
    assert.doesNotMatch(JSON.stringify(issueRows.rows), /synthetic-review-row-value/);

    const reviewReplay = await runSyntheticMigration(db, reviewFixture);
    assert.equal(reviewReplay.status, 'partial');
    assert.equal(reviewReplay.unresolvedIssues, reviewTableNames.length);
    const issueCount = await db.query(
      'SELECT COUNT(*)::int AS count FROM reconciliation_issues WHERE batch_id=$1',
      [reviewFirst.batchId]
    );
    assert.equal(issueCount.rows[0].count, reviewTableNames.length);

    const target = await db.query(
      'SELECT (SELECT COUNT(*)::int FROM clients) AS clients, ' +
      '(SELECT COUNT(*)::int FROM machines) AS machines, ' +
      '(SELECT COUNT(*)::int FROM employees) AS employees, ' +
      '(SELECT COUNT(*)::int FROM source_id_map) AS source_maps, ' +
      '(SELECT COUNT(*)::int FROM reconciliation_issues) AS issues'
    );
    assert.deepEqual(target.rows[0], {
      clients: 1,
      machines: 1,
      employees: 1,
      source_maps: 3,
      issues: reviewTableNames.length
    });

    return {
      target: targetName,
      mappedFixture: {
        firstRun: { imported: first.imported.length, reused: first.reused.length, issues: first.unresolvedIssues },
        replay: { imported: second.imported.length, reused: second.reused.length, issues: second.unresolvedIssues }
      },
      reviewCatalog: {
        sourceFieldRows: catalog.totals.sourceFieldRows,
        catalogTables: catalog.totals.uniqueTableNames,
        explicitlySupportedSyntheticTables: supportedTables.size,
        reviewOnlyTables: reviewTableNames.length,
        classifiedAsReviewOnly: issueRows.rows.length,
        replayedIssueCount: issueCount.rows[0].count,
        sensitiveValuesPersisted: false
      },
      targetCounts: target.rows[0]
    };
  } finally {
    await db.close();
  }
}

const targets = [
  await rehearseTarget('isolated-memory-target-A'),
  await rehearseTarget('isolated-memory-target-B')
];
assert.deepEqual(targets[0].mappedFixture, targets[1].mappedFixture);
assert.deepEqual(targets[0].reviewCatalog, targets[1].reviewCatalog);
assert.deepEqual(targets[0].targetCounts, targets[1].targetCounts);

process.stdout.write(JSON.stringify({
  mode: 'two-independent-in-memory-synthetic-targets',
  targets,
  independentRebuildsMatch: true,
  historicalSnapshotAvailable: false,
  realHistoricalReconciliationVerified: false,
  sourceData: 'synthetic fixtures only; no filesystem paths, URLs, databases or secrets accepted'
}, null, 2) + '\n');
