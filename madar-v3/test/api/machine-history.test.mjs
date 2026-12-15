import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';

const machineId = '123e4567-e89b-42d3-a456-426614174012';
const principal = { userId: '123e4567-e89b-42d3-a456-426614174010', deviceId: '123e4567-e89b-42d3-a456-426614174011', role: 'admin', appCode: 'web', permissionCodes: ['directory.manage'] };
const env = { MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1', MADAR_V3_API_PORT: '4174', MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data' };

async function call(handler, url, authenticated = true) {
  const request = Readable.from([]); request.method = 'GET'; request.url = url;
  request.headers = authenticated ? { authorization: 'Bearer synthetic-token' } : {};
  const response = { writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; }, end(body) { this.body = body; } };
  await handler(request, response); return response;
}

test('machine history API authenticates, validates paging filters, and delegates the UUID path', async () => {
  let called;
  const handler = createApiHandler(env, {
    resolvePrincipal: async (request) => request.headers.authorization ? principal : null,
    listMachineIdentityHistory: async (actor, id, filters) => { called = { actor, id, filters }; return { events: [], nextCursor: null }; }
  });
  const response = await call(handler, `/api/v3/maintenance/machines/${machineId}/history?limit=10`);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(called, { actor: principal, id: machineId, filters: { limit: 10 } });
  assert.equal((await call(handler, `/api/v3/maintenance/machines/${machineId}/history?limit=5&limit=6`)).statusCode, 400);
  assert.equal((await call(handler, `/api/v3/maintenance/machines/${machineId}/history?payload=secret`)).statusCode, 400);
  assert.equal((await call(handler, `/api/v3/maintenance/machines/not-a-uuid/history`)).statusCode, 404);
  assert.equal((await call(handler, `/api/v3/maintenance/machines/${machineId}/history`, false)).statusCode, 401);
});
