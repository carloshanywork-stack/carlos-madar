import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { listAuditEvents } from '../../src/auth/audit-service.mjs';
import { createApiHandler } from '../../apps/api/server.mjs';

const userId = '123e4567-e89b-42d3-a456-426614174010';
const deviceId = '123e4567-e89b-42d3-a456-426614174011';
const entityId = '123e4567-e89b-42d3-a456-426614174012';
const eventIds = [
  '123e4567-e89b-42d3-a456-426614174013',
  '123e4567-e89b-42d3-a456-426614174014',
  '123e4567-e89b-42d3-a456-426614174015'
];
const principal = {
  userId, deviceId, role: 'admin', appCode: 'web', online: false,
  permissionCodes: ['audit.read']
};
const env = {
  MADAR_V3_MODE: 'local-test',
  MADAR_V3_HOST: '127.0.0.1',
  MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173',
  MADAR_V3_DATA_ROOT: './.local-data'
};

function event(id, occurredAt, after = { status: 'active' }) {
  return {
    id, actor_id: userId, device_id: deviceId, operation_id: null,
    action: 'maintenance.card.updated', entity_type: 'maintenance_card',
    entity_id: entityId, occurred_at: occurredAt,
    before_data: { status: 'pending' }, after_data: after
  };
}

async function call(handler, url, authenticated = true) {
  const request = Readable.from([]);
  request.method = 'GET';
  request.url = url;
  request.headers = authenticated ? { authorization: 'Bearer synthetic-token' } : {};
  const response = {
    writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; },
    end(body) { this.body = body; }
  };
  await handler(request, response);
  return response;
}

test('admin audit listing validates filters, pages by a stable cursor, and bounds large before/after values', async () => {
  const rows = [
    event(eventIds[0], '2026-12-13T10:02:00.000Z', { note: 'A'.repeat(9000) }),
    event(eventIds[1], '2026-12-13T10:01:00.000Z', { accessToken: 'synthetic-token-secret', nested: { password_hash: 'synthetic-hash', status: 'active' } }),
    event(eventIds[2], '2026-12-13T10:00:00.000Z')
  ];
  let params;
  const db = { async query(sql, values) { params = values; assert.match(sql, /ORDER BY occurred_at DESC, id DESC/); return { rows }; } };
  const page = await listAuditEvents(db, principal, {
    actorId: userId, entityType: 'maintenance_card', entityId,
    from: '2026-12-13T00:00:00Z', to: '2026-12-13T23:59:59Z', limit: 2
  });
  assert.deepEqual(params, [userId, 'maintenance_card', entityId, '2026-12-13T00:00:00.000Z', '2026-12-13T23:59:59.000Z', null, null, 3]);
  assert.equal(page.events.length, 2);
  assert.equal(page.events[0].after.truncated, true);
  assert.equal(page.events[0].after.byteSize > 8192, true);
  assert.match(page.events[0].after.sha256, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(page).includes('A'.repeat(100)), false);
  assert.deepEqual(page.events[1].after, { accessToken: '[محجوب]', nested: { password_hash: '[محجوب]', status: 'active' } });
  assert.ok(page.nextCursor);

  await listAuditEvents(db, principal, { cursor: page.nextCursor });
  const decoded = JSON.parse(Buffer.from(page.nextCursor, 'base64url').toString('utf8'));
  assert.deepEqual(decoded, ['2026-12-13T10:01:00.000Z', eventIds[1]]);
  assert.equal(params[5], '2026-12-13T10:01:00.000Z');
  assert.equal(params[6], eventIds[1]);

  await assert.rejects(() => listAuditEvents(db, principal, { limit: 21 }), (error) => error.code === 'INVALID_AUDIT_FILTER');
  await assert.rejects(() => listAuditEvents(db, principal, { cursor: 'not-a-cursor' }), (error) => error.code === 'INVALID_AUDIT_FILTER');
});

test('audit listing is restricted to online-capable admins with the server permission', async () => {
  const db = { async query() { return { rows: [] }; } };
  await assert.rejects(() => listAuditEvents(db, { ...principal, role: 'rep' }), (error) => error.code === 'FORBIDDEN');
  await assert.rejects(() => listAuditEvents(db, { ...principal, permissionCodes: [] }), (error) => error.code === 'FORBIDDEN');
  await assert.rejects(() => listAuditEvents(db, { ...principal, appCode: 'admin-android', online: false }), (error) => error.code === 'FORBIDDEN');
});

test('admin audit API authenticates, delegates filters, and rejects duplicate query parameters', async () => {
  let request;
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => principal,
    listAuditEvents: async (actor, filters) => {
      request = { actor, filters };
      return { events: [], nextCursor: null };
    }
  });
  const ok = await call(handler, '/api/v3/admin/audit?actorId=' + userId + '&limit=5');
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(request, { actor: principal, filters: { actorId: userId, limit: 5 } });
  assert.equal(JSON.parse(ok.body).events.length, 0);

  const duplicate = await call(handler, '/api/v3/admin/audit?limit=5&limit=6');
  assert.equal(duplicate.statusCode, 400);
  const missingService = await call(createApiHandler(env), '/api/v3/admin/audit');
  assert.equal(missingService.statusCode, 503);
  const unauthenticated = await call(createApiHandler(env, {
    resolvePrincipal: async () => null,
    listAuditEvents: async () => ({})
  }), '/api/v3/admin/audit', false);
  assert.equal(unauthenticated.statusCode, 401);
});
