import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

const root = mkdtempSync(join(tmpdir(), 'madar-v2-release-distribution-'));
const releasePath = join(root, 'madar-rep-release.apk');
const fallbackManagerPath = join(root, 'madar-manager.apk');
const signerFingerprint = 'a'.repeat(64);
process.env.NODE_ENV = 'test';
process.env.COOKIE_SECURE = 'false';
process.env.MADAR_V2_DATABASE_PATH = join(root, 'data', 'release.sqlite');
process.env.MADAR_V2_DATA_DIR = join(root, 'data');
process.env.MADAR_V2_STORAGE_ROOT = join(root, 'storage');
process.env.MADAR_V2_BACKUP_ROOT = join(root, 'backups');
process.env.MADAR_V2_OFFLINE_MAP_PATH = join(root, 'offline.mbtiles');
process.env.MADAR_V2_OFFLINE_MAPS_DIR = '';
process.env.MADAR_REP_APK_PATH = releasePath;
process.env.MADAR_MANAGER_APK_PATH = fallbackManagerPath;
process.env.MADAR_REP_SIGNER_CERT_SHA256 = signerFingerprint;
process.env.MADAR_REP_MIN_SUPPORTED_VERSION_CODE = '0';
process.env.STORAGE_MOUNT_PATH = '';

const [{ app }, { db }, { initializeDatabase }] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
]);
initializeDatabase({ initialAdminPassword: '' });

const server = app.listen(0, '127.0.0.1');
await new Promise((resolve, reject) => {
  server.once('listening', resolve);
  server.once('error', reject);
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  if (db.open) db.close();
  rmSync(root, { recursive: true, force: true });
});

function cookieValue(setCookie) {
  return (setCookie.split(';', 1)[0] ?? '').trim();
}

async function request(path, options = {}, cookie) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.headers ?? {}),
      ...(cookie ? { cookie } : {}),
    },
  });
  const contentType = response.headers.get('content-type') ?? '';
  return {
    response,
    body: contentType.includes('application/json') ? await response.json() : await response.text(),
    cookie: cookieValue(response.headers.getSetCookie?.()[0] ?? response.headers.get('set-cookie') ?? ''),
  };
}

function jsonOptions(method, body) {
  return { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}

function writeRelease(versionCode, bytes) {
  writeFileSync(releasePath, bytes);
  writeFileSync(`${releasePath}.manifest.json`, JSON.stringify({
    sourceRevision: 'c'.repeat(40),
    sourceTreeDirty: false,
    builtAt: new Date().toISOString(),
    versionCode,
    versionName: `2.1.${versionCode - 1300}`,
    buildType: 'release',
    apkSha256: createHash('sha256').update(bytes).digest('hex'),
    signerCertificateSha256: signerFingerprint,
  }));
}

test('APK status and download follow registered release eligibility', async () => {
  const fallbackBytes = Buffer.from('synthetic-manager-fallback');
  writeFileSync(fallbackManagerPath, fallbackBytes);

  const setup = await request('/api/auth/setup', jsonOptions('POST', {
    username: 'release-admin', fullName: 'Release Test Admin', password: 'Release-Admin-Pass-2026!',
  }));
  assert.equal(setup.response.status, 201);
  const adminCookie = setup.cookie;

  const managerStatus = await request('/download/apk/status?target=system', {}, adminCookie);
  assert.equal(managerStatus.response.status, 200);
  assert.equal(managerStatus.body.artifactType, 'fallback');
  assert.equal(managerStatus.body.available, false);
  assert.equal(managerStatus.body.reason, 'artifact_not_release');
  const managerDownload = await request('/download/apk?target=system', {}, adminCookie);
  assert.equal(managerDownload.response.status, 503);
  assert.equal(managerDownload.body.code, 'ARTIFACT_NOT_RELEASE');

  const firstBytes = Buffer.from(`synthetic-signed-release-${randomUUID()}`);
  writeRelease(1301, firstBytes);
  const publishFirst = await request('/api/system/rep-releases/publish', jsonOptions('POST', { notes: 'isolated release fixture' }), adminCookie);
  assert.equal(publishFirst.response.status, 201, JSON.stringify(publishFirst.body));
  const firstId = Number(publishFirst.body.release.id);

  const validStatus = await request('/download/apk/status');
  assert.equal(validStatus.response.status, 200);
  assert.equal(validStatus.body.artifactType, 'release');
  assert.equal(validStatus.body.available, true);
  assert.equal(validStatus.body.releaseRegistry.recorded, true);
  const validDownload = await fetch(`${baseUrl}/download/apk`);
  assert.equal(validDownload.status, 200);
  assert.deepEqual(Buffer.from(await validDownload.arrayBuffer()), firstBytes);

  db.prepare('UPDATE apk_releases SET apk_sha256 = ? WHERE id = ?').run('0'.repeat(64), firstId);
  const mismatchStatus = await request('/download/apk/status');
  assert.equal(mismatchStatus.response.status, 200);
  assert.equal(mismatchStatus.body.available, false);
  assert.equal(mismatchStatus.body.reason, 'release_artifact_mismatch');
  const mismatchDownload = await request('/download/apk');
  assert.equal(mismatchDownload.response.status, 503);
  assert.equal(mismatchDownload.body.code, 'RELEASE_ARTIFACT_MISMATCH');

  const secondBytes = Buffer.from(`synthetic-signed-release-${randomUUID()}`);
  writeRelease(1302, secondBytes);
  const publishSecond = await request('/api/system/rep-releases/publish', jsonOptions('POST', { notes: 'second isolated release fixture' }), adminCookie);
  assert.equal(publishSecond.response.status, 201, JSON.stringify(publishSecond.body));
  const secondId = Number(publishSecond.body.release.id);
  const withdrawn = await request(`/api/system/rep-releases/${secondId}/withdraw`, jsonOptions('POST', {}), adminCookie);
  assert.equal(withdrawn.response.status, 200);
  const withdrawnStatus = await request('/download/apk/status');
  assert.equal(withdrawnStatus.response.status, 200);
  assert.equal(withdrawnStatus.body.available, false);
  assert.equal(withdrawnStatus.body.reason, 'release_withdrawn');
  const withdrawnDownload = await request('/download/apk');
  assert.equal(withdrawnDownload.response.status, 410);
  assert.equal(withdrawnDownload.body.code, 'RELEASE_WITHDRAWN');
});
