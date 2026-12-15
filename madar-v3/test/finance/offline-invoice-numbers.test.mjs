import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createFirstAdmin } from '../../src/auth/first-admin-setup.mjs';
import { resolveBearerPrincipal, createSession } from '../../src/auth/sessions.mjs';
import { seedSystemAuthorization } from '../../src/auth/authorization-seed.mjs';
import { createV3OperationDispatcher } from '../../src/sync/v3-operation-dispatcher.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

function operation(command, entityType, entityId, payload, operationId = randomUUID()) {
  return {
    command,
    envelope: {
      operationId, entityType, entityId, baseVersion: null,
      schemaVersion: 1, occurredAt: new Date().toISOString()
    },
    payload
  };
}

test('annual invoice number ranges stay disjoint and consumed or cancelled numbers cannot be reused', async () => {
  const db = new PGlite();
  try {
    for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
    await seedSystemAuthorization(db);
    const credentials = {
      login: 'synthetic.number.admin',
      password: 'synthetic-number-admin-password-14',
      installationId: 'synthetic-number-web'
    };
    await createFirstAdmin(db, {
      ...credentials,
      passwordConfirmation: credentials.password
    });
    const adminUser = (await db.query('SELECT id FROM users WHERE login_key=$1', [credentials.login])).rows[0].id;
    const adminRole = (await db.query("SELECT id FROM roles WHERE code='admin'")).rows[0].id;
    const windowsDeviceId = randomUUID();
    await db.query(`
      INSERT INTO user_roles (user_id, role_id, app_code, valid_from)
      VALUES ($1,$2,'windows',NOW())
    `, [adminUser, adminRole]);
    await db.query(`
      INSERT INTO app_access (user_id, app_code, enabled, changed_by, changed_at)
      VALUES ($1,'windows',TRUE,$1,NOW())
    `, [adminUser]);
    await db.query(`
      INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_by, approved_at, created_at)
      VALUES ($1,$2,'windows','windows','synthetic-number-windows','approved',$2,NOW(),NOW())
    `, [windowsDeviceId, adminUser]);
    const webSession = await createSession(db, {
      login: credentials.login, password: credentials.password, appCode: 'web',
      platform: 'web', installationId: credentials.installationId
    });
    const windowsSession = await createSession(db, {
      login: credentials.login, password: credentials.password, appCode: 'windows',
      platform: 'windows', installationId: 'synthetic-number-windows'
    });
    assert.equal(windowsSession.status, 'authenticated');
    const webPrincipal = await resolveBearerPrincipal(db, { headers: { authorization: 'Bearer ' + webSession.accessToken } });
    const windowsPrincipal = await resolveBearerPrincipal(db, { headers: { authorization: 'Bearer ' + windowsSession.accessToken } });
    const dispatch = createV3OperationDispatcher(db);

    const rangeId = randomUUID();
    const reserved = await dispatch(webPrincipal, [operation('invoice.number-range.reserve', 'number_range', rangeId, {
      targetDeviceId: windowsDeviceId, documentKind: 'invoice', year: 2026,
      firstNumber: '8000', lastNumber: '8010'
    })]);
    assert.ok(reserved.results[0].response, JSON.stringify(reserved.results[0]));
    assert.equal(reserved.results[0].response.status, 'applied');
    assert.equal((await db.query('SELECT id FROM number_ranges WHERE id=$1', [rangeId])).rows.length, 1);

    const overlap = await dispatch(webPrincipal, [operation('invoice.number-range.reserve', 'number_range', randomUUID(), {
      targetDeviceId: windowsDeviceId, documentKind: 'invoice', year: 2026,
      firstNumber: '8010', lastNumber: '8020'
    })]);
    assert.equal(overlap.results[0].response.status, 'rejected');
    assert.equal(overlap.results[0].response.errorCode, 'INVOICE_NUMBER_RANGE_OVERLAP');

    const invoiceId = randomUUID();
    const issue = operation('invoice.number.consume', 'invoice', invoiceId, {
      rangeId, documentKind: 'invoice', year: 2026, number: '8000', invoiceDate: '2026-12-14'
    });
    const consumed = await dispatch(windowsPrincipal, [issue]);
    assert.equal(consumed.results[0].response.status, 'applied');
    const replay = await dispatch(windowsPrincipal, [issue]);
    assert.equal(replay.results[0].response.status, 'applied');
    assert.equal(replay.results[0].response.duplicate, true);

    const cancelled = await dispatch(windowsPrincipal, [operation('invoice.number.cancel', 'invoice', invoiceId, {
      rangeId, documentKind: 'invoice', year: 2026, number: '8000'
    })]);
    assert.equal(cancelled.results[0].response.status, 'applied');
    assert.deepEqual((await db.query('SELECT state FROM issued_numbers WHERE range_id=$1 AND number=8000', [rangeId])).rows,
      [{ state: 'cancelled' }]);

    const duplicateInvoice = await dispatch(windowsPrincipal, [operation('invoice.number.consume', 'invoice', invoiceId, {
      rangeId, documentKind: 'invoice', year: 2026, number: '8001', invoiceDate: '2026-12-14'
    })]);
    assert.equal(duplicateInvoice.results[0].response.status, 'rejected');
    assert.equal(duplicateInvoice.results[0].response.errorCode, 'INVOICE_ALREADY_NUMBERED');

    const reuse = await dispatch(windowsPrincipal, [operation('invoice.number.consume', 'invoice', randomUUID(), {
      rangeId, documentKind: 'invoice', year: 2026, number: '8000', invoiceDate: '2026-12-14'
    })]);
    assert.equal(reuse.results[0].response.status, 'rejected');
    assert.equal(reuse.results[0].response.errorCode, 'INVOICE_NUMBER_ALREADY_CONSUMED');

    const outside = await dispatch(windowsPrincipal, [operation('invoice.number.consume', 'invoice', randomUUID(), {
      rangeId, documentKind: 'invoice', year: 2026, number: '8011', invoiceDate: '2026-12-14'
    })]);
    assert.equal(outside.results[0].response.status, 'rejected');
    assert.equal(outside.results[0].response.errorCode, 'INVOICE_NUMBER_OUTSIDE_RANGE');

    const wrongYear = await dispatch(windowsPrincipal, [operation('invoice.number.consume', 'invoice', randomUUID(), {
      rangeId, documentKind: 'invoice', year: 2026, number: '8001', invoiceDate: '2027-01-01'
    })]);
    assert.equal(wrongYear.results[0].response.status, 'rejected');
    assert.equal(wrongYear.results[0].response.errorCode, 'INVOICE_NUMBER_INVALID');
    assert.equal((await db.query('SELECT COUNT(*)::int AS count FROM issued_numbers')).rows[0].count, 1);
  } finally {
    await db.close();
  }
});
