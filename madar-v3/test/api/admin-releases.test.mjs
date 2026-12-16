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
const principal = { userId: '12000000-0000-4000-8000-000000000001', deviceId: '12000000-0000-4000-8000-000000000002' };
const releaseId = '12000000-0000-4000-8000-000000000003';

async function callHandler(handler, { method = 'GET', url, body = '' }) {
  const request = Readable.from(body ? [body] : []);
  request.method = method;
  request.url = url;
  request.headers = {
    authorization: 'Bearer synthetic-token',
    ...(body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {})
  };
  const response = {
    writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; },
    end(value) { this.body = value; }
  };
  await handler(request, response);
  return response;
}

test('admin release APIs delegate scoped filters, creation, and status decisions', async () => {
  const calls = [];
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => principal,
    listAdminReleases: async (user, filters) => {
      calls.push({ kind: 'list', user, filters });
      return { releases: [], hasMore: false, nextCursor: null };
    },
    createAdminRelease: async (user, input) => {
      calls.push({ kind: 'create', user, input });
      return { id: releaseId, status: 'draft' };
    },
    changeAdminReleaseStatus: async (user, id, input) => {
      calls.push({ kind: 'status', user, id, input });
      return { id, status: input.status };
    }
  });

  const listed = await callHandler(handler, { url: '/api/v3/admin/releases?limit=20&status=draft&appCode=windows' });
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(calls[0], {
    kind: 'list', user: principal, filters: { limit: 20, status: 'draft', appCode: 'windows' }
  });
  const input = {
    appCode: 'windows', versionCode: 30100, versionName: '3.1.0', sourceRevision: '30f1711',
    sourceTreeDirty: false, artifactSha256: 'a'.repeat(64), signerCertificateSha256: 'b'.repeat(64),
    targets: [{ platform: 'windows-x64', schemaVersion: 12, optionalUpdate: true }]
  };
  const created = await callHandler(handler, {
    method: 'POST', url: '/api/v3/admin/releases', body: JSON.stringify(input)
  });
  assert.equal(created.statusCode, 201);
  assert.deepEqual(calls[1], { kind: 'create', user: principal, input });
  const status = await callHandler(handler, {
    method: 'PATCH', url: '/api/v3/admin/releases/' + releaseId + '/status',
    body: JSON.stringify({ expectedStatus: 'draft', status: 'test_available', reason: 'جاهز للاختبار' })
  });
  assert.equal(status.statusCode, 200);
  assert.equal(calls[2].kind, 'status');
  assert.equal(calls[2].id, releaseId);
  assert.deepEqual(calls[2].input, { expectedStatus: 'draft', status: 'test_available', reason: 'جاهز للاختبار' });
});

test('admin release APIs reject bad filters, unauthenticated callers, and unsupported routes', async () => {
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => principal,
    listAdminReleases: async () => ({ releases: [], hasMore: false }),
    deleteAdminRelease: undefined
  });
  for (const url of [
    '/api/v3/admin/releases?status=draft&status=withdrawn',
    '/api/v3/admin/releases?role=admin'
  ]) {
    const response = await callHandler(handler, { url });
    assert.equal(response.statusCode, 400);
    assert.equal(JSON.parse(response.body).error.code, 'INVALID_RELEASE_FILTER');
  }
  const unauthenticated = await callHandler(createApiHandler(env, {
    resolvePrincipal: async () => null,
    listAdminReleases: async () => ({})
  }), { url: '/api/v3/admin/releases' });
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(JSON.parse(unauthenticated.body).error.code, 'UNAUTHENTICATED');
  const unknown = await callHandler(handler, { method: 'DELETE', url: '/api/v3/admin/releases/' + releaseId });
  assert.equal(unknown.statusCode, 404);
  const unknownAction = await callHandler(handler, { method: 'POST', url: '/api/v3/admin/releases/' + releaseId + '/publish' });
  assert.equal(unknownAction.statusCode, 404);
});
