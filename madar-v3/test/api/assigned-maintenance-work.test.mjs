import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';

const env = {
  MADAR_V3_MODE: 'local-test',
  MADAR_V3_HOST: '127.0.0.1',
  MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173',
  MADAR_V3_DATA_ROOT: './.local-data'
};
const principal = {
  userId: '123e4567-e89b-42d3-a456-426614174010',
  role: 'rep', appCode: 'rep-android', permissionCodes: ['maintenance.work.read']
};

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

test('rep maintenance work API authenticates and delegates only supported paging filters', async () => {
  let received;
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => principal,
    listAssignedMaintenanceWork: async (actor, filters) => {
      received = { actor, filters };
      return { items: [], nextCursor: null, hasMore: false };
    }
  });
  const response = await call(handler, '/api/v3/rep/maintenance-work?cursor=123e4567-e89b-42d3-a456-426614174011&limit=8');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(received, {
    actor: principal,
    filters: { cursor: '123e4567-e89b-42d3-a456-426614174011', limit: 8 }
  });
  assert.deepEqual(JSON.parse(response.body), { items: [], nextCursor: null, hasMore: false });
  assert.equal((await call(handler, '/api/v3/rep/maintenance-work?limit=1&limit=2')).statusCode, 400);
  assert.equal((await call(handler, '/api/v3/rep/maintenance-work?role=admin')).statusCode, 400);
  assert.equal((await call(handler, '/api/v3/rep/maintenance-work/other')).statusCode, 404);
});

test('rep maintenance work API reports missing integration and requires authentication', async () => {
  const missing = await call(createApiHandler(env), '/api/v3/rep/maintenance-work');
  assert.equal(missing.statusCode, 503);
  assert.equal(JSON.parse(missing.body).error.code, 'MAINTENANCE_WORK_NOT_CONFIGURED');

  const unauthenticated = await call(createApiHandler(env, {
    resolvePrincipal: async () => null,
    listAssignedMaintenanceWork: async () => ({})
  }), '/api/v3/rep/maintenance-work', false);
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(JSON.parse(unauthenticated.body).error.code, 'UNAUTHENTICATED');
});
