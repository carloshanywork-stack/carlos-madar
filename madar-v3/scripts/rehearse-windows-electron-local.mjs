import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { resolveV3Path } from '../src/safety/boundaries.mjs';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const mainFile = join(projectRoot, 'apps', 'windows', 'main.cjs');
const packagedMode = process.argv.includes('--packaged');
const packagedRelativePath = '.artifacts/windows/win-unpacked/MADAR V3.exe';
const packagedExecutable = packagedMode ? resolveV3Path(packagedRelativePath) : null;
const port = 4174;
const protectedKeyMarker = Buffer.from('MADAR-V3-SAFESTORAGE-KEY-1\n', 'ascii');
const portProbe = createServer();

if (process.platform !== 'win32') {
  process.stdout.write('SKIP: Electron Windows rehearsal requires a Windows host.\n');
  process.exit(0);
}

try {
  await new Promise((resolveListen, rejectListen) => {
    const onError = (error) => rejectListen(error);
    portProbe.once('error', onError);
    portProbe.listen(port, '127.0.0.1', () => {
      portProbe.off('error', onError);
      resolveListen();
    });
  });
} catch (error) {
  if (['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL'].includes(error?.code)) {
    process.stdout.write(`SKIP: isolated V3 test endpoint 127.0.0.1:${port} is in use; no request was sent.\n`);
    process.exit(0);
  }
  throw error;
}
await new Promise((resolveClose) => portProbe.close(resolveClose));

const profileRelative = `.local-data/windows-smoke-${process.pid}-${Date.now()}`;
const profileRoot = resolveV3Path(profileRelative);
const profilePath = relative(projectRoot, profileRoot);
const runtimeProfileRoot = packagedMode
  ? join(profileRoot, 'windows-roaming-data', 'MADAR V3')
  : profileRoot;
let application;
const diagnostics = [];

function minimalElectronEnvironment() {
  const allowed = ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE'];
  const env = Object.fromEntries(allowed.filter((key) => process.env[key]).map((key) => [key, process.env[key]]));
  env.APPDATA = join(profileRoot, 'windows-roaming-data');
  env.LOCALAPPDATA = join(profileRoot, 'windows-local-data');
  if (!packagedMode) env.MADAR_V3_TEST_DATA_ROOT = profilePath;
  return env;
}

async function launchV3() {
  const launched = await electron.launch({
    ...(packagedMode ? { executablePath: packagedExecutable } : {}),
    args: packagedMode
      ? [`--user-data-dir=${runtimeProfileRoot}`]
      : [`--user-data-dir=${join(profileRoot, 'electron-user-data')}`, mainFile],
    cwd: projectRoot,
    env: minimalElectronEnvironment(),
    timeout: 30000
  });
  launched.on('console', async (message) => {
    const values = await Promise.all(message.args().map((argument) => argument.jsonValue().catch(() => '[unavailable]')));
    diagnostics.push(values.map(String).join(' '));
  });
  const child = launched.process();
  child.stdout?.on('data', (chunk) => diagnostics.push(String(chunk).trim()));
  child.stderr?.on('data', (chunk) => diagnostics.push(String(chunk).trim()));
  child.on('exit', (code, signal) => diagnostics.push(`Electron exited: code=${code}, signal=${signal}`));
  return launched;
}

async function firstWindowOf(launched) {
  try {
    return await launched.firstWindow();
  } catch (error) {
    throw new Error([error?.message, ...diagnostics].filter(Boolean).join('\n'));
  }
}

try {
  if (packagedMode) assert.equal(existsSync(packagedExecutable), true, 'packaged V3 executable must exist');
  assert.equal(existsSync(profileRoot), false, 'test profile must be unique and new');

  application = await launchV3();
  let window = await firstWindowOf(application);
  window.on('pageerror', (error) => diagnostics.push(`Renderer error: ${error.message}`));
  window.on('requestfailed', (request) => diagnostics.push(`Request failed: ${request.url()} ${request.failure()?.errorText ?? ''}`));
  try {
    await window.waitForLoadState('domcontentloaded', { timeout: 10000 });
  } catch (error) {
    throw new Error([error?.message, ...diagnostics].filter(Boolean).join('\n'));
  }
  const initial = await window.evaluate(async () => ({
    title: document.title,
    exposedProduct: window.madarV3Desktop?.product ?? null,
    exposedPlatform: window.madarV3Desktop?.platform ?? null,
    requireType: typeof require,
    status: await window.madarV3Desktop?.getLocalStatus()
  }));
  assert.equal(initial.title, 'MADAR V3');
  assert.equal(initial.exposedProduct, 'MADAR V3');
  assert.equal(initial.exposedPlatform, 'windows');
  assert.equal(initial.requireType, 'undefined', 'renderer must not expose require');
  assert.equal(initial.status.connection, 'offline');
  assert.equal(initial.status.lastCheckedAt, null, 'startup must not initiate a health check');
  assert.equal(initial.status.queue.statuses.queued, 0);
  assert.equal(initial.status.protectedStorage, true);
  assert.equal(typeof initial.status.diskSpace.lowSpace, 'boolean');
  assert.ok(initial.status.diskSpace.availableBytes === null || initial.status.diskSpace.availableBytes >= 0);
  await window.waitForFunction(() => document.querySelector('#app-version')?.textContent?.startsWith('الإصدار'));
  if (packagedMode) {
    const screenshotPath = join(projectRoot, '.artifacts', 'windows', 'MADAR-V3-dashboard-smoke.png');
    mkdirSync(dirname(screenshotPath), { recursive: true });
    await window.screenshot({ path: screenshotPath, fullPage: true });
  }

  await window.locator('#check-connection').click();
  await window.locator('#connection-label').getByText('واجهة V3 تستجيب').waitFor();
  const checked = await window.evaluate(() => window.madarV3Desktop.getLocalStatus());
  assert.equal(checked.connection, 'api_shell_only');
  assert.equal(checked.queue.statuses.queued, 0);
  assert.ok(Number.isFinite(Date.parse(checked.lastCheckedAt)));
  assert.match(await window.locator('#connection-details').textContent(), /يلزم الدخول للتحقق/);

  const privateSentinels = [
    'private.example', 'sensitive.user@example.test', 'SYNTHETIC-SECRET-XYZ',
    '30.0444', '31.2357', '01012345678', '2400 EGP', 'C:\\Users\\Synthetic User\\private.db'
  ];
  await window.locator('#diagnostic-description').fill('تعذر الدخول: https://private.example/path; sensitive.user@example.test; token=SYNTHETIC-SECRET-XYZ; 30.0444,31.2357; 01012345678; 2400 EGP; C:\\Users\\Synthetic User\\private.db');
  await window.locator('#diagnostic-reviewed').check();
  await window.locator('#diagnostic-preview-button').click();
  await window.locator('#diagnostic-preview:not([hidden])').waitFor();
  const diagnosticJson = await window.locator('#diagnostic-preview').textContent();
  const diagnosticReport = JSON.parse(diagnosticJson);
  assert.equal(diagnosticReport.attachmentsIncluded, false);
  assert.equal(diagnosticReport.manuallyExported, true);
  assert.equal(diagnosticReport.application.code, 'windows');
  assert.equal(diagnosticReport.sync.connection, 'api_shell_only');
  assert.equal(await window.locator('#diagnostic-save-button').isEnabled(), true);
  for (const privateValue of privateSentinels) {
    assert.equal(diagnosticJson.includes(privateValue), false, `diagnostic preview retained private value: ${privateValue}`);
  }
  assert.equal(diagnosticReport.incident.description.includes('بيانات دخول محذوفة'), true);
  await window.locator('#diagnostic-description').fill('وصف عام من دون بيانات حساسة');
  assert.equal(await window.locator('#diagnostic-preview').isVisible(), false, 'editing incident details must invalidate the old preview');
  assert.equal(await window.locator('#diagnostic-save-button').isEnabled(), false, 'editing incident details must disable stale export');

  await window.locator('#login-name').fill('synthetic.windows.user');
  await window.locator('#login-password').fill('synthetic-windows-password');
  await window.locator('#login-button').click();
  await window.locator('#auth-status').getByText('خدمة الدخول مش مهيأة في تشغيل V3 المحلي ده.').waitFor();
  assert.equal(await window.locator('#login-password').inputValue(), '');
  assert.equal(await window.locator('#auth-profile').isVisible(), false, 'unconfigured authentication must not create a local authenticated profile');

  await application.close();
  application = null;

  const databaseFile = join(runtimeProfileRoot, 'sync-queue.sqlite');
  const keyFile = join(runtimeProfileRoot, 'queue-key.safestorage');
  const statusFile = join(runtimeProfileRoot, 'connection-state.json');
  const sessionFile = join(runtimeProfileRoot, 'windows-session.safestorage');
  const filesUnderProfile = readdirSync(profileRoot, { recursive: true }).slice(0, 40).join(', ');
  for (const filename of [databaseFile, keyFile, statusFile, sessionFile]) {
    assert.equal(existsSync(filename), true, `expected isolated V3 profile file: ${filename}; profile content: ${filesUnderProfile}`);
    assert.ok(statSync(filename).size > 0, `expected non-empty isolated V3 profile file: ${filename}`);
  }
  const persistedStatus = JSON.parse(readFileSync(statusFile, 'utf8'));
  assert.equal(persistedStatus.connection, 'api_shell_only');
  const encryptedDatabase = readFileSync(databaseFile);
  assert.equal(encryptedDatabase.subarray(0, 16).equals(Buffer.from('SQLite format 3\0')), false);
  assert.equal(encryptedDatabase.includes(Buffer.from('v3_sync_queue_operations')), false);
  assert.equal(readFileSync(keyFile).subarray(0, protectedKeyMarker.length).equals(protectedKeyMarker), true);
  const encryptedSession = readFileSync(sessionFile);
  assert.equal(encryptedSession.subarray(0, Buffer.byteLength('MADAR-V3-WINDOWS-SESSION-1\n')).toString(), 'MADAR-V3-WINDOWS-SESSION-1\n');
  assert.equal(encryptedSession.includes(Buffer.from('synthetic-windows-password')), false);

  application = await launchV3();
  window = await firstWindowOf(application);
  await window.locator('#auth-status').getByText('سجّل الدخول بحساب MADAR V3').waitFor();
  const reopened = await window.evaluate(() => window.madarV3Desktop.getLocalStatus());
  assert.equal(reopened.connection, 'api_shell_only');
  assert.equal(reopened.queue.statuses.queued, 0);
  await application.close();
  application = null;
  const releasedPort = createServer();
  await new Promise((resolveListen, rejectListen) => {
    releasedPort.once('error', rejectListen);
    releasedPort.listen(port, '127.0.0.1', () => resolveListen());
  });
  await new Promise((resolveClose) => releasedPort.close(resolveClose));
  process.stdout.write(`PASS: ${packagedMode ? 'packaged ' : ''}isolated Electron startup, sandboxed preload, owned loopback API, safe AUTH_NOT_CONFIGURED response, protected session profile, protected queue profile and reopen persistence.\n`);
} finally {
  if (application) await application.close().catch(() => {});
  if (existsSync(profileRoot)) rmSync(profileRoot, { recursive: true, force: true });
}
