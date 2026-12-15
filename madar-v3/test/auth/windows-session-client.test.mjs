import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createWindowsSessionClient, WINDOWS_SESSION_FILE_MARKER } from '../../src/auth/windows-session-client.mjs';
import { resolveV3Path } from '../../src/safety/boundaries.mjs';

const wrappingKey = Buffer.from('fedcba9876543210fedcba9876543210');
const accessToken = 'A'.repeat(43);
const userId = '50000000-0000-4000-8000-000000000001';
const deviceId = '50000000-0000-4000-8000-000000000002';

function makeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext) => {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', wrappingKey, nonce);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
    },
    decryptString: (encrypted) => {
      const bytes = Buffer.from(encrypted);
      const decipher = createDecipheriv('aes-256-gcm', wrappingKey, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString('utf8');
    }
  };
}

function makeProfile() {
  return {
    profile: {
      userId,
      deviceId,
      appCode: 'windows',
      role: 'admin',
      permissionCodes: ['devices.manage', 'audit.read']
    }
  };
}

async function withFixture(run) {
  const localDataRoot = resolveV3Path('.local-data');
  mkdirSync(localDataRoot, { recursive: true, mode: 0o700 });
  const dataRootPath = mkdtempSync(join(localDataRoot, 'windows-session-client-'));
  const safeStorage = makeSafeStorage();
  const api = {
    approved: false,
    failMeWith: 0,
    receivedSessions: [],
    logoutAuthorization: null,
    server: null,
    origin: null
  };
  api.server = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json');
    if (request.method === 'GET' && request.url === '/api/v3/auth/me') {
      if (api.failMeWith) {
        const status = api.failMeWith;
        api.failMeWith = 0;
        response.writeHead(status).end(JSON.stringify({ error: { code: 'TEMPORARY_FAILURE' } }));
        return;
      }
      if (request.headers.authorization !== `Bearer ${accessToken}`) {
        response.writeHead(401).end(JSON.stringify({ error: { code: 'UNAUTHENTICATED' } }));
        return;
      }
      response.writeHead(200).end(JSON.stringify(makeProfile()));
      return;
    }
    if (request.method === 'POST' && request.url === '/api/v3/auth/sessions') {
      let text = '';
      for await (const chunk of request) text += chunk;
      const body = JSON.parse(text);
      api.receivedSessions.push(body);
      if (!api.approved) {
        response.writeHead(200).end(JSON.stringify({ status: 'device_pending', deviceId }));
        return;
      }
      response.writeHead(200).end(JSON.stringify({
        status: 'authenticated', accessToken, userId, deviceId, appCode: 'windows'
      }));
      return;
    }
    if (request.method === 'POST' && request.url === '/api/v3/auth/logout') {
      api.logoutAuthorization = request.headers.authorization ?? null;
      response.writeHead(200).end(JSON.stringify({ status: 'revoked' }));
      return;
    }
    response.writeHead(404).end(JSON.stringify({ error: { code: 'NOT_FOUND' } }));
  });

  await new Promise((resolveListen, rejectListen) => {
    api.server.once('error', rejectListen);
    api.server.listen(0, '127.0.0.1', () => {
      api.server.off('error', rejectListen);
      api.origin = `http://127.0.0.1:${api.server.address().port}`;
      resolveListen();
    });
  });
  const createClient = () => createWindowsSessionClient({
    safeStorage, dataRootPath, platform: 'win32', apiOrigin: api.origin, timeoutMs: 2000
  });
  try {
    await run({ api, createClient, dataRootPath, safeStorage });
  } finally {
    await new Promise((resolveClose) => api.server.close(resolveClose));
    rmSync(dataRootPath, { recursive: true, force: true });
  }
}

test('Windows session client handles pending approval, encrypted restore, transient API errors, and revocation', async () => {
  await withFixture(async ({ api, createClient, dataRootPath }) => {
    const client = createClient();
    assert.deepEqual(await client.getStatus(), { status: 'signed_out' });
    assert.equal(api.receivedSessions.length, 0, 'signed-out status does not call the API');

    const credentials = { login: 'synthetic.windows.user', password: 'synthetic-windows-password' };
    assert.deepEqual(await client.login(credentials), { status: 'device_pending' });
    assert.equal(api.receivedSessions[0].login, credentials.login);
    assert.equal(api.receivedSessions[0].password, credentials.password);
    assert.equal(api.receivedSessions[0].appCode, 'windows');
    assert.equal(api.receivedSessions[0].platform, 'windows');
    assert.match(api.receivedSessions[0].installationId, /^[0-9a-f-]{36}$/i);

    api.approved = true;
    assert.deepEqual(await client.login(credentials), {
      status: 'authenticated', profile: { role: 'admin', permissionCodes: ['devices.manage', 'audit.read'] }
    });
    assert.equal(api.receivedSessions[1].installationId, api.receivedSessions[0].installationId);

    const sessionPath = join(dataRootPath, 'windows-session.safestorage');
    assert.equal(existsSync(sessionPath), true);
    const protectedBytes = readFileSync(sessionPath);
    assert.equal(protectedBytes.subarray(0, Buffer.byteLength(WINDOWS_SESSION_FILE_MARKER)).toString(), WINDOWS_SESSION_FILE_MARKER);
    for (const secret of [credentials.login, credentials.password, accessToken]) {
      assert.equal(protectedBytes.includes(Buffer.from(secret)), false, `session file must not reveal ${secret}`);
    }

    const reopenedClient = createClient();
    const protectedBeforeFailure = readFileSync(sessionPath);
    api.failMeWith = 503;
    assert.deepEqual(await reopenedClient.getStatus(), { status: 'error', code: 'API_UNAVAILABLE' });
    assert.deepEqual(readFileSync(sessionPath), protectedBeforeFailure, 'temporary server failures preserve encrypted credentials');
    assert.deepEqual(await reopenedClient.getStatus(), {
      status: 'authenticated', profile: { role: 'admin', permissionCodes: ['devices.manage', 'audit.read'] }
    });

    assert.deepEqual(await reopenedClient.logout(), { status: 'signed_out' });
    assert.equal(api.logoutAuthorization, `Bearer ${accessToken}`);
    assert.deepEqual(await reopenedClient.getStatus(), { status: 'signed_out' });
  });
});

test('Windows session storage fails closed on corrupt bytes and never overwrites them', async () => {
  await withFixture(async ({ createClient, dataRootPath }) => {
    const sessionPath = join(dataRootPath, 'windows-session.safestorage');
    const corrupt = Buffer.from('tampered protected session');
    mkdirSync(dataRootPath, { recursive: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(sessionPath, corrupt);
    const client = createClient();
    assert.deepEqual(await client.getStatus(), { status: 'error', code: 'SECURE_STORAGE_UNAVAILABLE' });
    assert.deepEqual(readFileSync(sessionPath), corrupt);
    assert.deepEqual(await client.login({ login: 'synthetic.windows.user', password: 'synthetic-windows-password' }), {
      status: 'error', code: 'SECURE_STORAGE_UNAVAILABLE'
    });
    assert.deepEqual(readFileSync(sessionPath), corrupt);
  });
});
