import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { resolveConfinedPath } from '../safety/boundaries.mjs';

const DEFAULT_API_ORIGIN = 'http://127.0.0.1:4174';
const SESSION_FILE = 'windows-session.safestorage';
const SESSION_MARKER = Buffer.from('MADAR-V3-WINDOWS-SESSION-1\n', 'ascii');
const MAX_SESSION_FILE_BYTES = 16 * 1024;
const MAX_RESPONSE_BYTES = 16 * 1024;
const ACCESS_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const INSTALLATION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const USER_ID_RE = INSTALLATION_ID_RE;

function assertWindowsSafeStorage(safeStorage, platform) {
  if (platform !== 'win32') throw new Error('Windows session storage is available only on Windows.');
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function'
      || typeof safeStorage.encryptString !== 'function' || typeof safeStorage.decryptString !== 'function') {
    throw new TypeError('Electron safeStorage must be injected from the main process.');
  }
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows safeStorage is unavailable.');
}

function validateState(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'accessToken,installationId,version'
      || value.version !== 1
      || (value.installationId !== null && !INSTALLATION_ID_RE.test(value.installationId))
      || (value.accessToken !== null && !ACCESS_TOKEN_RE.test(value.accessToken))
      || (value.accessToken !== null && value.installationId === null)) {
    throw new Error('Protected Windows session data is invalid; refusing to replace it.');
  }
  return Object.freeze({
    version: 1,
    installationId: value.installationId,
    accessToken: value.accessToken
  });
}

function writeProtectedFile(filename, contents) {
  const temporary = filename + '.' + randomUUID() + '.tmp';
  let descriptor;
  try {
    descriptor = openSync(temporary, 'wx', 0o600);
    writeFileSync(descriptor, contents);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, filename);
  } catch (error) {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch {}
    }
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}

export function createWindowsSessionStore({
  safeStorage,
  dataRootPath,
  platform = process.platform
} = {}) {
  assertWindowsSafeStorage(safeStorage, platform);
  if (typeof dataRootPath !== 'string') throw new TypeError('an isolated Windows profile root is required');
  const filename = resolveConfinedPath(dataRootPath, SESSION_FILE);

  function read() {
    if (!existsSync(filename)) return Object.freeze({ version: 1, installationId: null, accessToken: null });
    const protectedFile = readFileSync(filename);
    if (protectedFile.length <= SESSION_MARKER.length || protectedFile.length > MAX_SESSION_FILE_BYTES
        || !protectedFile.subarray(0, SESSION_MARKER.length).equals(SESSION_MARKER)) {
      throw new Error('Protected Windows session file is invalid; refusing to replace it.');
    }
    let decoded;
    try {
      decoded = safeStorage.decryptString(protectedFile.subarray(SESSION_MARKER.length));
    } catch {
      throw new Error('Protected Windows session cannot be opened; refusing to replace it.');
    }
    if (typeof decoded !== 'string' || decoded.length > MAX_SESSION_FILE_BYTES) {
      throw new Error('Protected Windows session payload is invalid; refusing to replace it.');
    }
    let state;
    try { state = JSON.parse(decoded); } catch {
      throw new Error('Protected Windows session payload is invalid; refusing to replace it.');
    }
    return validateState(state);
  }

  function save(stateInput) {
    const state = validateState(stateInput);
    mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    const ciphertext = safeStorage.encryptString(JSON.stringify(state));
    if (!Buffer.isBuffer(ciphertext) || ciphertext.length === 0
        || ciphertext.length + SESSION_MARKER.length > MAX_SESSION_FILE_BYTES) {
      throw new Error('Windows safeStorage returned an invalid session envelope.');
    }
    writeProtectedFile(filename, Buffer.concat([SESSION_MARKER, ciphertext]));
    return state;
  }

  function ensureInstallationId() {
    const state = read();
    if (state.installationId) return state.installationId;
    const installationId = randomUUID();
    save({ version: 1, installationId, accessToken: null });
    return installationId;
  }

  function setAccessToken(installationId, accessToken) {
    if (!INSTALLATION_ID_RE.test(installationId) || !ACCESS_TOKEN_RE.test(accessToken)) {
      throw new TypeError('Windows session values are invalid.');
    }
    return save({ version: 1, installationId, accessToken });
  }

  function clearAccessToken() {
    const state = read();
    const installationId = state.installationId ?? randomUUID();
    return save({ version: 1, installationId, accessToken: null });
  }

  return Object.freeze({
    read,
    ensureInstallationId,
    setAccessToken,
    clearAccessToken,
    filename
  });
}

function safeProfile(value) {
  const profile = value?.profile;
  if (!profile || profile.appCode !== 'windows'
      || !['admin', 'operations'].includes(profile.role)
      || !USER_ID_RE.test(profile.userId ?? '')
      || !USER_ID_RE.test(profile.deviceId ?? '')
      || !Array.isArray(profile.permissionCodes)
      || profile.permissionCodes.length > 256
      || profile.permissionCodes.some((code) => typeof code !== 'string' || !/^[a-z][a-z0-9_.]{1,63}$/.test(code))) {
    return null;
  }
  return Object.freeze({
    role: profile.role,
    permissionCodes: Object.freeze([...new Set(profile.permissionCodes)])
  });
}

function publicError(code) {
  const allowed = new Set([
    'AUTH_NOT_CONFIGURED',
    'LOGIN_REJECTED',
    'UNAUTHENTICATED',
    'API_UNAVAILABLE',
    'API_RESPONSE_INVALID',
    'SECURE_STORAGE_UNAVAILABLE',
    'SESSION_REJECTED'
  ]);
  return Object.freeze({ status: 'error', code: allowed.has(code) ? code : 'API_UNAVAILABLE' });
}

export function createWindowsSessionClient({
  safeStorage,
  dataRootPath,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  apiOrigin = DEFAULT_API_ORIGIN,
  timeoutMs = 5000
} = {}) {
  const store = createWindowsSessionStore({ safeStorage, dataRootPath, platform });
  if (typeof fetchImpl !== 'function') throw new TypeError('a fetch implementation is required');
  const origin = new URL(apiOrigin);
  if (origin.protocol !== 'http:' || origin.hostname !== '127.0.0.1'
      || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('Windows authentication accepts only a loopback V3 API origin.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000) {
    throw new TypeError('timeoutMs must be between 100 and 30000');
  }

  async function request(path, { method = 'GET', body = undefined, accessToken = undefined } = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    let text;
    try {
      response = await fetchImpl(origin.origin + path, {
        method,
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(accessToken ? { authorization: 'Bearer ' + accessToken } : {})
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        signal: controller.signal
      });
      text = await response.text();
    } catch {
      throw Object.assign(new Error('V3 API unavailable.'), { code: 'API_UNAVAILABLE' });
    } finally {
      clearTimeout(timeout);
    }
    if (text.length > MAX_RESPONSE_BYTES) throw Object.assign(new Error('V3 API response is too large.'), { code: 'API_RESPONSE_INVALID' });
    let payload;
    try { payload = JSON.parse(text); } catch {
      throw Object.assign(new Error('V3 API response is invalid.'), { code: 'API_RESPONSE_INVALID' });
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw Object.assign(new Error('V3 API response is invalid.'), { code: 'API_RESPONSE_INVALID' });
    }
    return { status: response.status, ok: response.ok, payload };
  }

  async function verifyToken(accessToken) {
    const result = await request('/api/v3/auth/me', { accessToken });
    if (!result.ok) {
      const code = result.payload?.error?.code === 'AUTH_NOT_CONFIGURED'
        ? 'AUTH_NOT_CONFIGURED'
        : (result.status === 401 ? 'UNAUTHENTICATED' : (result.status >= 500 ? 'API_UNAVAILABLE' : 'SESSION_REJECTED'));
      return { valid: false, code };
    }
    const profile = safeProfile(result.payload);
    return profile ? { valid: true, profile } : { valid: false, code: 'SESSION_REJECTED' };
  }

  async function getStatus() {
    let state;
    try { state = store.read(); } catch {
      return publicError('SECURE_STORAGE_UNAVAILABLE');
    }
    if (!state.accessToken) return Object.freeze({ status: 'signed_out' });
    try {
      const verified = await verifyToken(state.accessToken);
      if (verified.valid) return Object.freeze({ status: 'authenticated', profile: verified.profile });
      if (verified.code === 'UNAUTHENTICATED' || verified.code === 'SESSION_REJECTED') store.clearAccessToken();
      return publicError(verified.code);
    } catch (error) {
      return publicError(error?.code === 'API_RESPONSE_INVALID' ? error.code : 'API_UNAVAILABLE');
    }
  }

  async function login(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
        || Object.keys(input).some((key) => !['login', 'password'].includes(key))
        || typeof input.login !== 'string' || typeof input.password !== 'string'
        || input.login.trim().length < 1 || input.login.length > 160
        || input.password.length < 1 || input.password.length > 256) {
      return publicError('LOGIN_REJECTED');
    }
    let installationId;
    try { installationId = store.ensureInstallationId(); } catch {
      return publicError('SECURE_STORAGE_UNAVAILABLE');
    }
    let result;
    try {
      result = await request('/api/v3/auth/sessions', {
        method: 'POST',
        body: {
          login: input.login,
          password: input.password,
          appCode: 'windows',
          platform: 'windows',
          installationId
        }
      });
    } catch (error) {
      return publicError(error?.code === 'API_RESPONSE_INVALID' ? error.code : 'API_UNAVAILABLE');
    }
    if (!result.ok) {
      return publicError(result.payload?.error?.code === 'AUTH_NOT_CONFIGURED'
        ? 'AUTH_NOT_CONFIGURED' : (result.status === 401 ? 'LOGIN_REJECTED' : 'API_UNAVAILABLE'));
    }
    if (result.payload.status === 'device_pending'
        && typeof result.payload.deviceId === 'string' && USER_ID_RE.test(result.payload.deviceId)) {
      return Object.freeze({ status: 'device_pending' });
    }
    const accessToken = result.payload.accessToken;
    if (result.payload.status !== 'authenticated' || !ACCESS_TOKEN_RE.test(accessToken ?? '')
        || result.payload.appCode !== 'windows' || !USER_ID_RE.test(result.payload.userId ?? '')
        || !USER_ID_RE.test(result.payload.deviceId ?? '')) {
      return publicError('SESSION_REJECTED');
    }
    let verified;
    try { verified = await verifyToken(accessToken); } catch {
      return publicError('API_UNAVAILABLE');
    }
    if (!verified.valid) {
      try { await request('/api/v3/auth/logout', { method: 'POST', accessToken }); } catch {}
      return publicError(verified.code);
    }
    try { store.setAccessToken(installationId, accessToken); } catch {
      try { await request('/api/v3/auth/logout', { method: 'POST', accessToken }); } catch {}
      return publicError('SECURE_STORAGE_UNAVAILABLE');
    }
    return Object.freeze({ status: 'authenticated', profile: verified.profile });
  }

  async function logout() {
    let state;
    try { state = store.read(); } catch {
      return publicError('SECURE_STORAGE_UNAVAILABLE');
    }
    if (!state.accessToken) return Object.freeze({ status: 'signed_out' });
    try {
      const result = await request('/api/v3/auth/logout', { method: 'POST', accessToken: state.accessToken });
      if (!result.ok || result.payload.status !== 'revoked') {
        if (result.status === 401) {
          try { store.clearAccessToken(); } catch { return publicError('SECURE_STORAGE_UNAVAILABLE'); }
          return Object.freeze({ status: 'signed_out' });
        }
        return publicError(result.payload?.error?.code === 'AUTH_NOT_CONFIGURED'
          ? 'AUTH_NOT_CONFIGURED' : (result.status >= 500 ? 'API_UNAVAILABLE' : 'SESSION_REJECTED'));
      }
    } catch (error) {
      return publicError(error?.code === 'API_RESPONSE_INVALID' ? error.code : 'API_UNAVAILABLE');
    }
    try { store.clearAccessToken(); } catch {
      return publicError('SECURE_STORAGE_UNAVAILABLE');
    }
    return Object.freeze({ status: 'signed_out' });
  }

  return Object.freeze({ getStatus, login, logout, sessionFilePath: store.filename });
}

export const WINDOWS_SESSION_API_ORIGIN = DEFAULT_API_ORIGIN;
export const WINDOWS_SESSION_FILE_MARKER = SESSION_MARKER.toString('ascii');
