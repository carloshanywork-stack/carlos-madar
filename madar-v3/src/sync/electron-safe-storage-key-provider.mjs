import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { resolveConfinedPath, resolveV3Path } from '../safety/boundaries.mjs';

const FILE_MARKER = Buffer.from('MADAR-V3-SAFESTORAGE-KEY-1\n', 'ascii');
const MAX_KEY_FILE_BYTES = 4096;

function getKeyFilePath(relativePath, dataRootPath) {
  if (dataRootPath !== undefined) return resolveConfinedPath(dataRootPath, relativePath);
  const localDataRoot = resolveV3Path('.local-data');
  const filename = resolveV3Path(relativePath);
  const relativeTarget = relative(localDataRoot, filename);
  if (!relativeTarget || relativeTarget === '..' || relativeTarget.startsWith('..' + sep) || isAbsolute(relativeTarget)) {
    throw new Error('protected queue key must stay inside madar-v3/.local-data');
  }
  return filename;
}

function decodeKey(plaintext) {
  if (typeof plaintext !== 'string') throw new Error('protected queue key payload is invalid');
  const key = Buffer.from(plaintext, 'base64');
  if (key.length !== 32 || key.toString('base64') !== plaintext) {
    key.fill(0);
    throw new Error('protected queue key payload is invalid');
  }
  return key;
}

function writeProtectedFile(filename, contents) {
  let descriptor;
  let created = false;
  try {
    descriptor = openSync(filename, 'wx', 0o600);
    created = true;
    writeFileSync(descriptor, contents);
    fsyncSync(descriptor);
  } catch (error) {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch {}
      descriptor = undefined;
    }
    if (created) {
      try { unlinkSync(filename); } catch {}
    }
    throw error;
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function createElectronSafeStorageQueueKeyProvider({
  safeStorage,
  keyRelativePath = undefined,
  dataRootPath = undefined,
  platform = process.platform
} = {}) {
  if (!safeStorage || typeof safeStorage.isEncryptionAvailable !== 'function'
      || typeof safeStorage.encryptString !== 'function' || typeof safeStorage.decryptString !== 'function') {
    throw new TypeError('Electron safeStorage must be injected from the main process');
  }

  const relativePath = keyRelativePath ?? (dataRootPath === undefined ? '.local-data/queue-key.safestorage' : 'queue-key.safestorage');
  const filename = getKeyFilePath(relativePath, dataRootPath);
  return async function getQueueKey() {
    if (platform !== 'win32') throw new Error('Windows protected queue keys are available only on Windows');
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('Windows safeStorage is unavailable; the local queue remains locked');
    }

    if (!existsSync(filename)) {
      mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
      const key = randomBytes(32);
      try {
        const protectedValue = safeStorage.encryptString(key.toString('base64'));
        if (!Buffer.isBuffer(protectedValue) || protectedValue.length === 0 || protectedValue.length > MAX_KEY_FILE_BYTES) {
          throw new Error('Electron safeStorage returned an invalid encrypted key');
        }
        writeProtectedFile(filename, Buffer.concat([FILE_MARKER, protectedValue]));
        return key;
      } catch (error) {
        key.fill(0);
        if (error?.code === 'EEXIST') return getQueueKey();
        throw error;
      }
    }

    const protectedFile = readFileSync(filename);
    if (protectedFile.length <= FILE_MARKER.length || protectedFile.length > MAX_KEY_FILE_BYTES
        || !protectedFile.subarray(0, FILE_MARKER.length).equals(FILE_MARKER)) {
      throw new Error('protected queue key file is invalid; refusing to replace it');
    }
    const plaintext = safeStorage.decryptString(protectedFile.subarray(FILE_MARKER.length));
    return decodeKey(plaintext);
  };
}
