import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';

const employeeId = '123e4567-e89b-42d3-a456-426614174013';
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

test('GPS playback endpoint authenticates and rejects unknown or repeated filters', async () => {
  let called;
  const handler = createApiHandler(env, {
    resolvePrincipal: async (request) => request.headers.authorization ? principal : null,
    listDutyGpsPlayback: async (actor, filters) => { called = { actor, filters }; return { sessions: [] }; }
  });
  assert.equal((await call(handler, '/api/v3/admin/gps/duty-sessions?serviceDate=2026-11-10', false)).statusCode, 401);
  const response = await call(handler, `/api/v3/admin/gps/duty-sessions?serviceDate=2026-11-10&employeeId=${employeeId}`);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(called, { actor: principal, filters: { serviceDate: '2026-11-10', employeeId } });
  assert.equal((await call(handler, `/api/v3/admin/gps/duty-sessions?serviceDate=2026-11-10&serviceDate=2026-11-11`)).statusCode, 400);
  assert.equal((await call(handler, '/api/v3/admin/gps/duty-sessions?serviceDate=2026-11-10&token=secret')).statusCode, 400);
});
