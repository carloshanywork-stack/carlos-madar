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

async function callHandler(handler, url) {
  const request = Readable.from([]);
  request.method = 'GET';
  request.url = url;
  request.headers = { authorization: 'Bearer synthetic-token' };
  const response = {
    writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; },
    end(body) { this.body = body; }
  };
  await handler(request, response);
  return response;
}

test('sync pull uses the authenticated principal and rejects duplicate or unknown filters', async () => {
  let received;
  const principal = { userId: 'server-user', permissionCodes: ['sync.pull'] };
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => principal,
    pullOperationOutcomes: async (user, filters) => {
      received = { user, filters };
      return { changes: [], nextCursor: filters.cursor ?? '0', hasMore: false };
    }
  });
  const response = await callHandler(handler, '/api/v3/sync/pull?cursor=12&limit=5');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(received, { user: principal, filters: { cursor: '12', limit: 5 } });
  assert.deepEqual(JSON.parse(response.body), { changes: [], nextCursor: '12', hasMore: false });

  const duplicate = await callHandler(handler, '/api/v3/sync/pull?cursor=1&cursor=2');
  assert.equal(duplicate.statusCode, 400);
  assert.equal(JSON.parse(duplicate.body).error.code, 'INVALID_SYNC_PULL_FILTER');
  const unknown = await callHandler(handler, '/api/v3/sync/pull?cursor=1&role=admin');
  assert.equal(unknown.statusCode, 400);
  assert.equal(JSON.parse(unknown.body).error.code, 'INVALID_SYNC_PULL_FILTER');
});

test('sync pull requires authentication and an explicitly injected integration', async () => {
  const missing = await callHandler(createApiHandler(env), '/api/v3/sync/pull');
  assert.equal(missing.statusCode, 503);
  assert.equal(JSON.parse(missing.body).error.code, 'SYNC_NOT_CONFIGURED');

  const unauthenticated = await callHandler(createApiHandler(env, {
    resolvePrincipal: async () => null,
    pullOperationOutcomes: async () => ({})
  }), '/api/v3/sync/pull');
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(JSON.parse(unauthenticated.body).error.code, 'UNAUTHENTICATED');
});
