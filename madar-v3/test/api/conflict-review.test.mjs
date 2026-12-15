import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';

const conflictId = '823e4567-e89b-42d3-a456-426614174099';
const principal = {
  userId: '123e4567-e89b-42d3-a456-426614174020',
  deviceId: '123e4567-e89b-42d3-a456-426614174021',
  role: 'admin', appCode: 'web', permissionCodes: ['conflicts.manage']
};
const env = {
  MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1',
  MADAR_V3_API_PORT: '4174', MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data'
};

async function call(handler, method, url, body = null, authenticated = true) {
  const encoded = body === null ? '' : JSON.stringify(body);
  const request = Readable.from(encoded ? [Buffer.from(encoded)] : []);
  request.method = method;
  request.url = url;
  request.headers = {
    ...(authenticated ? { authorization: 'Bearer synthetic-token' } : {}),
    ...(body === null ? {} : { 'content-type': 'application/json' })
  };
  const response = {
    writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; },
    end(content) { this.body = content; }
  };
  await handler(request, response);
  return response;
}

test('admin conflict APIs authenticate, validate paging filters, and delegate one decision', async () => {
  const calls = [];
  const handler = createApiHandler(env, {
    resolvePrincipal: async (request) => request.headers.authorization ? principal : null,
    listAdminConflicts: async (actor, filters) => { calls.push(['list', actor, filters]); return { conflicts: [], hasMore: false, nextCursor: null }; },
    decideAdminConflict: async (actor, id, input) => { calls.push(['decision', actor, id, input]); return { status: 'resolved', decision: input.decision, entityVersion: 2 }; }
  });
  const list = await call(handler, 'GET', '/api/v3/admin/conflicts?state=pending&limit=9');
  assert.equal(list.statusCode, 200);
  assert.deepEqual(calls.at(-1), ['list', principal, { limit: 9, state: 'pending' }]);
  assert.equal((await call(handler, 'GET', '/api/v3/admin/conflicts?limit=3&limit=4')).statusCode, 400);
  assert.equal((await call(handler, 'GET', '/api/v3/admin/conflicts?payload=secret')).statusCode, 400);
  assert.equal((await call(handler, 'GET', '/api/v3/admin/conflicts', null, false)).statusCode, 401);

  const decision = { decision: 'accepted_proposed', reason: 'Synthetic admin review' };
  const result = await call(handler, 'POST', '/api/v3/admin/conflicts/' + conflictId + '/decision', decision);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(calls.at(-1), ['decision', principal, conflictId, decision]);
  assert.equal((await call(handler, 'POST', '/api/v3/admin/conflicts/not-a-uuid/decision', decision)).statusCode, 404);
});

