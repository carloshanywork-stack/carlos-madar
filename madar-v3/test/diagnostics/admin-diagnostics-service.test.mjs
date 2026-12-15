import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createFirstAdmin } from '../../src/auth/first-admin-setup.mjs';
import { seedSystemAuthorization } from '../../src/auth/authorization-seed.mjs';
import { createSession, resolveBearerPrincipal } from '../../src/auth/sessions.mjs';
import { listAuditEvents } from '../../src/auth/audit-service.mjs';
import { createDiagnosticReport } from '../../src/diagnostics/diagnostic-report.mjs';
import {
  changeAdminDiagnosticStatus,
  importAdminDiagnostic,
  listAdminDiagnostics
} from '../../src/diagnostics/admin-diagnostics-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const credentials = {
  login: 'synthetic.diagnostics.admin',
  password: 'synthetic-diagnostics-admin-password',
  passwordConfirmation: 'synthetic-diagnostics-admin-password',
  installationId: 'synthetic-diagnostics-admin-web'
};
const adminId = '12000000-0000-4000-8000-000000000001';
const reportIds = [
  '12000000-0000-4000-8000-000000000101',
  '12000000-0000-4000-8000-000000000102'
];

async function prepare() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  await seedSystemAuthorization(db);
  await createFirstAdmin(db, credentials);
  const session = await createSession(db, {
    login: credentials.login, password: credentials.password, appCode: 'web',
    platform: 'web', installationId: credentials.installationId
  });
  const principal = await resolveBearerPrincipal(db, { headers: { authorization: 'Bearer ' + session.accessToken } });
  return { db, principal };
}

function report(reportId, appCode = 'windows') {
  if (appCode === 'rep') {
    return {
      schema: 'madar-v3-diagnostic-v1',
      reportId,
      generatedAt: '2026-12-15T09:00:00.000Z',
      application: { code: 'rep', version: '3.0.0-rc.0' },
      device: { platform: 'android', architecture: 'arm64-v8a', osVersion: '16', sdkVersion: 36 },
      services: [{ name: 'v3_api', state: 'disabled' }, { name: 'local_room', state: 'available' }],
      resources: { diskFreePercent: 45 },
      sync: { connection: 'offline', pendingOperations: 2, appliedOperations: null, localDrafts: null },
      checks: [{ code: 'external_connections', state: 'disabled' }, { code: 'local_database', state: 'available' }],
      recentSteps: [],
      incident: {
        screen: 'rep_home', errorCode: 'SYNC_FAILED', descriptionCategory: 'sync',
        description: 'تعذر إرسال العملية. token=synthetic_secret_1234 ومسار C:\\Users\\Example\\private.txt',
        descriptionReviewed: true
      },
      attachmentsIncluded: false,
      manuallyExported: true
    };
  }
  const statuses = {
    queued: 1, sending: 0, received: 0, pending_admin: 0, conflict: 0, rejected: 0, applied: 3
  };
  return createDiagnosticReport({
    screenCode: 'windows_queue',
    errorCode: 'SYNC_FAILED',
    descriptionCategory: 'sync',
    description: 'فشل الإرسال token=synthetic_secret_1234 من C:\\Users\\Example\\private.txt',
    descriptionReviewed: true
  }, {
    appCode, appVersion: '3.0.0-rc.0', platform: 'win32', architecture: 'x64',
    electronVersion: '45.7.0', nodeVersion: '24.0.0', connection: 'offline', diskFreePercent: 35,
    queueSummary: { statuses, drafts: 1 },
    recentSteps: [{ code: 'app_started', occurredAt: '2026-12-15T08:59:00.000Z' }],
    generatedAt: '2026-12-15T09:00:00.000Z'
  }, { idFactory: () => reportId, now: () => Date.parse('2026-12-15T09:00:00.000Z') });
}

test('manual diagnostic import validates the report, redacts again, and is idempotent', async () => {
  const { db, principal } = await prepare();
  try {
    const value = report(reportIds[0]);
    const first = await importAdminDiagnostic(db, principal, { report: value });
    assert.equal(first.duplicate, false);
    assert.equal(first.diagnostic.appCode, 'windows');
    assert.equal(first.diagnostic.status, 'new');
    const serialized = JSON.stringify(first.diagnostic.report);
    assert.doesNotMatch(serialized, /synthetic_secret_1234|Example|private\.txt/);
    assert.match(serialized, /محذوف/);

    const duplicate = await importAdminDiagnostic(db, principal, { report: value });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.diagnostic.id, first.diagnostic.id);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM diagnostics')).rows[0].count, 1);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM audit_log WHERE entity_type=$1', ['diagnostic'])).rows[0].count, 1);

    const changed = { ...value, incident: { ...value.incident, errorCode: 'API_UNAVAILABLE' } };
    await assert.rejects(() => importAdminDiagnostic(db, principal, { report: changed }), (error) => error.code === 'DIAGNOSTIC_ID_REUSED');
    const extra = { ...value, password: 'must-not-be-stored' };
    await assert.rejects(() => importAdminDiagnostic(db, principal, { report: extra }), (error) => error.code === 'DIAGNOSTIC_REPORT_INVALID');
  } finally {
    await db.close();
  }
});

test('admin status changes require a resolution note, reject stale transitions, and create audit history', async () => {
  const { db, principal } = await prepare();
  try {
    const imported = await importAdminDiagnostic(db, principal, { report: report(reportIds[0]) });
    const id = imported.diagnostic.id;
    await assert.rejects(
      () => changeAdminDiagnosticStatus(db, principal, id, { expectedStatus: 'new', status: 'resolved', note: '' }),
      (error) => error.code === 'DIAGNOSTIC_RESOLUTION_REQUIRED'
    );
    assert.deepEqual(
      await changeAdminDiagnosticStatus(db, principal, id, { expectedStatus: 'new', status: 'reviewing', note: '' }),
      { id, status: 'reviewing', archivedAt: null }
    );
    await assert.rejects(
      () => changeAdminDiagnosticStatus(db, principal, id, { expectedStatus: 'new', status: 'resolved', note: 'حل' }),
      (error) => error.code === 'DIAGNOSTIC_STALE'
    );
    await changeAdminDiagnosticStatus(db, principal, id, {
      expectedStatus: 'reviewing', status: 'resolved',
      note: 'تم الحل؛ راجع الحساب user@example.test ورمز token=synthetic_secret_1234'
    });
    const page = await listAdminDiagnostics(db, principal, { status: 'resolved' });
    assert.equal(page.diagnostics.length, 1);
    assert.equal(page.diagnostics[0].status, 'resolved');
    const history = await listAuditEvents(db, principal, { entityType: 'diagnostic', entityId: id, limit: 20 });
    assert.equal(history.events.length, 3);
    assert.deepEqual(history.events.map((event) => event.action), [
      'diagnostic.status_changed', 'diagnostic.status_changed', 'diagnostic.imported'
    ]);
    const auditText = JSON.stringify(history.events);
    assert.doesNotMatch(auditText, /user@example\.test|synthetic_secret_1234/);
    await changeAdminDiagnosticStatus(db, principal, id, {
      expectedStatus: 'resolved', status: 'archived', note: 'تم الأرشفة بعد المراجعة'
    });
    await assert.rejects(
      () => changeAdminDiagnosticStatus(db, principal, id, { expectedStatus: 'archived', status: 'reviewing', note: '' }),
      (error) => error.code === 'INVALID_DIAGNOSTIC_TRANSITION'
    );
  } finally {
    await db.close();
  }
});

test('Android and Windows diagnostics are safely projected and paged; non-admin callers are denied', async () => {
  const { db, principal } = await prepare();
  try {
    const windows = await importAdminDiagnostic(db, principal, { report: report(reportIds[0]) });
    const android = await importAdminDiagnostic(db, principal, { report: report(reportIds[1], 'rep') });
    assert.equal(android.diagnostic.appCode, 'rep-android');
    assert.doesNotMatch(JSON.stringify(android.diagnostic.report), /synthetic_secret_1234|Example|private\.txt/);
    const first = await listAdminDiagnostics(db, principal, { limit: 1, status: 'all' });
    assert.equal(first.diagnostics.length, 1);
    assert.equal(first.hasMore, true);
    const second = await listAdminDiagnostics(db, principal, { limit: 1, status: 'all', cursor: first.nextCursor });
    assert.equal(second.diagnostics.length, 1);
    assert.equal(second.hasMore, false);
    assert.notEqual(first.diagnostics[0].id, second.diagnostics[0].id);
    await assert.rejects(
      () => listAdminDiagnostics(db, { ...principal, role: 'rep' }, {}),
      (error) => error.code === 'FORBIDDEN'
    );
    await assert.rejects(
      () => listAdminDiagnostics(db, principal, { status: 'secret' }),
      (error) => error.code === 'INVALID_DIAGNOSTIC_FILTER'
    );
    assert.equal(windows.diagnostic.status, 'new');
  } finally {
    await db.close();
  }
});
