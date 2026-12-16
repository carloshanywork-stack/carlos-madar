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
import {
  changeAdminReleaseStatus,
  createAdminRelease,
  listAdminReleases
} from '../../src/system/release-management-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const credentials = {
  login: 'synthetic.releases.admin',
  password: 'synthetic-releases-admin-password',
  passwordConfirmation: 'synthetic-releases-admin-password',
  installationId: 'synthetic-releases-admin-web'
};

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

function input(overrides = {}) {
  return {
    appCode: 'windows',
    versionCode: 30100,
    versionName: '3.1.0-rc.1',
    sourceRevision: '30f1711',
    sourceTreeDirty: false,
    artifactSha256: 'a'.repeat(64),
    signerCertificateSha256: 'b'.repeat(64),
    targets: [{
      platform: 'windows-x64',
      minimumVersionCode: 30000,
      maximumVersionCode: 40000,
      schemaVersion: 12,
      optionalUpdate: true
    }],
    ...overrides
  };
}

test('release creation validates input, stores targets, rejects duplicates, and audits', async () => {
  const { db, principal } = await prepare();
  try {
    const release = await createAdminRelease(db, principal, input());
    assert.equal(release.status, 'draft');
    assert.equal(release.appCode, 'windows');
    assert.equal(release.versionCode, 30100);
    assert.equal(release.sourceTreeDirty, false);
    assert.equal(release.targets.length, 1);
    assert.deepEqual(release.targets[0], {
      id: release.targets[0].id,
      platform: 'windows-x64',
      minimumVersionCode: 30000,
      maximumVersionCode: 40000,
      schemaVersion: 12,
      optionalUpdate: true
    });
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM releases')).rows[0].count, 1);
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM release_targets')).rows[0].count, 1);

    await assert.rejects(
      () => createAdminRelease(db, principal, input({ versionName: '3.1.1' })),
      (error) => error.code === 'RELEASE_VERSION_EXISTS'
    );
    for (const bad of [
      input({ versionCode: 30101, appCode: 'unknown' }),
      input({ versionCode: 30102, versionName: 'latest' }),
      input({ versionCode: 30103, sourceRevision: 'abc' }),
      input({ versionCode: 30104, sourceTreeDirty: 'false' }),
      input({ versionCode: 30105, artifactSha256: 'A'.repeat(64) }),
      input({ versionCode: 30106, signerCertificateSha256: 'short' }),
      input({ versionCode: 30107, extra: true }),
      input({ versionCode: 30108, targets: [{ platform: 'X!', schemaVersion: 1 }] }),
      input({ versionCode: 30109, targets: [{ platform: 'windows-x64', schemaVersion: 1 }, { platform: 'windows-x64', schemaVersion: 2 }] }),
      input({ versionCode: 30110, targets: [{ platform: 'windows-x64', schemaVersion: 1, minimumVersionCode: 10, maximumVersionCode: 5 }] })
    ]) {
      await assert.rejects(() => createAdminRelease(db, principal, bad), (error) => error.code === 'RELEASE_INPUT_INVALID');
    }
    await assert.rejects(
      () => createAdminRelease(db, { ...principal, permissionCodes: [] }, input({ versionCode: 30111 })),
      (error) => error.code === 'FORBIDDEN'
    );

    const history = await listAuditEvents(db, principal, { entityType: 'release', entityId: release.id, limit: 20 });
    assert.equal(history.events.length, 1);
    assert.equal(history.events[0].action, 'release.created');
    assert.equal(history.events[0].after.versionName, '3.1.0-rc.1');
    assert.equal(history.events[0].after.targetCount, 1);
    assert.equal(history.events[0].before, null);
  } finally {
    await db.close();
  }
});

test('release status transitions enforce readiness, allowed paths, stale checks, and audit history', async () => {
  const { db, principal } = await prepare();
  try {
    const withoutTargets = await createAdminRelease(db, principal, input({ versionCode: 30200, targets: [] }));
    await assert.rejects(
      () => changeAdminReleaseStatus(db, principal, withoutTargets.id, {
        expectedStatus: 'draft', status: 'test_available', reason: 'جاهز للاختبار'
      }),
      (error) => error.code === 'RELEASE_TARGET_REQUIRED'
    );

    const withoutSigner = await createAdminRelease(db, principal, input({ versionCode: 30201, signerCertificateSha256: null }));
    await assert.rejects(
      () => changeAdminReleaseStatus(db, principal, withoutSigner.id, {
        expectedStatus: 'draft', status: 'test_available', reason: 'جاهز للاختبار'
      }),
      (error) => error.code === 'RELEASE_SIGNER_REQUIRED'
    );

    const web = await createAdminRelease(db, principal, input({
      appCode: 'web', versionCode: 30202, versionName: '3.2.0', signerCertificateSha256: null,
      targets: [{ platform: 'web', schemaVersion: 1, optionalUpdate: false }]
    }));
    const availableWeb = await changeAdminReleaseStatus(db, principal, web.id, {
      expectedStatus: 'draft', status: 'test_available', reason: 'إتاحة للاختبار على الويب'
    });
    assert.equal(availableWeb.status, 'test_available');

    const windows = await createAdminRelease(db, principal, input({ versionCode: 30203 }));
    const available = await changeAdminReleaseStatus(db, principal, windows.id, {
      expectedStatus: 'draft', status: 'test_available', reason: 'اكتمل فحص الحزمة'
    });
    assert.equal(available.status, 'test_available');

    await assert.rejects(
      () => changeAdminReleaseStatus(db, principal, windows.id, {
        expectedStatus: 'draft', status: 'test_available', reason: 'محاولة قديمة'
      }),
      (error) => error.code === 'RELEASE_STALE'
    );
    await assert.rejects(
      () => changeAdminReleaseStatus(db, principal, windows.id, {
        expectedStatus: 'test_available', status: 'draft', reason: 'رجوع للخلف'
      }),
      (error) => error.code === 'INVALID_RELEASE_TRANSITION'
    );
    await assert.rejects(
      () => changeAdminReleaseStatus(db, principal, windows.id, {
        expectedStatus: 'draft', status: 'superseded', reason: 'تخطي مرحلة الاختبار'
      }),
      (error) => error.code === 'INVALID_RELEASE_TRANSITION'
    );
    await assert.rejects(
      () => changeAdminReleaseStatus(db, principal, windows.id, {
        expectedStatus: 'test_available', status: 'withdrawn', reason: 'x'
      }),
      (error) => error.code === 'INVALID_RELEASE_DECISION'
    );
    await assert.rejects(
      () => changeAdminReleaseStatus(db, principal, windows.id, {
        expectedStatus: 'test_available', status: 'withdrawn', reason: 'سبب صالح', extra: true
      }),
      (error) => error.code === 'INVALID_RELEASE_DECISION'
    );
    await assert.rejects(
      () => changeAdminReleaseStatus(db, principal, '12000000-0000-4000-8000-000000000999', {
        expectedStatus: 'draft', status: 'withdrawn', reason: 'سبب صالح'
      }),
      (error) => error.code === 'RELEASE_NOT_FOUND'
    );

    const superseded = await changeAdminReleaseStatus(db, principal, windows.id, {
      expectedStatus: 'test_available', status: 'superseded', reason: 'استُبدل بإصدار أحدث'
    });
    assert.equal(superseded.status, 'superseded');
    await assert.rejects(
      () => changeAdminReleaseStatus(db, principal, windows.id, {
        expectedStatus: 'superseded', status: 'withdrawn', reason: 'بعد الاستبدال'
      }),
      (error) => error.code === 'INVALID_RELEASE_TRANSITION'
    );

    const withdrawn = await changeAdminReleaseStatus(db, principal, web.id, {
      expectedStatus: 'test_available', status: 'withdrawn', reason: 'سحب بعد ملاحظة اختبار'
    });
    assert.equal(withdrawn.status, 'withdrawn');
    await assert.rejects(
      () => changeAdminReleaseStatus(db, principal, web.id, {
        expectedStatus: 'withdrawn', status: 'test_available', reason: 'إعادة الإتاحة'
      }),
      (error) => error.code === 'INVALID_RELEASE_TRANSITION'
    );

    const history = await listAuditEvents(db, principal, { entityType: 'release', entityId: windows.id, limit: 20 });
    assert.deepEqual(history.events.map((event) => event.action), [
      'release.status_changed', 'release.status_changed', 'release.created'
    ]);
    assert.equal(history.events[0].before.status, 'test_available');
    assert.equal(history.events[0].after.status, 'superseded');
    assert.equal(history.events[0].after.reason, 'استُبدل بإصدار أحدث');
    assert.equal(history.events[1].after.status, 'test_available');
  } finally {
    await db.close();
  }
});

test('release listing filters and pages results; invalid filters and unauthorized callers are rejected', async () => {
  const { db, principal } = await prepare();
  try {
    const first = await createAdminRelease(db, principal, input({ appCode: 'web', versionCode: 30301, signerCertificateSha256: null }));
    const second = await createAdminRelease(db, principal, input({ appCode: 'windows', versionCode: 30302 }));
    const third = await createAdminRelease(db, principal, input({
      appCode: 'rep-android', versionCode: 30303,
      targets: [{ platform: 'android-arm64-v8a', schemaVersion: 3 }]
    }));
    await changeAdminReleaseStatus(db, principal, third.id, {
      expectedStatus: 'draft', status: 'test_available', reason: 'إتاحة لإصدار المندوب'
    });

    const pageOne = await listAdminReleases(db, principal, { limit: 1 });
    assert.equal(pageOne.releases.length, 1);
    assert.equal(pageOne.hasMore, true);
    const pageTwo = await listAdminReleases(db, principal, { limit: 1, cursor: pageOne.nextCursor });
    assert.equal(pageTwo.releases.length, 1);
    assert.equal(pageTwo.hasMore, true);
    const pageThree = await listAdminReleases(db, principal, { limit: 1, cursor: pageTwo.nextCursor });
    assert.equal(pageThree.releases.length, 1);
    assert.equal(pageThree.hasMore, false);
    assert.equal(pageThree.nextCursor, null);
    assert.equal(new Set([pageOne.releases[0].id, pageTwo.releases[0].id, pageThree.releases[0].id]).size, 3);
    assert.deepEqual(new Set([pageOne.releases[0].id, pageTwo.releases[0].id, pageThree.releases[0].id]),
      new Set([first.id, second.id, third.id]));

    const drafts = await listAdminReleases(db, principal, { status: 'draft' });
    assert.equal(drafts.releases.length, 2);
    assert.ok(drafts.releases.every((release) => release.status === 'draft'));
    const available = await listAdminReleases(db, principal, { status: 'test_available' });
    assert.deepEqual(available.releases.map((release) => release.id), [third.id]);
    assert.equal(available.releases[0].targets[0].platform, 'android-arm64-v8a');
    const android = await listAdminReleases(db, principal, { appCode: 'rep-android' });
    assert.deepEqual(android.releases.map((release) => release.id), [third.id]);
    const empty = await listAdminReleases(db, principal, { appCode: 'admin-android' });
    assert.equal(empty.releases.length, 0);
    assert.equal(empty.hasMore, false);

    for (const filters of [
      { status: 'available' },
      { appCode: 'ios' },
      { limit: 0 },
      { limit: 101 },
      { limit: '10' },
      { unexpected: true },
      { cursor: 'not-a-cursor' },
      { cursor: Buffer.from(JSON.stringify(['not-a-date', first.id])).toString('base64url') }
    ]) {
      await assert.rejects(() => listAdminReleases(db, principal, filters), (error) => error.code === 'INVALID_RELEASE_FILTER');
    }

    await assert.rejects(
      () => listAdminReleases(db, { ...principal, role: 'rep' }, {}),
      (error) => error.code === 'FORBIDDEN'
    );
    await assert.rejects(
      () => listAdminReleases(db, { ...principal, permissionCodes: ['audit.read'] }, {}),
      (error) => error.code === 'FORBIDDEN'
    );
    await assert.rejects(
      () => listAdminReleases(db, { ...principal, appCode: 'admin-android', online: false }, {}),
      (error) => error.code === 'FORBIDDEN'
    );
    await assert.rejects(
      () => listAdminReleases(db, { ...principal, userId: 'invalid' }, {}),
      (error) => error.code === 'UNAUTHENTICATED'
    );
  } finally {
    await db.close();
  }
});
