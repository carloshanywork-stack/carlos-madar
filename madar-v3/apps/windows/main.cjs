const { app, BrowserWindow, dialog, ipcMain, safeStorage } = require('electron');
const { randomUUID } = require('node:crypto');
const { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statfsSync, writeFileSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');

const PRODUCT = 'MADAR V3';
const APP_ID = 'com.madar.v3.desktop';
const LOCAL_API_HEALTH = 'http://127.0.0.1:4174/api/v3/health';
const STATUS_FILE = 'connection-state.json';
const TEST_DATA_ENV = 'MADAR_V3_TEST_DATA_ROOT';
const LOW_SPACE_WARNING_PERCENT = 10;
const APP_URL = pathToFileURL(join(__dirname, 'index.html')).href;
let profileRoot;
let queue;
let mainWindow;
let workspaceWindow;
let localApiServer;
let localDbPool;
let localFileStore;
let localTransferStagingStore;
let sessionClient;
let diagnosticExportController;
const diagnosticSteps = [];
let quitAfterQueueClose = false;

app.setName(PRODUCT);
app.setAppUserModelId(APP_ID);
profileRoot = createProfileRoot();
const hasSingleInstanceLock = app.requestSingleInstanceLock();

function assertNoSymlinkAncestors(target) {
  let current = resolve(target);
  for (;;) {
    try {
      if (lstatSync(current).isSymbolicLink()) throw new Error('مسار بيانات MADAR V3 لا يقبل روابط رمزية.');
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

function createProfileRoot() {
  const testRelative = process.env[TEST_DATA_ENV];
  let candidate;
  if (testRelative) {
    const { resolveV3Path } = require('../../src/safety/boundaries.mjs');
    candidate = resolveV3Path(testRelative);
  } else {
    candidate = app.getPath('userData');
    if (candidate.startsWith('\\\\')) throw new Error('بيانات MADAR V3 لازم تكون على قرص محلي للمستخدم.');
  }
  mkdirSync(candidate, { recursive: true, mode: 0o700 });
  assertNoSymlinkAncestors(candidate);
  const canonical = realpathSync(candidate);
  app.setPath('userData', canonical);
  return canonical;
}

function readLastConnection() {
  const filename = join(profileRoot, STATUS_FILE);
  if (!existsSync(filename)) return null;
  try {
    const value = JSON.parse(readFileSync(filename, 'utf8'));
    if (!value || !['offline', 'api_shell_only'].includes(value.connection)
        || typeof value.checkedAt !== 'string' || !Number.isFinite(Date.parse(value.checkedAt))) return null;
    return Object.freeze({ connection: value.connection, checkedAt: value.checkedAt });
  } catch {
    return null;
  }
}

function saveLastConnection(value) {
  const target = join(profileRoot, STATUS_FILE);
  const temporary = target + '.' + randomUUID() + '.tmp';
  writeFileSync(temporary, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temporary, target);
}

function getDiskSpace() {
  try {
    const info = statfsSync(profileRoot);
    const blockSize = Number(info.bsize);
    const availableBytes = Math.max(0, Number(info.bavail) * blockSize);
    const totalBytes = Math.max(0, Number(info.blocks) * blockSize);
    const availablePercent = totalBytes > 0
      ? Math.max(0, Math.min(100, Math.floor((availableBytes / totalBytes) * 100)))
      : null;
    return Object.freeze({
      availableBytes,
      totalBytes,
      availablePercent,
      lowSpace: availablePercent !== null && availablePercent <= LOW_SPACE_WARNING_PERCENT
    });
  } catch {
    return Object.freeze({ availableBytes: null, totalBytes: null, availablePercent: null, lowSpace: false });
  }
}

async function localQueueSummary() {
  return queue.getStatusSummary();
}

async function getLocalStatus() {
  const summary = await localQueueSummary();
  const lastConnection = readLastConnection();
  const diskSpace = getDiskSpace();
  return Object.freeze({
    product: PRODUCT,
    version: app.getVersion(),
    connection: lastConnection?.connection ?? 'offline',
    lastCheckedAt: lastConnection?.checkedAt ?? null,
    queue: summary,
    diskSpace,
    protectedStorage: true
  });
}

async function checkLocalApi() {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  let record;
  try {
    const response = await fetch(LOCAL_API_HEALTH, {
      method: 'GET',
      headers: { accept: 'application/json' },
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'error',
      signal: controller.signal
    });
    const text = await response.text();
    if (text.length > 16 * 1024) throw new Error('LOCAL_API_RESPONSE_INVALID');
    let body;
    try { body = JSON.parse(text); } catch { throw new Error('LOCAL_API_RESPONSE_INVALID'); }
    if (!response.ok || body?.product !== PRODUCT || body?.externalConnections !== 'disabled') {
      throw new Error('LOCAL_API_IDENTITY_UNVERIFIED');
    }
    record = Object.freeze({ connection: 'api_shell_only', checkedAt: new Date().toISOString() });
  } catch (error) {
    const code = ['LOCAL_API_RESPONSE_INVALID', 'LOCAL_API_IDENTITY_UNVERIFIED'].includes(error?.message)
      ? error.message : 'LOCAL_API_UNAVAILABLE';
    record = Object.freeze({ connection: 'offline', checkedAt: new Date().toISOString(), code });
  } finally {
    clearTimeout(timeout);
  }
  saveLastConnection(record);
  recordDiagnosticStep('connection_check');
  return getLocalStatus();
}

function recordDiagnosticStep(code) {
  if (!['app_started', 'connection_check', 'login_attempt', 'logout'].includes(code)) return;
  diagnosticSteps.push(Object.freeze({ code, occurredAt: new Date().toISOString() }));
  if (diagnosticSteps.length > 20) diagnosticSteps.shift();
}

async function createDiagnosticContext() {
  const [queueSummary] = await Promise.all([localQueueSummary()]);
  return Object.freeze({
    appCode: 'windows',
    appVersion: app.getVersion(),
    platform: process.platform,
    architecture: process.arch,
    electronVersion: process.versions.electron,
    nodeVersion: process.versions.node,
    connection: readLastConnection()?.connection ?? 'offline',
    diskFreePercent: getDiskSpace().availablePercent,
    queueSummary,
    recentSteps: diagnosticSteps.slice(-20)
  });
}

async function saveDiagnosticReport(filePath, contents) {
  writeFileSync(filePath, contents, { flag: 'wx', mode: 0o600 });
}

function assertTrustedIpcSender(event) {
  if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame?.url !== APP_URL) {
    throw new Error('MADAR V3 IPC caller is not the local application window.');
  }
}


const LOCAL_WORKSPACE_ORIGIN = 'http://127.0.0.1:4174';
function openWorkspaceWindow() {
  if (workspaceWindow && !workspaceWindow.isDestroyed()) {
    if (workspaceWindow.isMinimized()) workspaceWindow.restore();
    workspaceWindow.focus();
    return { status: 'focused', url: LOCAL_WORKSPACE_ORIGIN };
  }
  workspaceWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: 'MADAR V3 — مساحة العمل',
    backgroundColor: '#f2f5f8',
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      devTools: !app.isPackaged
    }
  });
  workspaceWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  workspaceWindow.webContents.on('will-navigate', (event, target) => {
    if (!String(target).startsWith(LOCAL_WORKSPACE_ORIGIN)) event.preventDefault();
  });
  workspaceWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  workspaceWindow.on('closed', () => { workspaceWindow = null; });
  workspaceWindow.loadURL(LOCAL_WORKSPACE_ORIGIN + '/');
  return { status: 'opened', url: LOCAL_WORKSPACE_ORIGIN };
}

function registerIpc() {
  ipcMain.handle('madar-v3:status', (event) => {
    assertTrustedIpcSender(event);
    return getLocalStatus();
  });
  ipcMain.handle('madar-v3:check-local-api', (event) => {
    assertTrustedIpcSender(event);
    return checkLocalApi();
  });
  ipcMain.handle('madar-v3:auth-status', (event) => {
    assertTrustedIpcSender(event);
    return sessionClient.getStatus();
  });
  ipcMain.handle('madar-v3:auth-login', (event, input) => {
    assertTrustedIpcSender(event);
    recordDiagnosticStep('login_attempt');
    return sessionClient.login(input);
  });
  ipcMain.handle('madar-v3:auth-logout', (event) => {
    assertTrustedIpcSender(event);
    recordDiagnosticStep('logout');
    return sessionClient.logout();
  });
  ipcMain.handle('madar-v3:diagnostic-preview', async (event, input) => {
    assertTrustedIpcSender(event);
    return diagnosticExportController.preview(input);
  });
  ipcMain.handle('madar-v3:open-workspace', (event) => {
    assertTrustedIpcSender(event);
    return openWorkspaceWindow();
  });
  ipcMain.handle('madar-v3:diagnostic-save', async (event, token) => {
    assertTrustedIpcSender(event);
    if (typeof token !== 'string') return { status: 'error', code: 'DIAGNOSTIC_PREVIEW_EXPIRED' };
    return diagnosticExportController.save(token);
  });
}
function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 820,
    minHeight: 600,
    show: false,
    backgroundColor: '#f2f5f8',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      devTools: !app.isPackaged
    }
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, target) => {
    if (target !== APP_URL) event.preventDefault();
  });
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault());
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.loadURL(APP_URL);
}

async function startOwnedLocalApi() {
  const [{ createApiHandler }, { startOwnedLoopbackServer }] = await Promise.all([
    import('../../apps/api/server.mjs'),
    import('../../src/safety/owned-loopback-server.mjs')
  ]);
  let integrations = {};
  if (process.env.MADAR_V3_SKIP_LOCAL_DB !== '1') {
    try {
      const [{ openLocalV3Database }, { createPostgresTransactionAdapter }, { createV3ApiIntegrations }] = await Promise.all([
        import('../../src/db/local-runtime-database.mjs'),
        import('../../src/db/postgres-transaction-adapter.mjs'),
        import('../../apps/api/integrations.mjs')
      ]);
      const dbName = process.env.MADAR_V3_LOCAL_DB_NAME || 'madar_v3_local';
      localDbPool = await openLocalV3Database({ databaseName: dbName });
      if (process.platform === 'win32') {
        try {
          const { createHmac } = require('node:crypto');
          const [{ createWindowsDpapiFileKeyProvider }, { createEncryptedLocalFileStore }, { createEncryptedTransferStagingStore }] = await Promise.all([
            import('../../src/files/windows-dpapi-file-key-provider.mjs'),
            import('../../src/files/encrypted-local-file-store.mjs'),
            import('../../src/files/encrypted-transfer-staging-store.mjs')
          ]);
          const masterKey = await createWindowsDpapiFileKeyProvider()();
          try {
            const fileKey = createHmac('sha256', masterKey).update('MADAR-V3:file-content:v1').digest();
            const transferKey = createHmac('sha256', masterKey).update('MADAR-V3:file-transfer-staging:v1').digest();
            localFileStore = createEncryptedLocalFileStore({ key: fileKey });
            localTransferStagingStore = createEncryptedTransferStagingStore({ key: transferKey });
            fileKey.fill(0);
            transferKey.fill(0);
          } finally {
            masterKey.fill(0);
          }
        } catch (fileErr) {
          console.warn('MADAR V3 DPAPI file store unavailable:', fileErr?.code ?? fileErr?.message);
        }
      }
      integrations = createV3ApiIntegrations(createPostgresTransactionAdapter(localDbPool), {
        fileStore: localFileStore,
        transferStagingStore: localTransferStagingStore
      });
    } catch (dbErr) {
      console.warn('MADAR V3 local DB integration deferred:', dbErr?.code ?? dbErr?.message);
      localFileStore?.close?.();
      localTransferStagingStore?.close?.();
      localFileStore = null;
      localTransferStagingStore = null;
      await localDbPool?.end?.().catch(() => {});
      localDbPool = null;
      integrations = {};
    }
  }
  const handler = createApiHandler({
    MADAR_V3_MODE: 'local-test',
    MADAR_V3_HOST: '127.0.0.1',
    MADAR_V3_API_PORT: '4174',
    MADAR_V3_WEB_PORT: '4173',
    MADAR_V3_DATA_ROOT: './.local-data'
  }, integrations);
  try {
    localApiServer = await startOwnedLoopbackServer(handler, { port: 4174 });
  } catch (error) {
    if (error?.code === 'EADDRINUSE') {
      throw new Error('المنفذ المحلي المحجوز لواجهة V3 مستخدم؛ أغلق التطبيق الذي يستخدمه قبل فتح عميل Windows.');
    }
    throw error;
  }
}
async function closeOwnedLocalApi() {
  if (localApiServer) {
    const server = localApiServer;
    localApiServer = null;
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }
  localFileStore?.close?.();
  localTransferStagingStore?.close?.();
  localFileStore = null;
  localTransferStagingStore = null;
  if (localDbPool) {
    const pool = localDbPool;
    localDbPool = null;
    await pool.end().catch(() => {});
  }
}

async function initialize() {
  if (process.platform !== 'win32' && !process.env.MADAR_V3_ALLOW_NONWINDOWS_SMOKE) {
    throw new Error('MADAR V3 Windows runtime is available on Windows only.');
  }
  await startOwnedLocalApi();
  const { createElectronSafeStorageQueueKeyProvider } = await import('../../src/sync/electron-safe-storage-key-provider.mjs');
  const { createEncryptedSqliteQueueRepository } = await import('../../src/sync/encrypted-sqlite-queue.mjs');
  const keyProvider = createElectronSafeStorageQueueKeyProvider({ safeStorage, dataRootPath: profileRoot });
  queue = await createEncryptedSqliteQueueRepository({ keyProvider, dataRootPath: profileRoot });
  const { createWindowsSessionClient } = await import('../../src/auth/windows-session-client.mjs');
  sessionClient = createWindowsSessionClient({ safeStorage, dataRootPath: profileRoot });
  const { createDiagnosticExportController } = await import('../../src/diagnostics/diagnostic-report.mjs');
  diagnosticExportController = createDiagnosticExportController({
    contextProvider: createDiagnosticContext,
    showSaveDialog: (suggestedFileName) => dialog.showSaveDialog(mainWindow, {
      title: 'حفظ تقرير MADAR V3 بعد المراجعة',
      defaultPath: suggestedFileName,
      buttonLabel: 'حفظ التقرير',
      filters: [{ name: 'تقرير تشخيص JSON', extensions: ['json'] }],
      properties: ['createDirectory']
    }),
    writeReport: saveDiagnosticReport
  });
  recordDiagnosticStep('app_started');
  registerIpc();
  createWindow();
}

if (hasSingleInstanceLock) {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(initialize).catch((error) => {
    console.error('MADAR V3 desktop initialization failed:', error?.message ?? 'unknown error');
    app.exit(1);
  });
} else {
  app.quit();
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', (event) => {
  if (!queue || quitAfterQueueClose) return;
  event.preventDefault();
  quitAfterQueueClose = true;
  Promise.all([
    queue.close().catch((error) => console.error('MADAR V3 queue close failed:', error?.message ?? 'unknown error')),
    closeOwnedLocalApi()
  ]).finally(() => app.exit(0));
});
