import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { resolveV3Path } from '../../src/safety/boundaries.mjs';
import { createWindowsDpapiFileKeyProvider } from '../../src/files/windows-dpapi-file-key-provider.mjs';

function fakeProtector(secret) {
  const wrappingKey = createHash('sha256').update(secret).digest();
  return async (mode, input) => {
    if (mode === 'protect') {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', wrappingKey, nonce);
      const content = Buffer.concat([cipher.update(input), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), content]);
    }
    const nonce = input.subarray(0, 12);
    const tag = input.subarray(12, 28);
    const decipher = createDecipheriv('aes-256-gcm', wrappingKey, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(input.subarray(28)), decipher.final()]);
  };
}

test('file key provider stores only protected bytes and refuses a different Windows user context', async () => {
  const keyRelativePath = '.local-data/dpapi-file-key-test-' + randomBytes(12).toString('hex') + '.dpapi';
  const filename = resolveV3Path(keyRelativePath);
  const firstProtector = fakeProtector('synthetic-windows-user-a');
  try {
    const first = await createWindowsDpapiFileKeyProvider({ keyRelativePath, platform: 'win32', protector: firstProtector })();
    const persisted = await import('node:fs/promises').then(({ readFile }) => readFile(filename));
    assert.equal(persisted.includes(first.toString('base64')), false);
    const reopened = await createWindowsDpapiFileKeyProvider({ keyRelativePath, platform: 'win32', protector: firstProtector })();
    assert.deepEqual(reopened, first);
    const wrongUser = createWindowsDpapiFileKeyProvider({ keyRelativePath, platform: 'win32', protector: fakeProtector('synthetic-windows-user-b') });
    await assert.rejects(() => wrongUser(), /DPAPI|Unsupported state|authenticate/i);
    first.fill(0);
    reopened.fill(0);
  } finally {
    await rm(filename, { force: true });
  }
});

test('Windows DPAPI file keys fail closed outside Windows and reject an escaped key path', async () => {
  const provider = createWindowsDpapiFileKeyProvider({ platform: 'linux', protector: async () => Buffer.alloc(64) });
  await assert.rejects(() => provider(), /available only on Windows/);
  assert.throws(() => createWindowsDpapiFileKeyProvider({ keyRelativePath: '../outside.dpapi', platform: 'win32' }), /escapes|V3 target/);
});

if (process.platform === 'win32') {
  test('native Windows DPAPI can create and reopen an isolated V3 file key', async () => {
    const keyRelativePath = '.local-data/native-dpapi-test-' + randomBytes(12).toString('hex') + '.dpapi';
    const filename = resolveV3Path(keyRelativePath);
    try {
      const first = await createWindowsDpapiFileKeyProvider({ keyRelativePath })();
      const second = await createWindowsDpapiFileKeyProvider({ keyRelativePath })();
      assert.equal(first.length, 32);
      assert.deepEqual(second, first);
      first.fill(0);
      second.fill(0);
    } finally {
      await rm(filename, { force: true });
    }
  });
}
