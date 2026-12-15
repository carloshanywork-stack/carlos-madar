import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep, isAbsolute } from 'node:path';
import {
  enqueueOfflineInvoiceNumber,
  enqueueOperation,
  installOfflineInvoiceNumberRange
} from '../../src/sync/local-queue.mjs';
import { createEncryptedSqliteQueueRepository } from '../../src/sync/encrypted-sqlite-queue.mjs';
import { resolveV3Path } from '../../src/safety/boundaries.mjs';

const key = Buffer.from('a synthetic 32-byte queue key!!!');
const userId = '71000000-0000-4000-8000-000000000001';
const deviceId = '71000000-0000-4000-8000-000000000002';
const session = Object.freeze({
  userId, deviceId, role: 'admin', appCode: 'windows', permissionCodes: ['finance.manage']
});
const testNow = Date.parse('2026-12-14T10:00:00.000Z');

function makeTempDatabase(t) {
  const relativeDir = '.local-data/local-invoice-queue-test-' + randomUUID();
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

function repositoryOptions(relativeDir) {
  return { databaseRelativePath: relativeDir + '/queue.sqlite', keyProvider: async () => key };
}

function approvedRange(overrides = {}) {
  return {
    status: 'applied', duplicate: false, entityVersion: 1,
    rangeId: randomUUID(), documentKind: 'invoice', year: 2026,
    deviceId, firstNumber: '8000', lastNumber: '8002',
    ...overrides
  };
}

test('offline invoice number reservation and queued command commit atomically and replay idempotently', async (t) => {
  const { relativeDir, trackRepository } = makeTempDatabase(t);
  const repository = trackRepository(await createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir)));
  const range = approvedRange();
  const installed = await installOfflineInvoiceNumberRange(repository, session, range);
  assert.equal(installed.nextNumber, '8000');

  const firstInput = { operationId: randomUUID(), rangeId: range.rangeId, invoiceId: randomUUID(), invoiceDate: '2026-12-14' };
  const first = await enqueueOfflineInvoiceNumber(repository, session, firstInput, { now: testNow });
  assert.equal(first.status, 'queued');
  assert.equal(first.reservation.number, '8000');
  assert.equal(first.operation.command, 'invoice.number.consume');
  assert.equal(first.operation.risk, 'financial_sensitive');
  assert.deepEqual(first.operation.payload, {
    rangeId: range.rangeId, documentKind: 'invoice', year: 2026, number: '8000', invoiceDate: '2026-12-14'
  });
  await assert.rejects(enqueueOfflineInvoiceNumber(repository, session, {
    operationId: randomUUID(), rangeId: range.rangeId, invoiceId: firstInput.invoiceId, invoiceDate: '2026-12-14'
  }, { now: testNow + 500 }), (error) => error.code === 'INVOICE_ALREADY_NUMBERED');
  assert.equal((await repository.transaction((tx) => tx.getOfflineInvoiceRange(range.rangeId))).nextNumber, '8001');

  const replay = await enqueueOfflineInvoiceNumber(repository, session, firstInput, { now: testNow + 5000 });
  assert.equal(replay.status, 'duplicate');
  assert.equal(replay.reservation.number, '8000');
  assert.equal((await repository.transaction((tx) => tx.getOfflineInvoiceRange(range.rangeId))).nextNumber, '8001');

  const second = await enqueueOfflineInvoiceNumber(repository, session, {
    rangeId: range.rangeId, invoiceId: randomUUID(), invoiceDate: '2026-12-14'
  }, { now: testNow + 1000 });
  assert.equal(second.reservation.number, '8001');
  await repository.close();

  const reopened = trackRepository(await createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir)));
  const third = await enqueueOfflineInvoiceNumber(reopened, session, {
    rangeId: range.rangeId, invoiceId: randomUUID(), invoiceDate: '2026-12-14'
  }, { now: testNow + 2000 });
  assert.equal(third.reservation.number, '8002');
  await assert.rejects(enqueueOfflineInvoiceNumber(reopened, session, {
    rangeId: range.rangeId, invoiceId: randomUUID(), invoiceDate: '2026-12-14'
  }, { now: testNow + 3000 }), (error) => error.code === 'INVOICE_NUMBER_RANGE_EXHAUSTED');
  await assert.rejects(enqueueOfflineInvoiceNumber(reopened, session, {
    rangeId: range.rangeId, invoiceId: randomUUID(), invoiceDate: '2027-01-01'
  }, { now: testNow + 3000 }), (error) => error.code === 'INVOICE_NUMBER_RANGE_UNAVAILABLE');
  assert.equal((await reopened.listOperations()).length, 3);
});

test('offline invoice range installation and consumption require the approved Windows admin session', async (t) => {
  const { relativeDir, trackRepository } = makeTempDatabase(t);
  const repository = trackRepository(await createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir)));
  const range = approvedRange();
  await assert.rejects(installOfflineInvoiceNumberRange(repository, { ...session, role: 'rep' }, range),
    (error) => error.code === 'INVOICE_NUMBER_FORBIDDEN');
  await assert.rejects(installOfflineInvoiceNumberRange(repository, {
    ...session, deviceId: '71000000-0000-4000-8000-000000000099'
  }, range), (error) => error.code === 'INVOICE_NUMBER_FORBIDDEN');
  await assert.rejects(installOfflineInvoiceNumberRange(repository, session, range, { connectivity: 'offline' }),
    (error) => error.code === 'INVOICE_NUMBER_RANGE_SOURCE_REQUIRED');
  await installOfflineInvoiceNumberRange(repository, session, range);

  await assert.rejects(enqueueOfflineInvoiceNumber(repository, { ...session, permissionCodes: [] }, {
    rangeId: range.rangeId, invoiceId: randomUUID(), invoiceDate: '2026-12-14'
  }, { now: testNow }), (error) => error.code === 'INVOICE_NUMBER_FORBIDDEN');
  await assert.rejects(enqueueOperation(repository, session, {
    command: 'invoice.number.consume',
    envelope: { operationId: randomUUID(), entityType: 'invoice', entityId: randomUUID(), baseVersion: null,
      schemaVersion: 1, occurredAt: new Date(testNow).toISOString() },
    payload: { rangeId: range.rangeId, documentKind: 'invoice', year: 2026, number: '8000', invoiceDate: '2026-12-14' }
  }, { connectivity: 'offline', now: testNow }), (error) => error.code === 'DRAFT_REQUIRED');
  assert.equal((await repository.transaction((tx) => tx.getOfflineInvoiceRange(range.rangeId))).nextNumber, '8000');
});

test('failed queue insertion rolls back the local invoice counter and reservation', async (t) => {
  const { relativeDir, trackRepository } = makeTempDatabase(t);
  const repository = trackRepository(await createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir)));
  const range = approvedRange();
  await installOfflineInvoiceNumberRange(repository, session, range);
  const failingRepository = {
    listOperations: (...args) => repository.listOperations(...args),
    transaction: (callback) => repository.transaction((tx) => callback({
      ...tx,
      insertOperation: async () => { throw new Error('synthetic queue insert failure'); }
    }))
  };
  const operationId = randomUUID();
  const request = { operationId, rangeId: range.rangeId, invoiceId: randomUUID(), invoiceDate: '2026-12-14' };
  await assert.rejects(enqueueOfflineInvoiceNumber(failingRepository, session, request, { now: testNow }),
    /synthetic queue insert failure/);
  const stillAvailable = await repository.transaction(async (tx) => ({
    range: await tx.getOfflineInvoiceRange(range.rangeId),
    reservation: await tx.getOfflineInvoiceReservation(operationId)
  }));
  assert.equal(stillAvailable.range.nextNumber, '8000');
  assert.equal(stillAvailable.reservation, null);

  const recovered = await enqueueOfflineInvoiceNumber(repository, session, request, { now: testNow });
  assert.equal(recovered.reservation.number, '8000');
  assert.equal((await repository.listOperations()).length, 1);
});

test('offline invoice range ciphertext tampering fails closed before number allocation', async (t) => {
  const { relativeDir, directory, trackRepository } = makeTempDatabase(t);
  const filename = join(directory, 'queue.sqlite');
  const repository = trackRepository(await createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir)));
  const range = approvedRange();
  await installOfflineInvoiceNumberRange(repository, session, range);
  await repository.close();

  const encryptedDatabase = readFileSync(filename);
  assert.equal(encryptedDatabase.includes(Buffer.from('v3_offline_invoice_ranges')), false);
  const tamperedDatabase = Buffer.from(encryptedDatabase);
  tamperedDatabase[tamperedDatabase.length - 1] ^= 0x01;
  writeFileSync(filename, tamperedDatabase);
  tamperedDatabase.fill(0);

  await assert.rejects(
    createEncryptedSqliteQueueRepository(repositoryOptions(relativeDir)),
    /Unsupported state or unable to authenticate data/
  );
});
