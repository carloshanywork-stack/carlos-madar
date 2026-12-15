import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createEncryptedLocalFileStore } from '../../src/files/encrypted-local-file-store.mjs';
import { indexEncryptedLocalFile } from '../../src/files/file-metadata-service.mjs';
import { resolveV3Path } from '../../src/safety/boundaries.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];
const userId = '20000000-0000-4000-8000-000000000001';

async function createTarget() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  await db.query(`
    INSERT INTO users (id, login, login_key, password_hash, status, created_at, updated_at)
    VALUES ($1, 'synthetic-file-user', 'synthetic-file-user', 'test-hash', 'active', NOW(), NOW())
  `, [userId]);
  return db;
}

test('file metadata index deduplicates encrypted content and keeps unscanned files pending', async () => {
  const db = await createTarget();
  const relativeRoot = `.local-data/file-metadata-test-${randomUUID()}`;
  const rootPath = resolveV3Path(relativeRoot);
  const store = createEncryptedLocalFileStore({ key: randomBytes(32), rootRelative: relativeRoot });
  const principal = { userId, permissionCodes: ['file.upload'] };
  const bytes = Buffer.from('synthetic-file-metadata-content');
  const firstOperation = randomUUID();
  const secondOperation = randomUUID();
  try {
    const first = await indexEncryptedLocalFile(db, principal, store, {
      operationId: firstOperation,
      bytes,
      displayName: 'synthetic-evidence.bin'
    });
    assert.deepEqual(first, {
      fileId: first.fileId,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      byteSize: bytes.length,
      scanState: 'pending',
      version: 1,
      duplicate: false
    });

    const second = await indexEncryptedLocalFile(db, principal, store, {
      operationId: secondOperation,
      bytes,
      displayName: 'same-content-another-name.bin'
    });
    assert.equal(second.fileId, first.fileId);
    assert.equal(second.duplicate, true);
    assert.equal(second.scanState, 'pending');
    const replay = await indexEncryptedLocalFile(db, principal, store, {
      operationId: secondOperation,
      bytes,
      displayName: 'same-content-another-name.bin'
    });
    assert.equal(replay.fileId, first.fileId);
    assert.equal(replay.duplicate, true);

    await assert.rejects(() => indexEncryptedLocalFile(db, principal, store, {
      operationId: secondOperation,
      bytes: Buffer.from('different synthetic content'),
      displayName: 'same-content-another-name.bin'
    }), (error) => error.code === 'FILE_OPERATION_ID_REUSED');

    const counts = await db.query(`
      SELECT
        (SELECT COUNT(*)::int FROM files) AS files,
        (SELECT COUNT(*)::int FROM file_versions) AS versions,
        (SELECT COUNT(*)::int FROM file_locations WHERE status='verified') AS verified_locations,
        (SELECT COUNT(*)::int FROM file_operations WHERE operation_kind='ingest') AS ingests
    `);
    assert.deepEqual(counts.rows[0], { files: 1, versions: 1, verified_locations: 1, ingests: 2 });
    const indexed = await db.query('SELECT mime_type, scan_state, sha256 FROM files WHERE id=$1', [first.fileId]);
    assert.deepEqual(indexed.rows[0], { mime_type: 'application/octet-stream', scan_state: 'pending', sha256: first.sha256 });

    await assert.rejects(() => indexEncryptedLocalFile(db, { userId, permissionCodes: [] }, store, {
      operationId: randomUUID(), bytes, displayName: 'denied.bin'
    }), (error) => error.code === 'FORBIDDEN');
  } finally {
    store.close();
    await db.close();
    await rm(rootPath, { recursive: true, force: true });
  }
});
