import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';

const sessionId = '123e4567-e89b-42d3-a456-426614174012';
const principal = { userId: '123e4567-e89b-42d3-a456-426614174010', role: 'admin', permissionCodes: ['maintenance.manage'] };
const env = { MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1', MADAR_V3_API_PORT: '4174', MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data' };

async function call(handler, url, authenticated = true) {
  const request = Readable.from([]);
  request.method = 'GET';
  request.url = url;
  request.headers = authenticated ? { authorization: 'Bearer synthetic-token' } : {};
  const response = { writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; }, end(body) { this.body = body; } };
  await handler(request, response);
  return response;
}

test('remaining-route proposal API authenticates and accepts exactly one duty session id', async () => {
  let called;
  const handler = createApiHandler(env, {
    resolvePrincipal: async (request) => request.headers.authorization ? principal : null,
    proposeRemainingMaintenanceRoute: async (actor, id) => { called = { actor, id }; return { previewOnly: true, writesAssignments: false }; }
  });
  assert.equal((await call(handler, `/api/v3/admin/gps/routes/propose?dutySessionId=${sessionId}`, false)).statusCode, 401);
  const response = await call(handler, `/api/v3/admin/gps/routes/propose?dutySessionId=${sessionId}`);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(called, { actor: principal, id: sessionId });
  assert.equal((await call(handler, `/api/v3/admin/gps/routes/propose?dutySessionId=${sessionId}&dutySessionId=${sessionId}`)).statusCode, 400);
  assert.equal((await call(handler, `/api/v3/admin/gps/routes/propose?dutySessionId=${sessionId}&reassign=true`)).statusCode, 400);
});
