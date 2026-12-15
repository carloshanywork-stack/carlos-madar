import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import { createEncryptedLocalFileStore } from '../../src/files/encrypted-local-file-store.mjs';
import { resolveV3Path, V3_ROOT } from '../../src/safety/boundaries.mjs';

test('local file store encrypts, deduplicates, and verifies content inside the V3 data root', async () => {
  const rootRelative = '.local-data/file-store-test-' + randomUUID();
  const root = resolveV3Path(rootRelative);
  const localDataRoot = resolveV3Path('.local-data');
  const insideLocalData = relative(localDataRoot, root);
  assert.notEqual(insideLocalData, '..');
  assert.equal(insideLocalData.startsWith('..' + sep), false);

  let store;
  try {
    const key = randomBytes(32);
    store = createEncryptedLocalFileStore({ key, rootRelative });
    const original = Buffer.from('Synthetic private file contents: no source records or secrets.');
    const first = await store.put(original);
    assert.equal(first.created, true);
    assert.match(first.sha256, /^[0-9a-f]{64}$/);
    assert.equal(first.byteSize, original.length);
    assert.match(first.relativeKey, /^[0-9a-f]{2}\/[0-9a-f]{64}\.m3f$/);
    const encrypted = await readFile(resolveV3Path(rootRelative + '/' + first.relativeKey));
    assert.equal(encrypted.includes(original), false);

    const duplicate = await store.put(original);
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.relativeKey, first.relativeKey);
    assert.deepEqual(await store.get(first.relativeKey, { sha256: first.sha256, byteSize: first.byteSize }), original);

    encrypted[encrypted.length - 1] ^= 0x01;
    await writeFile(resolveV3Path(rootRelative + '/' + first.relativeKey), encrypted);
    await assert.rejects(
      () => store.get(first.relativeKey, { sha256: first.sha256, byteSize: first.byteSize }),
      (error) => error.code === 'FILE_INTEGRITY_FAILED'
    );
    store.close();
    await assert.rejects(
      () => store.get(first.relativeKey, { sha256: first.sha256, byteSize: first.byteSize }),
      (error) => error.code === 'FILE_STORE_CLOSED'
    );
  } finally {
    store?.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('local file store refuses invalid keys, escaping roots, and malformed content keys', async () => {
  assert.throws(() => createEncryptedLocalFileStore({ key: Buffer.alloc(31) }), /32-byte protected key/);
  assert.throws(() => createEncryptedLocalFileStore({ key: Buffer.alloc(32), rootRelative: '../../madar-v2/.local-data' }), /escapes madar-v3|V3 target/);

  const rootRelative = '.local-data/file-store-key-test-' + randomUUID();
  const store = createEncryptedLocalFileStore({ key: Buffer.alloc(32, 7), rootRelative });
  assert.equal(relative(V3_ROOT, store.root).startsWith('..' + sep), false);
  await assert.rejects(
    () => store.get('../outside', { sha256: 'a'.repeat(64), byteSize: 1 }),
    (error) => error.code === 'FILE_KEY_INVALID'
  );
});
