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
const diagnosticId = '12000000-0000-4000-8000-000000000003';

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

test('admin diagnostic APIs delegate scoped filters, manual imports, and status decisions', async () => {
  const calls = [];
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => principal,
    listAdminDiagnostics: async (user, filters) => {
      calls.push({ kind: 'list', user, filters });
      return { diagnostics: [], hasMore: false, nextCursor: null };
    },
    importAdminDiagnostic: async (user, input) => {
      calls.push({ kind: 'import', user, input });
      return { duplicate: false, diagnostic: { id: diagnosticId, status: 'new' } };
    },
    changeAdminDiagnosticStatus: async (user, id, input) => {
      calls.push({ kind: 'status', user, id, input });
      return { id, status: input.status, archivedAt: null };
    }
  });

  const listed = await callHandler(handler, { url: '/api/v3/admin/diagnostics?limit=20&status=new&appCode=windows' });
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(calls[0], {
    kind: 'list', user: principal, filters: { limit: 20, status: 'new', appCode: 'windows' }
  });
  const report = { schema: 'madar-v3-diagnostic-v1', reportId: diagnosticId };
  const imported = await callHandler(handler, {
    method: 'POST', url: '/api/v3/admin/diagnostics/import', body: JSON.stringify({ report })
  });
  assert.equal(imported.statusCode, 201);
  assert.deepEqual(calls[1], { kind: 'import', user: principal, input: { report } });
  const status = await callHandler(handler, {
    method: 'PATCH', url: '/api/v3/admin/diagnostics/' + diagnosticId + '/status',
    body: JSON.stringify({ expectedStatus: 'new', status: 'reviewing', note: '' })
  });
  assert.equal(status.statusCode, 200);
  assert.equal(calls[2].kind, 'status');
  assert.equal(calls[2].id, diagnosticId);
  assert.deepEqual(calls[2].input, { expectedStatus: 'new', status: 'reviewing', note: '' });
});

test('admin diagnostic APIs reject bad filters, unauthenticated callers, and unsupported routes', async () => {
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => principal,
    listAdminDiagnostics: async () => ({ diagnostics: [], hasMore: false })
  });
  for (const url of [
    '/api/v3/admin/diagnostics?status=new&status=resolved',
    '/api/v3/admin/diagnostics?role=admin'
  ]) {
    const response = await callHandler(handler, { url });
    assert.equal(response.statusCode, 400);
    assert.equal(JSON.parse(response.body).error.code, 'INVALID_DIAGNOSTIC_FILTER');
  }
  const unauthenticated = await callHandler(createApiHandler(env, {
    resolvePrincipal: async () => null,
    listAdminDiagnostics: async () => ({})
  }), { url: '/api/v3/admin/diagnostics' });
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(JSON.parse(unauthenticated.body).error.code, 'UNAUTHENTICATED');
  const unknown = await callHandler(handler, { method: 'DELETE', url: '/api/v3/admin/diagnostics/' + diagnosticId });
  assert.equal(unknown.statusCode, 404);
});
