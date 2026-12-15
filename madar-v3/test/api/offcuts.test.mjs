import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';
import { DomainError } from '../../src/core/api-errors.mjs';

const env = {
  MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1', MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data'
};
const admin = {
  userId: '123e4567-e89b-42d3-a456-426614174001', deviceId: '123e4567-e89b-42d3-a456-426614174002',
  role: 'admin', appCode: 'web', permissionCodes: ['finance.manage']
};

async function request(handler, url, authenticated = true) {
  const input = Readable.from([]); input.method = 'GET'; input.url = url;
  input.headers = authenticated ? { authorization: 'Bearer synthetic-token' } : {};
  const output = { writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; }, end(value) { this.body = value; } };
  await handler(input, output); return output;
}

test('offcut candidate endpoint validates filters and delegates an authenticated request', async () => {
  let delegated;
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => admin,
    getOffcutCandidates: async (_principal, filters) => { delegated = filters; return { candidates: [{ id: 'candidate-1' }], truncated: false }; }
  });
  const query = '?materialId=123e4567-e89b-42d3-a456-426614174003&widthMm=300&lengthMm=450&allowRotation=true';
  const response = await request(handler, `/api/v3/inventory/offcuts${query}`);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(delegated, { materialId: '123e4567-e89b-42d3-a456-426614174003', widthMm: '300', lengthMm: '450', allowRotation: true });
  assert.deepEqual(JSON.parse(response.body).candidates, [{ id: 'candidate-1' }]);
  assert.equal((await request(handler, `/api/v3/inventory/offcuts${query}&allowRotation=false`)).statusCode, 400);
  assert.equal((await request(handler, `/api/v3/inventory/offcuts${query}&unknown=x`)).statusCode, 400);
});

test('offcut candidate endpoint requires an authenticated finance administrator', async () => {
  const handler = createApiHandler(env, {
    resolvePrincipal: async (request) => request.headers.authorization ? { ...admin, role: 'rep' } : null,
    getOffcutCandidates: async (principal) => {
      if (principal.role !== 'admin' || !principal.permissionCodes.includes('finance.manage')) throw new DomainError('FORBIDDEN', 403, 'admin only');
      return { candidates: [], truncated: false };
    }
  });
  const query = '?materialId=123e4567-e89b-42d3-a456-426614174003&widthMm=300&lengthMm=450';
  assert.equal((await request(handler, `/api/v3/inventory/offcuts${query}`, false)).statusCode, 401);
  assert.equal((await request(handler, `/api/v3/inventory/offcuts${query}`)).statusCode, 403);
});
