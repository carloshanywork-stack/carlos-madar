import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';

const principal = { role: 'admin', appCode: 'web', permissionCodes: ['directory.manage'] };
const env = {
  MADAR_V3_MODE: 'local-test',
  MADAR_V3_HOST: '127.0.0.1',
  MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173',
  MADAR_V3_DATA_ROOT: './.local-data'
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

test('maintenance directory API authenticates, delegates filters, and rejects bad query shapes', async () => {
  let callArgs;
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => principal,
    listMaintenanceDirectory: async (actor, filters) => {
      callArgs = { actor, filters };
      return { entity: filters.entity, items: [], hasMore: false, nextCursor: null };
    }
  });
  const ok = await call(handler, '/api/v3/maintenance/directory?entity=machines&clientId=123e4567-e89b-42d3-a456-426614174010&limit=12');
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(callArgs, {
    actor: principal,
    filters: { entity: 'machines', clientId: '123e4567-e89b-42d3-a456-426614174010', limit: 12 }
  });

  assert.equal((await call(handler, '/api/v3/maintenance/directory?entity=clients&entity=areas')).statusCode, 400);
  assert.equal((await call(handler, '/api/v3/maintenance/directory?entity=clients&unreviewed=x')).statusCode, 400);
  assert.equal((await call(createApiHandler(env), '/api/v3/maintenance/directory?entity=clients')).statusCode, 503);
  assert.equal((await call(createApiHandler(env, {
    resolvePrincipal: async () => null,
    listMaintenanceDirectory: async () => ({})
  }), '/api/v3/maintenance/directory?entity=clients', false)).statusCode, 401);
});
