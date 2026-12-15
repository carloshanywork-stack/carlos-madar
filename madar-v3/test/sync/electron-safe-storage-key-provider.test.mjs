import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElectronSafeStorageQueueKeyProvider } from '../../src/sync/electron-safe-storage-key-provider.mjs';
import { resolveV3Path } from '../../src/safety/boundaries.mjs';

const wrappingKey = Buffer.from('0123456789abcdef0123456789abcdef');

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
      const blob = Buffer.from(encrypted);
      const decipher = createDecipheriv('aes-256-gcm', wrappingKey, blob.subarray(0, 12));
      decipher.setAuthTag(blob.subarray(12, 28));
      const result = Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]).toString('utf8');
      return result;
    }
  };
}

test('Electron safeStorage provider creates and reopens a protected key file', async (t) => {
  const relativeDir = '.local-data/safe-storage-test-' + randomBytes(16).toString('hex');
  const directory = resolveV3Path(relativeDir);
  const { mkdirSync, rmSync } = await import('node:fs');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const keyRelativePath = relativeDir + '/queue-key.safestorage';
  const keyFile = join(directory, 'queue-key.safestorage');
  const safeStorage = makeSafeStorage();
  const first = await createElectronSafeStorageQueueKeyProvider({ safeStorage, keyRelativePath, platform: 'win32' })();
  const protectedBytes = readFileSync(keyFile);
  assert.equal(protectedBytes.includes(Buffer.from(first.toString('base64'))), false);

  const second = await createElectronSafeStorageQueueKeyProvider({ safeStorage, keyRelativePath, platform: 'win32' })();
  assert.equal(first.length, 32);
  assert.deepEqual(second, first);
  first.fill(0);
  second.fill(0);
});

test('Electron safeStorage provider fails closed when protection is unavailable or the key file is corrupt', async (t) => {
  const relativeDir = '.local-data/safe-storage-fail-test-' + randomBytes(16).toString('hex');
  const directory = resolveV3Path(relativeDir);
  const { mkdirSync, rmSync, writeFileSync } = await import('node:fs');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const keyRelativePath = relativeDir + '/queue-key.safestorage';
  const unavailable = { ...makeSafeStorage(), isEncryptionAvailable: () => false };
  const provider = createElectronSafeStorageQueueKeyProvider({ safeStorage: unavailable, keyRelativePath, platform: 'win32' });
  await assert.rejects(provider(), /safeStorage is unavailable/);

  const keyFile = join(directory, 'queue-key.safestorage');
  const corrupt = Buffer.from('not an Electron safeStorage record');
  writeFileSync(keyFile, corrupt);
  await assert.rejects(createElectronSafeStorageQueueKeyProvider({
    safeStorage: makeSafeStorage(), keyRelativePath, platform: 'win32'
  })(), /protected queue key file is invalid/);
  assert.deepEqual(readFileSync(keyFile), corrupt);
});

test('Electron safeStorage provider rejects non-Windows and out-of-scope paths', async (t) => {
  const relativeDir = '.local-data/safe-storage-boundary-test-' + randomBytes(16).toString('hex');
  const directory = resolveV3Path(relativeDir);
  const { mkdirSync, rmSync } = await import('node:fs');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  await assert.rejects(createElectronSafeStorageQueueKeyProvider({
    safeStorage: makeSafeStorage(),
    keyRelativePath: relativeDir + '/key.safestorage',
    platform: 'linux'
  })(), /only on Windows/);
  assert.throws(() => createElectronSafeStorageQueueKeyProvider({
    safeStorage: makeSafeStorage(),
    keyRelativePath: 'src/sync/key.safestorage',
    platform: 'win32'
  }), /must stay inside madar-v3/);
});

test('Electron safeStorage queue keys support a separate confined profile root', async (t) => {
  const relativeDir = '.local-data/windows-key-profile-test-' + randomBytes(16).toString('hex');
  const dataRootPath = resolveV3Path(relativeDir);
  const { mkdirSync, rmSync, existsSync } = await import('node:fs');
  mkdirSync(dataRootPath, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(dataRootPath, { recursive: true, force: true }));

  const provider = createElectronSafeStorageQueueKeyProvider({
    safeStorage: makeSafeStorage(), dataRootPath, platform: 'win32'
  });
  const key = await provider();
  assert.equal(key.length, 32);
  assert.equal(existsSync(join(dataRootPath, 'queue-key.safestorage')), true);
  key.fill(0);
  assert.throws(() => createElectronSafeStorageQueueKeyProvider({
    safeStorage: makeSafeStorage(), dataRootPath, keyRelativePath: '../outside/key.bin', platform: 'win32'
  }), /escapes its confined data root/);
});
