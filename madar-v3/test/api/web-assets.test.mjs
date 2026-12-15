import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFile } from 'node:fs/promises';
import { createApiHandler } from '../../apps/api/server.mjs';

const env = {
  MADAR_V3_MODE: 'local-test',
  MADAR_V3_HOST: '127.0.0.1',
  MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173',
  MADAR_V3_DATA_ROOT: './.local-data'
};

async function call(handler, method, url, authenticated = true, body = null) {
  const encodedBody = body === null ? '' : JSON.stringify(body);
  const request = Readable.from(encodedBody === '' ? [] : [Buffer.from(encodedBody)]);
  request.method = method;
  request.url = url;
  request.headers = {
    ...(authenticated ? { authorization: 'Bearer synthetic-token' } : {}),
    ...(body === null ? {} : { 'content-type': 'application/json' })
  };
  const response = {
    writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; },
    end(body) { this.body = body; }
  };
  await handler(request, response);
  return response;
}

test('local API serves the V3 web shell and fixed assets with restrictive headers', async () => {
  const handler = createApiHandler(env);
  const page = await call(handler, 'GET', '/');
  assert.equal(page.statusCode, 200);
  assert.match(page.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.match(page.body.toString('utf8'), /<html lang="ar" dir="rtl">/);

  const script = await call(handler, 'GET', '/assets/app.mjs');
  assert.equal(script.statusCode, 200);
  assert.match(script.headers['content-type'], /javascript/);
  assert.match(script.body.toString('utf8'), /directory\.machine\.code\.change/);
  assert.match(script.body.toString('utf8'), /\/api\/v3\/admin\/conflicts/);
  assert.match(script.body.toString('utf8'), /اعتماد القيمة المقترحة/);
  assert.match(script.body.toString('utf8'), /\/api\/v3\/admin\/audit/);
  assert.match(script.body.toString('utf8'), /عرض التغيير المنقّح/);
  assert.match(script.body.toString('utf8'), /\/api\/v3\/admin\/approvals/);
  assert.match(script.body.toString('utf8'), /\/api\/v3\/maintenance\/machines\/\$\{row\.id\}\/history/);
  assert.match(script.body.toString('utf8'), /\/api\/v3\/maintenance\/reports\/candidates/);
  assert.match(script.body.toString('utf8'), /\/api\/v3\/maintenance\/reports\/\$\{encodeURIComponent\(report\.reportVersionId\)\}\/export/);
  assert.match(script.body.toString('utf8'), /\/api\/v3\/maintenance\/reports\/photo-preview/);
  assert.match(script.body.toString('utf8'), /ملاحظة داخلية بعد مراجعة الصور/);
  assert.match(script.body.toString('utf8'), /selectedInternalNotes/);
  assert.match(script.body.toString('utf8'), /تنزيل \$\{report\.reportKind/);
  assert.match(script.body.toString('utf8'), /اختار الصور والأسباب والإجراءات يدويًا/);
  assert.match(script.body.toString('utf8'), /\/api\/v3\/admin\/gps\/duty-sessions/);
  assert.match(script.body.toString('utf8'), /\/api\/v3\/admin\/gps\/routes\/propose/);
  assert.match(script.body.toString('utf8'), /لا تظهر خريطة جغرافية أو طرق/);
  const styles = await call(handler, 'GET', '/assets/app.css');
  assert.equal(styles.statusCode, 200);
  assert.match(styles.body.toString('utf8'), /\.report-candidate-option/);
  assert.match(styles.body.toString('utf8'), /\.report-preview \.table-head/);
  assert.match(styles.body.toString('utf8'), /\.report-photo-thumb/);
  assert.match(styles.body.toString('utf8'), /\.gps-track/);
  assert.equal((await call(handler, 'GET', '/..\\server.mjs')).statusCode, 404);
});

test('local API serves every module the V3 web shell imports', async () => {
  const handler = createApiHandler(env);
  const source = await readFile(new URL('../../apps/web/assets/app.mjs', import.meta.url), 'utf8');
  const relativeImports = [...source.matchAll(/from\s+'(\.\/[^']+)'/g)].map((match) => match[1]);
  assert.ok(relativeImports.length > 0, 'the web shell is expected to import at least one local module');

  for (const specifier of new Set(relativeImports)) {
    const assetPath = `/assets/${specifier.slice(2)}`;
    const asset = await call(handler, 'GET', assetPath);
    assert.equal(asset.statusCode, 200, `${assetPath} must be served or the browser module graph fails`);
    assert.match(asset.headers['content-type'], /javascript/);
    assert.equal(asset.headers['x-content-type-options'], 'nosniff');
  }
});

test('GPS track presentation module is served for the web shell', async () => {
  const handler = createApiHandler(env);
  const asset = await call(handler, 'GET', '/assets/gps-track-presentation.mjs');
  assert.equal(asset.statusCode, 200);
  assert.match(asset.headers['content-type'], /javascript/);
  assert.equal(asset.headers['x-content-type-options'], 'nosniff');
  assert.match(asset.body.toString('utf8'), /collapseStationaryGpsJitter/);
  assert.match(asset.body.toString('utf8'), /minimumDistanceMeters/);
});

test('auth profile endpoint returns only the current session profile projection', async () => {
  const principal = {
    userId: '123e4567-e89b-42d3-a456-426614174010',
    deviceId: '123e4567-e89b-42d3-a456-426614174011',
    appCode: 'web', role: 'admin', permissionCodes: ['directory.manage'],
    accessToken: 'must-not-be-returned', passwordHash: 'must-not-be-returned'
  };
  const handler = createApiHandler(env, { resolvePrincipal: async () => principal });
  const response = await call(handler, 'GET', '/api/v3/auth/me');
  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body), {
    profile: {
      userId: principal.userId,
      deviceId: principal.deviceId,
      appCode: 'web', role: 'admin', permissionCodes: ['directory.manage']
    }
  });
  assert.equal(response.body.includes('must-not-be-returned'), false);
  assert.equal((await call(createApiHandler(env), 'GET', '/api/v3/auth/me')).statusCode, 503);
  assert.equal((await call(createApiHandler(env, { resolvePrincipal: async () => null }), 'GET', '/api/v3/auth/me')).statusCode, 401);
});

test('first-admin setup API exposes setup status and delegates a one-time local request', async () => {
  let submitted;
  const handler = createApiHandler(env, {
    getFirstAdminSetupStatus: async () => ({ setupRequired: true }),
    createFirstAdmin: async (input) => { submitted = input; return { status: 'created' }; }
  });
  const status = await call(handler, 'GET', '/api/v3/setup/status');
  assert.equal(status.statusCode, 200);
  assert.deepEqual(JSON.parse(status.body), { setupRequired: true });

  const input = {
    login: 'synthetic-admin', password: 'synthetic-first-admin-password',
    passwordConfirmation: 'synthetic-first-admin-password', installationId: 'synthetic-web-installation'
  };
  const created = await call(handler, 'POST', '/api/v3/setup/admin', true, input);
  assert.equal(created.statusCode, 201);
  assert.deepEqual(submitted, input);
  assert.equal(JSON.stringify(JSON.parse(created.body)).includes(input.password), false);
  assert.equal((await call(createApiHandler(env), 'GET', '/api/v3/setup/status')).statusCode, 503);
});
