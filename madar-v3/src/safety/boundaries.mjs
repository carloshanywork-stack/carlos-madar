import { lstatSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const modulePath = fileURLToPath(import.meta.url);
export const V3_ROOT = realpathSync(resolve(dirname(modulePath), '../..'));
const FORBIDDEN_ENV_KEYS = [
  'DATABASE_URL',
  'PGHOST',
  'PGPORT',
  'NEON_DATABASE_URL',
  'VERCEL_URL',
  'VERCEL_TOKEN',
  'VERCEL_PROJECT_ID',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'SSH_AUTH_SOCK'
];
const API_PORT = 4174;
const WEB_PORT = 4173;

function isWithin(root, candidate) {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel));
}

function rejectSymlinkAncestors(candidate, root = V3_ROOT) {
  let current = candidate;
  while (isWithin(root, current)) {
    try {
      if (lstatSync(current).isSymbolicLink()) {
        throw new Error('symlink paths are not allowed for V3 runtime targets');
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

export function resolveV3Path(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0 || isAbsolute(relativePath)) {
    throw new Error('V3 target must be a non-empty relative path');
  }
  const candidate = resolve(V3_ROOT, relativePath);
  if (!isWithin(V3_ROOT, candidate)) {
    throw new Error('V3 target escapes madar-v3');
  }
  rejectSymlinkAncestors(candidate);
  return candidate;
}

export function assertLoopbackUrl(value, expectedPort) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('V3 endpoint must be a valid loopback URL');
  }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.port !== String(expectedPort)) {
    throw new Error('V3 endpoint is outside the isolated loopback allowlist');
  }
  if (url.username || url.password) {
    throw new Error('V3 endpoint must not embed credentials');
  }
  return url;
}

export function readLocalConfig(env = process.env) {
  const inherited = FORBIDDEN_ENV_KEYS.filter((key) => typeof env[key] === 'string' && env[key].trim() !== '');
  if (inherited.length > 0) {
    throw new Error('Remove external-service environment variables before starting MADAR V3: ' + inherited.join(', '));
  }

  const mode = env.MADAR_V3_MODE || 'local-test';
  const host = env.MADAR_V3_HOST || '127.0.0.1';
  const apiPort = Number(env.MADAR_V3_API_PORT || API_PORT);
  const webPort = Number(env.MADAR_V3_WEB_PORT || WEB_PORT);
  const dataRootSetting = env.MADAR_V3_DATA_ROOT || './.local-data';

  if (mode !== 'local-test') throw new Error('Only MADAR_V3_MODE=local-test is enabled in this release candidate');
  if (host !== '127.0.0.1') throw new Error('MADAR V3 can bind only to 127.0.0.1');
  if (apiPort !== API_PORT || webPort !== WEB_PORT) {
    throw new Error('MADAR V3 uses fixed isolated ports 4173 and 4174');
  }
  if (dataRootSetting !== './.local-data' && dataRootSetting !== '.local-data') {
    throw new Error('V3 data must stay in madar-v3/.local-data');
  }

  const dataRoot = resolveV3Path('.local-data');
  assertLoopbackUrl('http://127.0.0.1:' + apiPort, API_PORT);
  assertLoopbackUrl('http://127.0.0.1:' + webPort, WEB_PORT);
  return Object.freeze({ mode, host, apiPort, webPort, dataRoot });
}

export function assertBlockedOutsideTarget(target) {
  try {
    resolveV3Path(target);
  } catch {
    return true;
  }
  throw new Error('Boundary check failed: target unexpectedly resolved inside V3: ' + target);
}

export function assertBlockedRemoteUrl(target, port = API_PORT) {
  try {
    assertLoopbackUrl(target, port);
  } catch {
    return true;
  }
  throw new Error('Boundary check failed: non-V3 endpoint unexpectedly passed: ' + target);
}

export function resolveConfinedPath(rootPath, relativePath) {
  if (typeof rootPath !== 'string' || !isAbsolute(rootPath)) {
    throw new Error('confined runtime data root must be an absolute path');
  }
  if (typeof relativePath !== 'string' || relativePath.length === 0 || isAbsolute(relativePath)) {
    throw new Error('confined runtime target must be a non-empty relative path');
  }
  const root = realpathSync(rootPath);
  const candidate = resolve(root, relativePath);
  if (candidate === root || !isWithin(root, candidate)) {
    throw new Error('runtime target escapes its confined data root');
  }
  rejectSymlinkAncestors(candidate, root);
  return candidate;
}