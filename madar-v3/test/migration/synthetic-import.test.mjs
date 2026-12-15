import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createSyntheticMigrationManifest, runSyntheticMigration } from '../../src/migration/synthetic-import.mjs';
import { createSyntheticRehearsalFixture } from '../../src/migration/synthetic-rehearsal-fixture.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

async function createTarget() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  return db;
}

function createFixture(sourceSystem, batchKey, tables) {
  return { manifest: createSyntheticMigrationManifest({ sourceSystem, batchKey, tables }), tables };
}

const fixture = createSyntheticRehearsalFixture();

test('synthetic import maps stable IDs, is repeatable, and reports unknown fields without storing values', async () => {
  const db = await createTarget();
  try {
    const first = await runSyntheticMigration(db, fixture);
    assert.equal(first.status, 'completed');
    assert.equal(first.imported.length, 3);
    assert.equal(first.reused.length, 0);
    assert.equal(first.unresolvedIssues, 0);
    assert.deepEqual(first.tables.toSorted((left, right) => left.sourceTable.localeCompare(right.sourceTable)).map(({ sourceTable, targetTable, sourceRowCount, importedCount, reusedCount, issueCount, status }) => ({
      sourceTable, targetTable, sourceRowCount, importedCount, reusedCount, issueCount, status
    })), [
      { sourceTable: 'machines', targetTable: 'machines', sourceRowCount: 1, importedCount: 1, reusedCount: 0, issueCount: 0, status: 'completed' },
      { sourceTable: 'clients', targetTable: 'clients', sourceRowCount: 1, importedCount: 1, reusedCount: 0, issueCount: 0, status: 'completed' },
      { sourceTable: 'employees', targetTable: 'employees', sourceRowCount: 1, importedCount: 1, reusedCount: 0, issueCount: 0, status: 'completed' }
    ].sort((left, right) => left.sourceTable.localeCompare(right.sourceTable)));
    assert.ok(first.tables.every((table) => /^[0-9a-f]{64}$/.test(table.sourceContentSha256)));
    const importedMachine = await db.query("SELECT name_ar, legacy_area, legacy_area_name, latitude::text AS latitude, longitude::text AS longitude, geofence_radius_meters FROM machines WHERE code='ATM-001'");
    assert.deepEqual(importedMachine.rows[0], { name_ar: 'ماكينة تجريبية', legacy_area: 'Cairo', legacy_area_name: 'Test Area', latitude: '30.044400', longitude: '31.235700', geofence_radius_meters: 50 });
    const importedEmployee = await db.query("SELECT employee_code, full_name, start_date::text AS start_date, e.status, d.code AS department_code FROM employees e JOIN departments d ON d.id=e.department_id WHERE e.employee_code='LEGACY-31'");
    assert.deepEqual(importedEmployee.rows[0], {
      employee_code: 'LEGACY-31', full_name: 'Synthetic Technician', start_date: '2024-02-01', status: 'active', department_code: 'maintenance'
    });

    const countsBefore = await db.query('SELECT (SELECT COUNT(*)::int FROM clients) AS clients, (SELECT COUNT(*)::int FROM machines) AS machines, (SELECT COUNT(*)::int FROM employees) AS employees, (SELECT COUNT(*)::int FROM departments) AS departments, (SELECT COUNT(*)::int FROM source_id_map) AS maps');
    const second = await runSyntheticMigration(db, fixture);
    const countsAfter = await db.query('SELECT (SELECT COUNT(*)::int FROM clients) AS clients, (SELECT COUNT(*)::int FROM machines) AS machines, (SELECT COUNT(*)::int FROM employees) AS employees, (SELECT COUNT(*)::int FROM departments) AS departments, (SELECT COUNT(*)::int FROM source_id_map) AS maps');
    assert.equal(second.status, 'completed');
    assert.equal(second.imported.length, 0);
    assert.equal(second.reused.length, 3);
    assert.ok(second.tables.every((table) => table.reusedCount === 1 && table.importedCount === 0));
    assert.deepEqual(countsAfter.rows[0], countsBefore.rows[0]);
    const persistedReport = await db.query('SELECT source_row_count, imported_count, reused_count, issue_count, status FROM migration_batch_tables WHERE batch_id=$1 AND source_table=$2', [first.batchId, 'clients']);
    assert.deepEqual(persistedReport.rows[0], { source_row_count: 1, imported_count: 0, reused_count: 1, issue_count: 0, status: 'completed' });

    const unsupported = createFixture('synthetic-fixture-v1', 'review-demo-001', {
        clients: [
          { id: 'C-002', code: 'CL-002', name: 'Review Client', created_at: '2026-12-13T09:00:00Z', private_note: 'must never be copied', 'token=synthetic-secret': 'sensitive value' },
          { id: 'C-003', code: 'CL-003', name: 'Logo Review Client', created_at: '2026-12-13T09:15:00Z', logo_path: 'synthetic-file-ref-should-not-copy' },
          { code: 'CL-MISSING-1', name: 'Missing ID One', created_at: '2026-12-13T09:20:00Z' },
          { code: 'CL-MISSING-2', name: 'Missing ID Two', created_at: '2026-12-13T09:21:00Z' },
          { id: 'invalid synthetic secret', code: 'CL-BAD-ID', name: 'Invalid ID', created_at: '2026-12-13T09:22:00Z' }
        ],
        machines: [
          { id: 'M-ORPHAN', client_id: 'C-404', code: 'ATM-404', active: true, created_at: '2026-12-13T09:00:00Z', updated_at: '2026-12-13T09:00:00Z' },
          { id: 'M-PARTIAL-GPS', client_id: 'C-001', code: 'ATM-PARTIAL', active: true, latitude: 30.1, created_at: '2026-12-13T09:00:00Z', updated_at: '2026-12-13T09:00:00Z' }
        ],
        employees: [
          { id: '991', name: 'Synthetic Sensitive Employee', department: 'Finance', active: 1, created_at: '2026-12-13T09:30:00Z', base_salary_cents: 123456, national_id: 'synthetic-national-id', can_login: 1, user_id: 'synthetic-user-id' },
          { id: '992', name: 'Synthetic Unknown Department', department: 'Unknown', active: 1, created_at: '2026-12-13T09:31:00Z' }
        ],
        unknown_legacy_table: [{ id: 'X-001', opaque_value: 'not stored' }],
        maintenance_orders: [{ id: 'MO-001', client_id: 'C-001', amount_cents: 123456, api_token: 'synthetic-sensitive-row-value' }]
      });
    const partial = await runSyntheticMigration(db, unsupported);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.imported.length, 0);
    assert.equal(partial.unresolvedIssues, 11);
    const unmapped = partial.tables.find((table) => table.sourceTable === 'unknown_legacy_table');
    assert.equal(unmapped.targetTable, null);
    assert.equal(unmapped.status, 'unmapped');
    assert.equal(unmapped.exceptionCounts.UNMAPPED_TABLE, 1);
    const reviewOnly = partial.tables.find((table) => table.sourceTable === 'maintenance_orders');
    assert.equal(reviewOnly.targetTable, null);
    assert.equal(reviewOnly.status, 'unmapped');
    assert.equal(reviewOnly.exceptionCounts.REVIEW_TABLE, 1);
    const targetCount = await db.query("SELECT COUNT(*)::int AS count FROM clients WHERE client_code IN ('CL-002', 'CL-003')");
    assert.equal(targetCount.rows[0].count, 0);
    const issues = await db.query('SELECT issue_code, source_table, redacted_evidence::text AS evidence FROM reconciliation_issues WHERE batch_id=$1 ORDER BY source_table', [partial.batchId]);
    assert.deepEqual(issues.rows.map((row) => row.issue_code).sort(), [
      'INCOMPLETE_COORDINATE_PAIR', 'INVALID_SOURCE_ID', 'MISSING_FIELD', 'MISSING_FIELD',
      'ORPHAN_CLIENT', 'REVIEW_TABLE', 'SOURCE_FILE_REFERENCE_PRESENT', 'UNMAPPED_DEPARTMENT', 'UNMAPPED_FIELD', 'UNMAPPED_FIELD', 'UNMAPPED_TABLE'
    ]);
    assert.match(issues.rows.find((row) => row.issue_code === 'UNMAPPED_FIELD').evidence, /private_note/);
    assert.match(issues.rows.find((row) => row.issue_code === 'SOURCE_FILE_REFERENCE_PRESENT').evidence, /logo_path/);
    assert.match(issues.rows.find((row) => row.issue_code === 'UNMAPPED_FIELD').evidence, /unrecognized_field/);
    const reviewEvidence = JSON.parse(issues.rows.find((row) => row.issue_code === 'REVIEW_TABLE').evidence);
    assert.deepEqual(reviewEvidence.source_families, ['V2 PostgreSQL', 'legacy SQLite']);
    assert.equal(reviewEvidence.catalog_field_count > 0, true);
    assert.equal(reviewEvidence.observed_catalog_field_count > 0, true);
    assert.deepEqual(Object.keys(reviewEvidence.field_review_state_counts).sort(), ['REVIEW-FIELD', 'SAME-NAME-REVIEW']);
    assert.doesNotMatch(JSON.stringify(issues.rows), /must never be copied|not stored|synthetic-file-ref-should-not-copy|synthetic secret|sensitive value|synthetic-sensitive-row-value|123456/);
    await runSyntheticMigration(db, unsupported);
    const repeatedIssues = await db.query('SELECT COUNT(*)::int AS count FROM reconciliation_issues WHERE batch_id=$1', [partial.batchId]);
    assert.equal(repeatedIssues.rows[0].count, 11);
  } finally {
    await db.close();
  }
});

test('quarantines prototype-named tables and records each duplicate source row without importing either', async () => {
  const db = await createTarget();
  const tables = {
    clients: [
      { id: 'C-DUPLICATE', code: 'CL-DUP-1', name: 'Synthetic First', created_at: '2026-12-13T09:00:00Z' },
      { id: 'C-DUPLICATE', code: 'CL-DUP-2', name: 'Synthetic Second', created_at: '2026-12-13T09:01:00Z' }
    ],
    constructor: [{ id: 'legacy-row-1', api_token: 'synthetic-secret-must-not-persist' }]
  };
  const duplicateFixture = createFixture('synthetic-migration-safety', 'duplicate-and-prototype-v1', tables);

  try {
    const first = await runSyntheticMigration(db, duplicateFixture);
    assert.equal(first.status, 'partial');
    assert.equal(first.imported.length, 0);
    assert.equal(first.reused.length, 0);
    assert.equal(first.unresolvedIssues, 3);

    const clientReport = first.tables.find((table) => table.sourceTable === 'clients');
    assert.deepEqual({
      targetTable: clientReport.targetTable,
      sourceRowCount: clientReport.sourceRowCount,
      importedCount: clientReport.importedCount,
      issueCount: clientReport.issueCount,
      duplicateCount: clientReport.exceptionCounts.DUPLICATE_SOURCE_ID
    }, { targetTable: 'clients', sourceRowCount: 2, importedCount: 0, issueCount: 2, duplicateCount: 2 });

    const prototypeReport = first.tables.find((table) => table.sourceTable === 'constructor');
    assert.equal(prototypeReport.targetTable, null);
    assert.equal(prototypeReport.status, 'unmapped');
    assert.equal(prototypeReport.exceptionCounts.UNMAPPED_TABLE, 1);

    const issues = await db.query(`
      SELECT source_table, source_id, issue_code, redacted_evidence::text AS evidence
      FROM reconciliation_issues WHERE batch_id=$1 ORDER BY source_table, source_id
    `, [first.batchId]);
    const duplicateIssues = issues.rows.filter((row) => row.issue_code === 'DUPLICATE_SOURCE_ID');
    assert.equal(duplicateIssues.length, 2);
    assert.equal(new Set(duplicateIssues.map((row) => row.source_id)).size, 2);
    assert.ok(duplicateIssues.every((row) => row.source_id.startsWith('duplicate-')));
    assert.equal(issues.rows.find((row) => row.source_table === 'constructor').issue_code, 'UNMAPPED_TABLE');
    assert.doesNotMatch(JSON.stringify(issues.rows), /synthetic-secret-must-not-persist|Synthetic First|Synthetic Second|CL-DUP/);

    const targetCounts = await db.query(`
      SELECT (SELECT COUNT(*)::int FROM clients) AS clients,
             (SELECT COUNT(*)::int FROM source_id_map) AS maps
    `);
    assert.deepEqual(targetCounts.rows[0], { clients: 0, maps: 0 });

    const second = await runSyntheticMigration(db, duplicateFixture);
    assert.equal(second.status, 'partial');
    assert.equal(second.unresolvedIssues, 3);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM reconciliation_issues WHERE batch_id=$1', [first.batchId])).rows[0].count, 3);
  } finally {
    await db.close();
  }
});

test('synthetic importer rejects non-synthetic manifests and changed content under the same batch key', async () => {
  const db = await createTarget();
  try {
    await assert.rejects(() => runSyntheticMigration({ query() {}, exec() {} }, fixture), /explicit transaction/);
    await assert.rejects(() => runSyntheticMigration(db, {
      ...fixture,
      manifest: { ...fixture.manifest, databaseUrl: 'postgres://not-a-real-target' }
    }), /unsupported or missing fields/i);
    await assert.rejects(() => runSyntheticMigration(db, {
      ...fixture,
      manifest: { ...fixture.manifest, tableRules: { ...fixture.manifest.tableRules, clients: 'synthetic.clients.unreviewed' } }
    }), /not approved/i);
    await assert.rejects(() => runSyntheticMigration(db, {
      ...createFixture('synthetic-fixture-v1', 'forbidden-001', {}),
      manifest: { ...createSyntheticMigrationManifest({ sourceSystem: 'synthetic-fixture-v1', batchKey: 'forbidden-001', tables: {} }), synthetic: false }
    }), /synthetic=true/i);

    await runSyntheticMigration(db, fixture);
    const changed = structuredClone(fixture);
    changed.tables.clients[0].name = 'Changed after first batch';
    await assert.rejects(() => runSyntheticMigration(db, changed), /already bound to different/i);
    const changedSchema = structuredClone(fixture);
    changedSchema.tables.clients[0].new_field = 'synthetic';
    await assert.rejects(() => runSyntheticMigration(db, changedSchema), /schema fingerprint/i);
    const batches = await db.query('SELECT COUNT(*)::int AS count FROM migration_batches');
    assert.equal(batches.rows[0].count, 1);
  } finally {
    await db.close();
  }
});

test('rebuilds two isolated targets with identical synthetic imports and idempotent replays', async () => {
  const summaries = [];
  for (const targetName of ['target-a', 'target-b']) {
    const db = await createTarget();
    try {
      const first = await runSyntheticMigration(db, fixture);
      const replay = await runSyntheticMigration(db, fixture);
      const counts = await db.query(
        'SELECT (SELECT COUNT(*)::int FROM clients) AS clients, ' +
        '(SELECT COUNT(*)::int FROM machines) AS machines, ' +
        '(SELECT COUNT(*)::int FROM employees) AS employees, ' +
        '(SELECT COUNT(*)::int FROM source_id_map) AS source_maps, ' +
        '(SELECT COUNT(*)::int FROM reconciliation_issues) AS issues'
      );
      summaries.push({
        targetName,
        first: { imported: first.imported.length, reused: first.reused.length, issues: first.unresolvedIssues },
        replay: { imported: replay.imported.length, reused: replay.reused.length, issues: replay.unresolvedIssues },
        counts: counts.rows[0]
      });
      assert.equal(first.status, 'completed');
      assert.equal(replay.status, 'completed');
    } finally {
      await db.close();
    }
  }

  assert.deepEqual(summaries[0].first, { imported: 3, reused: 0, issues: 0 });
  assert.deepEqual(summaries[0].replay, { imported: 0, reused: 3, issues: 0 });
  assert.deepEqual(summaries[0].counts, { clients: 1, machines: 1, employees: 1, source_maps: 3, issues: 0 });
  assert.deepEqual(
    { first: summaries[0].first, replay: summaries[0].replay, counts: summaries[0].counts },
    { first: summaries[1].first, replay: summaries[1].replay, counts: summaries[1].counts }
  );
});
