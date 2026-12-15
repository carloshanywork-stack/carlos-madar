import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { createEncryptedTransferStagingStore } from '../../src/files/encrypted-transfer-staging-store.mjs';
import { createEncryptedLocalFileStore } from '../../src/files/encrypted-local-file-store.mjs';
import { indexEncryptedLocalFile } from '../../src/files/file-metadata-service.mjs';
import {
  appendFileUploadChunk,
  completeFileUploadTransfer,
  createFileDownloadTransfer,
  createFileUploadTransfer,
  getFileDownloadTransfer,
  getFileUploadTransfer,
  readFileDownloadChunk
} from '../../src/files/file-transfer-service.mjs';
import {
  attachFileLink,
  detachFileLink,
  listFileIntegrityIssues,
  listFileLinks,
  previewUnlinkedFileRecords,
  previewDeletedFileLinks,
  restoreFileLink
} from '../../src/files/file-link-service.mjs';
import {
  listPendingFileContentReviews,
  reviewPendingFileContent
} from '../../src/files/file-content-review-service.mjs';
import { createWindowsDefenderAmsiScanner } from '../../src/files/windows-defender-amsi-scanner.mjs';
import { resolveV3Path } from '../../src/safety/boundaries.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const schemaFiles = [
  'POSTGRES-SCHEMA-DRAFT.sql',
  'POSTGRES-FINANCE-DRAFT.sql',
  'POSTGRES-WORKSHOP-INVENTORY-DRAFT.sql',
  'POSTGRES-SYNC-OPERATIONS-DRAFT.sql'
];

async function createTarget() {
  const db = new PGlite();
  for (const file of schemaFiles) await db.exec(await readFile(resolve(root, 'db/design', file), 'utf8'));
  const ids = {
    department: randomUUID(), employee: randomUUID(), adminEmployee: randomUUID(), user: randomUUID(), admin: randomUUID(),
    device: randomUUID(), adminDevice: randomUUID(), client: randomUUID(), area: randomUUID(), site: randomUUID(),
    machine: randomUUID(), cycle: randomUUID(), order: randomUUID(), card: randomUUID(), visit: randomUUID(), invoice: randomUUID()
  };
  await db.query(`INSERT INTO departments (id, code, name, created_at, updated_at) VALUES ($1, 'FILE-TEST', 'اختبار الملفات', NOW(), NOW())`, [ids.department]);
  await db.query(`INSERT INTO employees (id, department_id, employee_code, full_name, status, created_at, updated_at) VALUES ($1,$2,'FILE-REP','مندوب اختباري','active',NOW(),NOW()), ($3,$2,'FILE-ADMIN','أدمن اختباري','active',NOW(),NOW())`, [ids.employee, ids.department, ids.adminEmployee]);
  await db.query(`INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at) VALUES ($1,$2,'file-rep','file-rep','synthetic','active',NOW(),NOW()), ($3,$4,'file-admin','file-admin','synthetic','active',NOW(),NOW())`, [ids.user, ids.employee, ids.admin, ids.adminEmployee]);
  await db.query(`INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, approved_by, approved_at, created_at) VALUES ($1,$2,'rep-android','test','file-rep-device','approved',$2,NOW(),NOW()), ($3,$4,'web','test','file-admin-device','approved',$4,NOW(),NOW())`, [ids.device, ids.user, ids.adminDevice, ids.admin]);
  await db.query(`INSERT INTO clients (id, client_code, name, status, created_at, updated_at) VALUES ($1, 'FILE-CIB', 'CIB', 'active', NOW(), NOW())`, [ids.client]);
  await db.query(`INSERT INTO areas (id, client_id, name, normalized_name, status, created_at, updated_at) VALUES ($1,$2,'منطقة اختبار','منطقة-اختبار','active',NOW(),NOW())`, [ids.area, ids.client]);
  await db.query(`INSERT INTO sites (id, area_id, name, created_at, updated_at) VALUES ($1,$2,'موقع اختبار',NOW(),NOW())`, [ids.site, ids.area]);
  await db.query(`INSERT INTO machines (id, client_id, site_id, code, status, created_at, updated_at) VALUES ($1,$2,$3,'FILE-ATM','active',NOW(),NOW())`, [ids.machine, ids.client, ids.site]);
  await db.query(`INSERT INTO maintenance_cycles (id, client_id, month, status, created_at) VALUES ($1,$2,'2026-12','open',NOW())`, [ids.cycle, ids.client]);
  await db.query(`INSERT INTO maintenance_orders (id, cycle_id, status, created_at) VALUES ($1,$2,'assigned',NOW())`, [ids.order, ids.cycle]);
  await db.query(`INSERT INTO order_assignments (id, order_id, employee_id, assigned_by, assigned_at, status) VALUES ($1,$2,$3,$4,NOW(),'accepted')`, [randomUUID(), ids.order, ids.employee, ids.admin]);
  await db.query(`INSERT INTO maintenance_cards (id, order_id, machine_id, status, created_at, updated_at) VALUES ($1,$2,$3,'pending',NOW(),NOW())`, [ids.card, ids.order, ids.machine]);
  await db.query(`INSERT INTO visits (id, card_id, rep_employee_id, started_at, outcome, source_operation_id, created_at) VALUES ($1,$2,$3,NOW(),'completed',$4,NOW())`, [ids.visit, ids.card, ids.employee, randomUUID()]);
  await db.query(`INSERT INTO invoices (id,document_number,kind,client_id,status,subtotal_piasters,discount_piasters,tax_piasters,total_piasters,created_at,created_by,issued_at,issued_by)
    VALUES ($1,'INV-2026-FILE','sales',$2,'issued',1000,0,0,1000,NOW(),$3,NOW(),$3)`, [ids.invoice, ids.client, ids.admin]);
  return { db, ids };
}

test('resumable encrypted file transfers verify chunks, idempotency, device ownership and final hash', async () => {
  const { db, ids } = await createTarget();
  const suffix = randomUUID();
  const stageRoot = '.local-data/file-transfer-test-' + suffix;
  const fileRoot = '.local-data/file-content-test-' + suffix;
  const stagePath = resolveV3Path(stageRoot);
  const filePath = resolveV3Path(fileRoot);
  const stagingKey = randomBytes(32);
  let staging = createEncryptedTransferStagingStore({ key: stagingKey, rootRelative: stageRoot });
  const files = createEncryptedLocalFileStore({ key: randomBytes(32), rootRelative: fileRoot });
  const principal = { userId: ids.user, deviceId: ids.device, employeeId: ids.employee, role: 'rep', permissionCodes: ['file.upload', 'visit.create'] };
  const otherDevice = { ...principal, deviceId: ids.adminDevice };
  const bytes = Buffer.alloc(270_000, 61);
  const expectedSha256 = createHash('sha256').update(bytes).digest('hex');
  const operationId = randomUUID();
  try {
    const created = await createFileUploadTransfer(db, principal, staging, files, {
      operationId, expectedSha256, expectedBytes: bytes.length, displayName: 'synthetic-visit-photo.bin'
    });
    assert.equal(created.state, 'pending');
    assert.equal(created.completedBytes, 0);
    assert.deepEqual(await createFileUploadTransfer(db, principal, staging, files, {
      operationId, expectedSha256, expectedBytes: bytes.length, displayName: 'synthetic-visit-photo.bin'
    }), created);
    await assert.rejects(() => createFileUploadTransfer(db, principal, staging, files, {
      operationId, expectedSha256, expectedBytes: bytes.length, displayName: 'renamed-visit-photo.bin'
    }), (error) => error.code === 'FILE_TRANSFER_ID_REUSED');

    const first = bytes.subarray(0, 160_000);
    const firstResult = await appendFileUploadChunk(db, principal, staging, files, created.transferId, 0, first);
    assert.equal(firstResult.completedBytes, first.length);
    const stagedBytes = await readFile(resolve(stagePath, created.transferId, '0000000000.m3c'));
    assert.equal(stagedBytes.includes(first), false);
    assert.equal((await appendFileUploadChunk(db, principal, staging, files, created.transferId, 0, first)).duplicate, true);
    await assert.rejects(() => appendFileUploadChunk(db, principal, staging, files, created.transferId, 0, Buffer.from('different')),
      (error) => error.code === 'FILE_CHUNK_REPLAY_CONFLICT');
    await assert.rejects(() => appendFileUploadChunk(db, principal, staging, files, created.transferId, 200_000, bytes.subarray(160_000, 170_000)),
      (error) => error.code === 'FILE_CHUNK_OFFSET_MISMATCH');
    await assert.rejects(() => getFileUploadTransfer(db, otherDevice, created.transferId),
      (error) => error.code === 'FILE_TRANSFER_NOT_FOUND');

    staging.close();
    staging = createEncryptedTransferStagingStore({ key: stagingKey, rootRelative: stageRoot });

    const finished = await appendFileUploadChunk(db, principal, staging, files, created.transferId, first.length, bytes.subarray(first.length));
    assert.equal(finished.state, 'verified');
    assert.equal(finished.complete, true);
    assert.equal(finished.scanState, 'pending');
    assert.equal((await getFileUploadTransfer(db, principal, created.transferId)).completedBytes, bytes.length);
    const stored = await files.get(expectedSha256.slice(0, 2) + '/' + expectedSha256 + '.m3f', { sha256: expectedSha256, byteSize: bytes.length });
    assert.deepEqual(stored, bytes);

    const counts = await db.query(`SELECT (SELECT COUNT(*)::int FROM files) AS files, (SELECT COUNT(*)::int FROM file_versions) AS versions,
      (SELECT COUNT(*)::int FROM file_operations WHERE operation_kind='ingest') AS ingests,
      (SELECT state FROM file_transfers WHERE id=$1) AS state`, [created.transferId]);
    assert.deepEqual(counts.rows[0], { files: 1, versions: 1, ingests: 1, state: 'verified' });
    const admin = { userId: ids.admin, deviceId: ids.adminDevice, role: 'admin', permissionCodes: ['maintenance.manage'] };
    const unlinked = await previewUnlinkedFileRecords(db, admin, 10);
    assert.equal(unlinked.length, 1);
    assert.equal(unlinked[0].fileId, finished.fileId);
    assert.equal(unlinked[0].classification, 'unlinked_index_record');
    assert.equal(unlinked[0].storageInspection, 'not_performed');
    assert.equal(unlinked[0].deletionEligible, false);
    await assert.rejects(() => previewUnlinkedFileRecords(db, principal, 10),
      (error) => error.code === 'FORBIDDEN');
    await assert.rejects(() => completeFileUploadTransfer(db, otherDevice, staging, files, created.transferId),
      (error) => error.code === 'FILE_TRANSFER_NOT_FOUND');
  } finally {
    staging.close();
    files.close();
    await db.close();
    await rm(stagePath, { recursive: true, force: true });
    await rm(filePath, { recursive: true, force: true });
  }
});

test('rep file links follow assigned visits, soft-delete only the link and preview safe restore', async () => {
  const { db, ids } = await createTarget();
  const suffix = randomUUID();
  const stageRoot = '.local-data/file-link-stage-' + suffix;
  const fileRoot = '.local-data/file-link-content-' + suffix;
  const stagePath = resolveV3Path(stageRoot);
  const filePath = resolveV3Path(fileRoot);
  const staging = createEncryptedTransferStagingStore({ key: randomBytes(32), rootRelative: stageRoot });
  const files = createEncryptedLocalFileStore({ key: randomBytes(32), rootRelative: fileRoot });
  const rep = { userId: ids.user, deviceId: ids.device, employeeId: ids.employee, role: 'rep', permissionCodes: ['file.upload', 'visit.create'] };
  const admin = { userId: ids.admin, deviceId: ids.adminDevice, employeeId: ids.adminEmployee, role: 'admin', permissionCodes: ['file.upload', 'maintenance.manage', 'finance.manage'] };
  const bytes = Buffer.from('synthetic-image-bytes');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  try {
    const transfer = await createFileUploadTransfer(db, rep, staging, files, {
      operationId: randomUUID(), expectedSha256: sha256, expectedBytes: bytes.length, displayName: 'visit.bin'
    });
    const uploaded = await appendFileUploadChunk(db, rep, staging, files, transfer.transferId, 0, bytes);
    assert.equal(uploaded.state, 'verified');
    const input = { operationId: randomUUID(), fileId: uploaded.fileId, entityType: 'visit', entityId: ids.visit, role: 'after', displayPosition: 0 };
    const link = await attachFileLink(db, rep, input);
    assert.equal(link.scanState, 'pending');
    assert.equal((await attachFileLink(db, rep, input)).linkId, link.linkId);
    assert.equal((await listFileLinks(db, rep, 'visit', ids.visit)).length, 1);

    const wrongEmployee = { ...rep, employeeId: randomUUID() };
    await assert.rejects(() => listFileLinks(db, wrongEmployee, 'visit', ids.visit),
      (error) => error.code === 'FILE_ENTITY_FORBIDDEN');
    await assert.rejects(() => attachFileLink(db, rep, { ...input, operationId: randomUUID(), entityType: 'maintenance_card', entityId: randomUUID() }),
      (error) => error.code === 'FILE_ENTITY_FORBIDDEN');

    const detached = await detachFileLink(db, rep, link.linkId, randomUUID());
    assert.equal(detached.deleted, true);
    assert.deepEqual(await listFileLinks(db, rep, 'visit', ids.visit), []);
    const previewAdmin = { userId: ids.admin, deviceId: ids.adminDevice, employeeId: ids.adminEmployee, role: 'admin', permissionCodes: ['maintenance.manage'] };
    assert.deepEqual(await previewUnlinkedFileRecords(db, previewAdmin, 10), []);
    const preview = await previewDeletedFileLinks(db, admin, files, 10);
    assert.equal(preview.length, 1);
    assert.equal(preview[0].restorable, true);
    const restored = await restoreFileLink(db, admin, files, link.linkId, randomUUID());
    assert.equal(restored.deleted, false);
    assert.equal((await listFileLinks(db, rep, 'visit', ids.visit)).length, 1);

    await db.query(`UPDATE files SET scan_state='accepted' WHERE id=$1`, [uploaded.fileId]);
    const invoiceLink = await attachFileLink(db, admin, {
      operationId: randomUUID(), fileId: uploaded.fileId, entityType: 'sales_invoice',
      entityId: ids.invoice, role: 'attachment', displayPosition: 0
    });
    assert.equal(invoiceLink.entityType, 'sales_invoice');
    assert.equal((await listFileLinks(db, admin, 'sales_invoice', ids.invoice)).length, 1);
    const invoiceDownload = await createFileDownloadTransfer(db, admin, {
      operationId: randomUUID(), fileId: uploaded.fileId, entityType: 'sales_invoice', entityId: ids.invoice
    });
    const invoicePart = await readFileDownloadChunk(db, admin, files, invoiceDownload.transferId,
      'sales_invoice', ids.invoice, 0, bytes.length);
    assert.deepEqual(invoicePart.bytes, bytes);
    const financeWithoutUpload = { ...admin, permissionCodes: ['finance.manage'] };
    assert.equal((await listFileLinks(db, financeWithoutUpload, 'sales_invoice', ids.invoice)).length, 1);
    const maintenanceOnly = { ...admin, permissionCodes: ['maintenance.manage', 'file.upload'] };
    await assert.rejects(() => listFileLinks(db, maintenanceOnly, 'sales_invoice', ids.invoice),
      (error) => error.code === 'FORBIDDEN');
    await assert.rejects(() => attachFileLink(db, admin, {
      operationId: randomUUID(), fileId: uploaded.fileId, entityType: 'sales_invoice',
      entityId: ids.invoice, role: 'after', displayPosition: 0
    }), (error) => error.code === 'INVALID_FILE_LINK');

    const download = await createFileDownloadTransfer(db, rep, {
      operationId: randomUUID(), fileId: uploaded.fileId, entityType: 'visit', entityId: ids.visit
    });
    assert.equal((await getFileDownloadTransfer(db, rep, download.transferId, 'visit', ids.visit)).state, 'pending');
    const firstPart = await readFileDownloadChunk(db, rep, files, download.transferId, 'visit', ids.visit, 0, 10);
    assert.deepEqual(firstPart.bytes, bytes.subarray(0, 10));
    assert.equal(firstPart.transfer.completedBytes, 10);
    const replayPart = await readFileDownloadChunk(db, rep, files, download.transferId, 'visit', ids.visit, 0, 10);
    assert.deepEqual(replayPart.bytes, firstPart.bytes);
    assert.equal(replayPart.duplicate, true);
    const finalPart = await readFileDownloadChunk(db, rep, files, download.transferId, 'visit', ids.visit, 10, 20);
    assert.deepEqual(finalPart.bytes, bytes.subarray(10));
    assert.equal(finalPart.transfer.state, 'verified');

    await db.query(`UPDATE file_locations SET status='missing' WHERE file_id=$1`, [uploaded.fileId]);
    const issues = await listFileIntegrityIssues(db, admin, files, 10);
    assert.equal(issues.length, 2);
    assert.ok(issues.every((issue) => issue.issue === 'location_unverified'));
  } finally {
    staging.close();
    files.close();
    await db.close();
    await rm(stagePath, { recursive: true, force: true });
    await rm(filePath, { recursive: true, force: true });
  }
});

test('file upload rejects unauthorized users, invalid ranges and mismatched final hashes', async () => {
  const { db, ids } = await createTarget();
  const suffix = randomUUID();
  const stageRoot = '.local-data/file-transfer-invalid-' + suffix;
  const fileRoot = '.local-data/file-transfer-invalid-files-' + suffix;
  const stagePath = resolveV3Path(stageRoot);
  const filePath = resolveV3Path(fileRoot);
  const staging = createEncryptedTransferStagingStore({ key: randomBytes(32), rootRelative: stageRoot });
  const files = createEncryptedLocalFileStore({ key: randomBytes(32), rootRelative: fileRoot });
  const rep = { userId: ids.user, deviceId: ids.device, employeeId: ids.employee, role: 'rep', permissionCodes: ['file.upload'] };
  try {
    const denied = { ...rep, permissionCodes: [] };
    await assert.rejects(() => createFileUploadTransfer(db, denied, staging, files, {
      operationId: randomUUID(), expectedSha256: '0'.repeat(64), expectedBytes: 1, displayName: 'a.bin'
    }), (error) => error.code === 'FORBIDDEN');
    const bytes = Buffer.from('expected');
    const transfer = await createFileUploadTransfer(db, rep, staging, files, {
      operationId: randomUUID(), expectedSha256: '0'.repeat(64), expectedBytes: bytes.length, displayName: 'wrong-hash.bin'
    });
    await assert.rejects(() => appendFileUploadChunk(db, rep, staging, files, transfer.transferId, 0, Buffer.alloc(300_000)),
      (error) => error.code === 'FILE_CHUNK_INVALID');
    await assert.rejects(() => completeFileUploadTransfer(db, rep, staging, files, transfer.transferId),
      (error) => error.code === 'FILE_TRANSFER_INCOMPLETE');
    await assert.rejects(() => appendFileUploadChunk(db, rep, staging, files, transfer.transferId, 0, bytes),
      (error) => error.code === 'FILE_HASH_MISMATCH');
    const state = await db.query('SELECT state FROM file_transfers WHERE id=$1', [transfer.transferId]);
    assert.equal(state.rows[0].state, 'failed');
  } finally {
    staging.close();
    files.close();
    await db.close();
    await rm(stagePath, { recursive: true, force: true });
    await rm(filePath, { recursive: true, force: true });
  }
});

test('uploaded file stays blocked through scanner failure, then audited clean review enables linked download', async () => {
  const { db, ids } = await createTarget();
  const suffix = randomUUID();
  const stageRoot = '.local-data/file-review-stage-' + suffix;
  const fileRoot = '.local-data/file-review-content-' + suffix;
  const stagePath = resolveV3Path(stageRoot);
  const filePath = resolveV3Path(fileRoot);
  const staging = createEncryptedTransferStagingStore({ key: randomBytes(32), rootRelative: stageRoot });
  const files = createEncryptedLocalFileStore({ key: randomBytes(32), rootRelative: fileRoot });
  const rep = { userId: ids.user, deviceId: ids.device, employeeId: ids.employee, role: 'rep', permissionCodes: ['file.upload', 'visit.create'] };
  const admin = { userId: ids.admin, deviceId: ids.adminDevice, employeeId: ids.adminEmployee, role: 'admin', permissionCodes: ['file.upload', 'maintenance.manage'] };
  const bytes = Buffer.from('synthetic harmless attachment for isolated review workflow');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  try {
    const transfer = await createFileUploadTransfer(db, rep, staging, files, {
      operationId: randomUUID(), expectedSha256: sha256, expectedBytes: bytes.length, displayName: 'synthetic-review.txt'
    });
    const uploaded = await appendFileUploadChunk(db, rep, staging, files, transfer.transferId, 0, bytes);
    assert.equal(uploaded.state, 'verified');
    assert.equal(uploaded.scanState, 'pending');
    assert.equal((await listPendingFileContentReviews(db, admin, 10)).length, 1);
    const link = await attachFileLink(db, admin, {
      operationId: randomUUID(), fileId: uploaded.fileId, entityType: 'visit', entityId: ids.visit,
      role: 'after', displayPosition: 0
    });
    await assert.rejects(() => createFileDownloadTransfer(db, rep, {
      operationId: randomUUID(), fileId: uploaded.fileId, entityType: 'visit', entityId: ids.visit
    }), (error) => error.code === 'FILE_SCAN_PENDING');

    const unconfiguredScanner = { async scan() { throw new Error('scanner offline'); } };
    await assert.rejects(() => reviewPendingFileContent(db, admin, files, unconfiguredScanner, uploaded.fileId),
      (error) => error.code === 'FILE_SCANNER_FAILED');
    assert.equal((await db.query('SELECT scan_state FROM files WHERE id=$1', [uploaded.fileId])).rows[0].scan_state, 'pending');
    assert.equal((await db.query(`SELECT COUNT(*)::int AS n FROM audit_log WHERE entity_type='file' AND entity_id=$1`, [uploaded.fileId])).rows[0].n, 0);

    const scanner = process.platform === 'win32'
      ? createWindowsDefenderAmsiScanner()
      : {
          async scan(input) {
            assert.deepEqual(input.bytes, bytes);
            assert.equal(input.sha256, sha256);
            return {
              engine: 'Microsoft Defender AMSI',
              engineVersion: 'synthetic-contract-test',
              signatureVersion: 'synthetic-test-signatures',
              signatureUpdatedAt: '2026-12-15T00:00:00.000Z',
              result: 'clean',
              amsiResult: 1,
              scannedAt: '2026-12-15T00:00:01.000Z'
            };
          }
        };
    const reviewed = await reviewPendingFileContent(db, admin, files, scanner, uploaded.fileId);
    assert.equal(reviewed.scanState, 'accepted');
    assert.equal(reviewed.downloadable, true);
    assert.equal((await listPendingFileContentReviews(db, admin, 10)).length, 0);
    const audited = await db.query(`
      SELECT action,before_data,after_data FROM audit_log
      WHERE entity_type='file' AND entity_id=$1
    `, [uploaded.fileId]);
    assert.equal(audited.rows.length, 1);
    assert.equal(audited.rows[0].action, 'file.content_scan.accepted');
    assert.equal(audited.rows[0].before_data.scanState, 'pending');
    assert.equal(audited.rows[0].after_data.scanState, 'accepted');

    const download = await createFileDownloadTransfer(db, rep, {
      operationId: randomUUID(), fileId: uploaded.fileId, entityType: 'visit', entityId: ids.visit
    });
    const downloaded = await readFileDownloadChunk(db, rep, files, download.transferId, 'visit', ids.visit, 0, bytes.length);
    assert.equal(link.scanState, 'pending', 'the link projection returned before scan acceptance should remain an immutable snapshot');
    assert.equal((await listFileLinks(db, admin, 'visit', ids.visit))[0].scanState, 'accepted');
    assert.deepEqual(downloaded.bytes, bytes);
    await assert.rejects(() => reviewPendingFileContent(db, admin, files, scanner, uploaded.fileId),
      (error) => error.code === 'FILE_SCAN_NOT_PENDING');

    const rejectedBytes = Buffer.from('synthetic flagged content fixture; not malware');
    const rejectedFile = await indexEncryptedLocalFile(db, admin, files, {
      operationId: randomUUID(), bytes: rejectedBytes, displayName: 'synthetic-rejected-fixture.txt'
    });
    const detectedScanner = {
      async scan() {
        return {
          engine: 'Microsoft Defender AMSI',
          engineVersion: 'synthetic-contract-test',
          signatureVersion: 'synthetic-test-signatures',
          signatureUpdatedAt: '2026-12-15T00:00:00.000Z',
          result: 'detected',
          amsiResult: 32768,
          scannedAt: '2026-12-15T00:00:02.000Z'
        };
      }
    };
    const rejected = await reviewPendingFileContent(db, admin, files, detectedScanner, rejectedFile.fileId);
    assert.equal(rejected.scanState, 'rejected');
    assert.equal(rejected.downloadable, false);
    assert.equal((await db.query('SELECT status FROM file_locations WHERE file_id=$1', [rejectedFile.fileId])).rows[0].status, 'quarantined');
    await assert.rejects(() => attachFileLink(db, admin, {
      operationId: randomUUID(), fileId: rejectedFile.fileId, entityType: 'visit', entityId: ids.visit,
      role: 'after', displayPosition: 1
    }), (error) => error.code === 'FILE_NOT_READY');
  } finally {
    staging.close();
    files.close();
    await db.close();
    await rm(stagePath, { recursive: true, force: true });
    await rm(filePath, { recursive: true, force: true });
  }
});
