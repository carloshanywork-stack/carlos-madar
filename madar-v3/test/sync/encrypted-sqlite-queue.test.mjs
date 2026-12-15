import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep, isAbsolute } from 'node:path';
import initSqlJs from 'sql.js';
import { enqueueOperation } from '../../src/sync/local-queue.mjs';
import { createEncryptedSqliteQueueRepository } from '../../src/sync/encrypted-sqlite-queue.mjs';
import { resolveV3Path } from '../../src/safety/boundaries.mjs';

const key = Buffer.from('a synthetic 32-byte queue key!!!');
const SNAPSHOT_MARKER = Buffer.from('MADAR-V3-ENCRYPTED-SQLITE-1\n', 'ascii');
const SQL = await initSqlJs();
const session = Object.freeze({
  userId: '70000000-0000-4000-8000-000000000001',
  deviceId: '70000000-0000-4000-8000-000000000002'
});

function makeOperation(operationId, overrides = {}) {
  return {
    command: 'maintenance.visit.note',
    envelope: {
      operationId,
      entityType: 'visit',
      entityId: '70000000-0000-4000-8000-000000000003',
      baseVersion: 1,
      schemaVersion: 1,
      occurredAt: '2026-12-13T10:00:00.000Z'
    },
    payload: { note: 'synthetic-private-visit-note' },
    ...overrides
  };
}

function makeTempDatabase(t) {
  const relativeDir = '.local-data/sqlite-queue-test-' + randomUUID();
  const directory = resolveV3Path(relativeDir);
  const dataRoot = resolveV3Path('.local-data');
  const rel = relative(dataRoot, directory);
  assert.ok(rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel), 'test database stays inside V3 local data');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const repositories = [];
  t.after(async () => {
    for (const repository of repositories) await repository.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    relativeDir,
    directory,
    trackRepository(repository) {
      repositories.push(repository);
      return repository;
    }
  };
}

function repositoryOptions(relativeDir, applyLocalMutation = null) {
  return {
    databaseRelativePath: relativeDir + '/queue.sqlite',
    keyProvider: async () => key,
    applyLocalMutation
  };
}

function encryptedSnapshotBytes(snapshot, encryptionKey = key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, nonce);
  cipher.setAAD(SNAPSHOT_MARKER);
  const ciphertext = Buffer.concat([cipher.update(snapshot), cipher.final()]);
  return Buffer.concat([SNAPSHOT_MARKER, nonce, cipher.getAuthTag(), ciphertext]);
}

function openEncryptedSnapshot(filename) {
  const sealed = readFileSync(filename);
  assert.equal(sealed.subarray(0, SNAPSHOT_MARKER.length).equals(SNAPSHOT_MARKER), true);
  const offset = SNAPSHOT_MARKER.length;
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(offset, offset + 12));
  decipher.setAAD(SNAPSHOT_MARKER);
  decipher.setAuthTag(sealed.subarray(offset + 12, offset + 28));
  const plaintext = Buffer.concat([decipher.update(sealed.subarray(offset + 28)), decipher.final()]);
  const database = new SQL.Database(plaintext);
  const close = database.close.bind(database);
  database.close = () => {
    try {
      close();
    } finally {
      plaintext.fill(0);
    }
  };
  return database;
}

function queryOne(database, sql, parameters = []) {
  const statement = database.prepare(sql);
  try {
    if (parameters.length > 0) statement.bind(parameters);
    return statement.step() ? statement.getAsObject() : undefined;
  } finally {
    statement.free();
  }
}

test('encrypted SQLite queue commits atomically and recovers its record after reopen', async (t) => {
  const { relativeDir, directory, trackRepository } = makeTempDatabase(t);
  const filename = join(directory, 'queue.sqlite');
  const applyLocalMutation = (database, mutation, operationId) => {
    database.exec('CREATE TABLE IF NOT EXISTS synthetic_domain_changes (operation_id TEXT PRIMARY KEY, delta INTEGER NOT NULL)');
    database.prepare('INSERT INTO synthetic_domain_changes (operation_id, delta) VALUES (?, ?)').run(operationId, mutation.delta);
  };
  const repository = trackRepository(await createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir, applyLocalMutation)));
  const operationId = '70000000-0000-4000-8000-000000000010';
  const queued = await enqueueOperation(repository, session, makeOperation(operationId), {
    connectivity: 'offline',
    now: 1000,
    mutation: { delta: 1 }
  });
  assert.equal(queued.status, 'queued');
  await repository.close();

  const encryptedFile = readFileSync(filename);
  assert.equal(encryptedFile.includes(Buffer.from('synthetic-private-visit-note')), false);
  const rawDatabase = openEncryptedSnapshot(filename);
  try {
    const stored = queryOne(rawDatabase, 'SELECT sealed_record FROM v3_sync_queue_operations WHERE operation_id = ?', [operationId]);
    assert.ok(stored);
    assert.equal(Buffer.from(stored.sealed_record).includes(Buffer.from('synthetic-private-visit-note')), false);
    assert.equal(queryOne(rawDatabase, 'SELECT delta FROM synthetic_domain_changes WHERE operation_id = ?', [operationId]).delta, 1);
  } finally {
    rawDatabase.close();
  }

  const reopened = trackRepository(await createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir, applyLocalMutation)));
  const recovered = await reopened.listOperations();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].operationId, operationId);
  assert.equal(recovered[0].payload.note, 'synthetic-private-visit-note');
  await reopened.close();
});

test('encrypted SQLite queue rolls back domain and queue writes together', async (t) => {
  const { relativeDir, trackRepository } = makeTempDatabase(t);
  const repository = trackRepository(await createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir, () => {
    throw new Error('synthetic domain transaction failure');
  })));
  const operationId = '70000000-0000-4000-8000-000000000020';
  await assert.rejects(enqueueOperation(repository, session, makeOperation(operationId), {
    now: 1000,
    mutation: { delta: 1 }
  }), /synthetic domain transaction failure/);
  assert.deepEqual(await repository.listOperations(), []);
  await repository.close();
});

test('encrypted SQLite queue does not report success after a synthetic storage exhaustion failure', async (t) => {
  const { relativeDir, trackRepository } = makeTempDatabase(t);
  const repository = trackRepository(await createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir, (database) => {
    database.exec(`
      CREATE TRIGGER simulate_queue_storage_full
      BEFORE INSERT ON v3_sync_queue_mutations
      BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_STORAGE_FULL'); END;
    `);
  })));
  const operationId = '70000000-0000-4000-8000-000000000021';
  await assert.rejects(enqueueOperation(repository, session, makeOperation(operationId), {
    now: 1000,
    mutation: { delta: 1 }
  }), /SYNTHETIC_STORAGE_FULL/);
  assert.deepEqual(await repository.listOperations(), []);
  await repository.close();
});

test('encrypted SQLite queue authenticates the complete snapshot and refuses ciphertext tampering', async (t) => {
  const { relativeDir, directory, trackRepository } = makeTempDatabase(t);
  const filename = join(directory, 'queue.sqlite');
  const repository = trackRepository(await createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir)));
  const operationId = '70000000-0000-4000-8000-000000000030';
  await enqueueOperation(repository, session, makeOperation(operationId), { now: 1000 });
  await repository.close();

  const tampered = readFileSync(filename);
  tampered[tampered.length - 1] ^= 0x01;
  writeFileSync(filename, tampered);

  await assert.rejects(createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir)), /Unsupported state or unable to authenticate data/);
});

test('encrypted SQLite queue fails closed and preserves a legacy plaintext database', async (t) => {
  const { relativeDir, directory } = makeTempDatabase(t);
  const filename = join(directory, 'queue.sqlite');
  const legacy = new SQL.Database();
  legacy.run('CREATE TABLE synthetic_legacy_marker (value TEXT NOT NULL); INSERT INTO synthetic_legacy_marker VALUES (\'preserve-me\')');
  const legacyImage = legacy.export();
  writeFileSync(filename, legacyImage);
  legacyImage.fill(0);
  legacy.close();
  const before = readFileSync(filename);

  await assert.rejects(createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir)), /legacy plaintext SQLite queue detected/);
  assert.deepEqual(readFileSync(filename), before);
});

test('encrypted SQLite queue does not acknowledge a mutation when encrypted snapshot persistence fails', async (t) => {
  const { relativeDir, directory, trackRepository } = makeTempDatabase(t);
  const filename = join(directory, 'queue.sqlite');
  let writes = 0;
  const repository = trackRepository(await createEncryptedSqliteQueueRepository({
    ...repositoryOptions(relativeDir),
    snapshotPersister: (target, encryptionKey, snapshot) => {
      writes += 1;
      if (writes > 1) throw new Error('SYNTHETIC_STORAGE_FULL');
      const sealed = encryptedSnapshotBytes(snapshot, encryptionKey);
      writeFileSync(target, sealed, { flag: 'wx', mode: 0o600 });
      return Buffer.from(sealed);
    }
  }));
  const operationId = randomUUID();
  await assert.rejects(enqueueOperation(repository, session, makeOperation(operationId), {
    connectivity: 'offline', now: 4000
  }), /SYNTHETIC_STORAGE_FULL/);
  assert.deepEqual(await repository.listOperations(), []);
  const rawDatabase = openEncryptedSnapshot(filename);
  try {
    assert.equal(queryOne(rawDatabase, 'SELECT COUNT(*) AS count FROM v3_sync_queue_operations').count, 0);
  } finally {
    rawDatabase.close();
  }
  await repository.close();
});

test('encrypted SQLite repository rejects missing or wrong-sized protection keys', async (t) => {
  const { relativeDir } = makeTempDatabase(t);
  await assert.rejects(createEncryptedSqliteQueueRepository({
    databaseRelativePath: relativeDir + '/missing-key.sqlite'
  }), /OS-protected queue key provider is required/);
  await assert.rejects(createEncryptedSqliteQueueRepository({
    databaseRelativePath: relativeDir + '/short-key.sqlite',
    keyProvider: async () => Buffer.from('short')
  }), /exactly 32 bytes/);
  await assert.rejects(createEncryptedSqliteQueueRepository({
    databaseRelativePath: '../outside-v3.sqlite',
    keyProvider: async () => key
  }), /escapes madar-v3/);
  await assert.rejects(createEncryptedSqliteQueueRepository({
    databaseRelativePath: 'src/sync/should-not-be-created.sqlite',
    keyProvider: async () => key
  }), /must stay inside/);
});

test('encrypted SQLite queue uses a separately confined runtime profile root', async (t) => {
  const relativeDir = '.local-data/windows-profile-test-' + randomUUID();
  const dataRootPath = resolveV3Path(relativeDir);
  mkdirSync(dataRootPath, { recursive: true, mode: 0o700 });
  t.after(() => rmSync(dataRootPath, { recursive: true, force: true }));

  const repository = await createEncryptedSqliteQueueRepository({
    dataRootPath,
    keyProvider: async () => key
  });
  const operationId = randomUUID();
  const queued = await enqueueOperation(repository, session, makeOperation(operationId), { connectivity: 'offline', now: 3000 });
  assert.equal(queued.status, 'queued');
  const summary = await repository.getStatusSummary();
  assert.equal(summary.statuses.queued, 1);
  assert.equal(summary.drafts, 0);
  await repository.close();

  const filename = join(dataRootPath, 'sync-queue.sqlite');
  const encryptedFile = readFileSync(filename);
  assert.equal(encryptedFile.includes(Buffer.from('synthetic-private-visit-note')), false);
  const rawDatabase = openEncryptedSnapshot(filename);
  try {
    const row = queryOne(rawDatabase, 'SELECT sealed_record FROM v3_sync_queue_operations WHERE operation_id=?', [operationId]);
    assert.ok(row);
    assert.equal(Buffer.from(row.sealed_record).includes(Buffer.from('synthetic-private-visit-note')), false);
  } finally {
    rawDatabase.close();
  }

  await assert.rejects(createEncryptedSqliteQueueRepository({
    dataRootPath,
    databaseRelativePath: '../escaped.sqlite',
    keyProvider: async () => key
  }), /escapes its confined data root/);
});
