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

async function callHandler(handler, { method = 'POST', url = '/api/v3/sync/push', headers = {}, body = '' } = {}) {
  const request = Readable.from(body === '' ? [] : [Buffer.from(body)]);
  request.method = method;
  request.url = url;
  request.headers = headers;
  const response = {
    writeHead(statusCode, responseHeaders) {
      this.statusCode = statusCode;
      this.headers = responseHeaders;
    },
    end(value) {
      this.body = value;
    }
  };
  await handler(request, response);
  return response;
}

test('sync push API uses server-resolved identity and returns bounded JSON errors', async () => {
  let receivedPrincipal;
  let receivedOperations;
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => ({ userId: 'server-session-user' }),
    dispatchOperations: async (principal, operations) => {
      receivedPrincipal = principal;
      receivedOperations = operations;
      return { requestId: 'synthetic-request', results: [] };
    }
  });

  const body = JSON.stringify({
    principal: { userId: 'client-forged-user', role: 'admin' },
    operations: [{ command: 'synthetic.noop', envelope: {}, payload: {} }]
  });
  const response = await callHandler(handler, {
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
    body
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(receivedPrincipal, { userId: 'server-session-user' });
  assert.equal(receivedOperations[0].command, 'synthetic.noop');
  assert.equal(JSON.parse(response.body).requestId, 'synthetic-request');

  const notConfigured = await callHandler(createApiHandler(env), {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operations: [] })
  });
  assert.equal(notConfigured.statusCode, 503);
  assert.equal(JSON.parse(notConfigured.body).error.code, 'SYNC_NOT_CONFIGURED');

  const unauthenticated = await callHandler(createApiHandler(env, {
    resolvePrincipal: async () => null,
    dispatchOperations: async () => ({})
  }), {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ operations: [] })
  });
  assert.equal(unauthenticated.statusCode, 401);
  assert.equal(JSON.parse(unauthenticated.body).error.code, 'UNAUTHENTICATED');
});

test('sync push API rejects non-JSON, malformed JSON, and oversized bodies', async () => {
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => ({ userId: 'server-session-user' }),
    dispatchOperations: async () => ({ results: [] })
  });

  const wrongContentType = await callHandler(handler, { headers: { 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(wrongContentType.statusCode, 415);
  assert.equal(JSON.parse(wrongContentType.body).error.code, 'JSON_REQUIRED');

  const invalidJson = await callHandler(handler, { headers: { 'content-type': 'application/json' }, body: '{' });
  assert.equal(invalidJson.statusCode, 400);
  assert.equal(JSON.parse(invalidJson.body).error.code, 'INVALID_JSON');

  const oversized = await callHandler(handler, {
    headers: { 'content-type': 'application/json', 'content-length': String(1024 * 1024 + 1) },
    body: ''
  });
  assert.equal(oversized.statusCode, 413);
  assert.equal(JSON.parse(oversized.body).error.code, 'REQUEST_TOO_LARGE');
});

test('auth session routes delegate identity and decisions to the injected auth service', async () => {
  let loginInput;
  let logoutPrincipal;
  const handler = createApiHandler(env, {
    createSession: async (input) => {
      loginInput = input;
      return { status: 'device_pending', deviceId: 'synthetic-device-id' };
    },
    resolvePrincipal: async (request) => {
      assert.equal(request.headers.authorization, 'Bearer synthetic-token');
      return { userId: 'trusted-user', sessionId: 'trusted-session' };
    },
    revokeSession: async (principal) => {
      logoutPrincipal = principal;
      return { status: 'revoked' };
    }
  });

  const loginBody = JSON.stringify({
    login: 'synthetic-user', password: 'synthetic-password', appCode: 'rep-android',
    platform: 'android', installationId: 'synthetic-device-001', role: 'admin'
  });
  const login = await callHandler(handler, {
    url: '/api/v3/auth/sessions',
    headers: { 'content-type': 'application/json' },
    body: loginBody
  });
  assert.equal(login.statusCode, 200);
  assert.deepEqual(loginInput, JSON.parse(loginBody));
  assert.deepEqual(JSON.parse(login.body), { status: 'device_pending', deviceId: 'synthetic-device-id' });

  const logout = await callHandler(handler, {
    url: '/api/v3/auth/logout',
    headers: { authorization: 'Bearer synthetic-token' }
  });
  assert.equal(logout.statusCode, 200);
  assert.deepEqual(logoutPrincipal, { userId: 'trusted-user', sessionId: 'trusted-session' });
  assert.deepEqual(JSON.parse(logout.body), { status: 'revoked' });
});
