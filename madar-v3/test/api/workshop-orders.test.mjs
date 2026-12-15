import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';

const env = {
  MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1', MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data'
};

async function call(handler, url, authenticated = true) {
  const request = Readable.from([]);
  request.method = 'GET'; request.url = url;
  request.headers = authenticated ? { authorization: 'Bearer synthetic-token' } : {};
  const response = { writeHead(status, headers) { this.statusCode = status; this.headers = headers; }, end(body) { this.body = body; } };
  await handler(request, response);
  return response;
}

test('worker order list authenticates the device and rejects route filters', async () => {
  let principalReceived;
  const principal = { role: 'operations', userId: '123e4567-e89b-42d3-a456-426614174001', deviceId: '123e4567-e89b-42d3-a456-426614174002' };
  const handler = createApiHandler(env, {
    resolvePrincipal: async (request) => request.headers.authorization ? principal : null,
    listWorkerOrders: async (value) => { principalReceived = value; return [{ id: 'safe-order' }]; }
  });
  const ok = await call(handler, '/api/v3/workshop/orders');
  assert.equal(ok.statusCode, 200);
  assert.equal(principalReceived, principal);
  assert.deepEqual(JSON.parse(ok.body).orders, [{ id: 'safe-order' }]);
  assert.equal((await call(handler, '/api/v3/workshop/orders', false)).statusCode, 401);
  assert.equal((await call(handler, '/api/v3/workshop/orders?all=true')).statusCode, 400);
});
