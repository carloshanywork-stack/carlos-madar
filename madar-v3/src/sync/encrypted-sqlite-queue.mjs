import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import initSqlJs from 'sql.js';
import { DomainError } from '../core/api-errors.mjs';
import { resolveConfinedPath, resolveV3Path } from '../safety/boundaries.mjs';

const QUEUE_STATES = ['queued', 'sending', 'received', 'applied', 'pending_admin', 'conflict', 'rejected'];
const QUEUE_STATE_SQL = QUEUE_STATES.map((state) => `'${state}'`).join(', ');
const BLOB_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const SQLITE_SIGNATURE = Buffer.from('SQLite format 3\0', 'ascii');
const SNAPSHOT_MARKER = Buffer.from('MADAR-V3-ENCRYPTED-SQLITE-1\n', 'ascii');
const INVOICE_RANGE_STATUSES = ['active', 'revoked'];
const INVOICE_RESERVATION_STATES = ['reserved', 'cancelled'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
let sqliteRuntimePromise;

function getSqliteRuntime() {
  sqliteRuntimePromise ??= initSqlJs();
  return sqliteRuntimePromise;
}

class SqliteStatementAdapter {
  constructor(database, sql) {
    this.database = database;
    this.sql = sql;
  }

  get(...parameters) {
    const statement = this.database.raw.prepare(this.sql);
    try {
      if (parameters.length > 0) statement.bind(parameters);
      return statement.step() ? statement.getAsObject() : undefined;
    } finally {
      statement.free();
    }
  }

  all(...parameters) {
    const statement = this.database.raw.prepare(this.sql);
    try {
      if (parameters.length > 0) statement.bind(parameters);
      const rows = [];
      while (statement.step()) rows.push(statement.getAsObject());
      return rows;
    } finally {
      statement.free();
    }
  }

  run(...parameters) {
    this.database.raw.run(this.sql, parameters);
    return { changes: this.database.raw.getRowsModified() };
  }
}

class SqliteMemoryDatabase {
  constructor(runtime, image = undefined) {
    this.sourceImage = image;
    this.raw = image === undefined ? new runtime.Database() : new runtime.Database(image);
    this.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = MEMORY;
      PRAGMA synchronous = OFF;
      PRAGMA temp_store = MEMORY;
      PRAGMA secure_delete = ON;
      PRAGMA busy_timeout = 5000;
    `);
  }

  exec(sql) {
    this.raw.run(sql);
  }

  prepare(sql) {
    return new SqliteStatementAdapter(this, sql);
  }

  serialize() {
    return this.raw.export();
  }

  close() {
    try {
      this.raw.close();
    } finally {
      this.sourceImage?.fill(0);
      this.sourceImage = undefined;
    }
  }
}

function stableJson(value, path = '$', seen = new WeakSet()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('queue records must not be cyclic');
    seen.add(value);
    const items = [];
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) throw new TypeError('queue records must not contain sparse arrays');
      items.push(stableJson(value[index], path + '[' + index + ']', seen));
    }
    seen.delete(value);
    return '[' + items.join(',') + ']';
  }
  if (typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    if (seen.has(value) || Object.getOwnPropertySymbols(value).length > 0) throw new TypeError('queue records must not be cyclic or symbolic');
    seen.add(value);
    const result = '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key], path + '.' + key, seen)).join(',') + '}';
    seen.delete(value);
    return result;
  }
  throw new TypeError('queue records must contain only JSON values at ' + path);
}

function operationMetadata(operation) {
  return {
    status: operation.status,
    createdAt: operation.createdAt,
    nextAttemptAt: operation.nextAttemptAt,
    sendingAt: operation.sendingAt,
    leaseUntil: operation.leaseUntil,
    attempts: operation.attempts
  };
}

function draftMetadata(draft) {
  return { state: draft.state, createdAt: draft.createdAt };
}

function metadataFromRow(row) {
  return {
    status: row.status,
    createdAt: row.created_at,
    nextAttemptAt: row.next_attempt_at,
    sendingAt: row.sending_at,
    leaseUntil: row.lease_until,
    attempts: row.attempts
  };
}

function seal(key, table, id, metadata, value) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(stableJson({ table, id, metadata }), 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(stableJson(value), 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([BLOB_VERSION]), nonce, cipher.getAuthTag(), ciphertext]);
}

function unseal(key, table, id, metadata, blob) {
  const sealed = Buffer.from(blob);
  if (sealed.length < 1 + NONCE_BYTES + TAG_BYTES || sealed[0] !== BLOB_VERSION) {
    throw new Error('encrypted local queue record is invalid');
  }
  const nonce = sealed.subarray(1, 1 + NONCE_BYTES);
  const tag = sealed.subarray(1 + NONCE_BYTES, 1 + NONCE_BYTES + TAG_BYTES);
  const ciphertext = sealed.subarray(1 + NONCE_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(Buffer.from(stableJson({ table, id, metadata }), 'utf8'));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  const value = JSON.parse(plaintext);
  if (stableJson(value) !== plaintext) throw new Error('encrypted local queue record is not canonical');
  return value;
}

function encryptDatabaseSnapshot(key, snapshot) {
  if (!(snapshot instanceof Uint8Array)) throw new Error('SQLite queue snapshot is invalid');
  const snapshotBytes = Buffer.from(snapshot);
  if (!snapshotBytes.subarray(0, SQLITE_SIGNATURE.length).equals(SQLITE_SIGNATURE)) {
    snapshotBytes.fill(0);
    throw new Error('SQLite queue snapshot is invalid');
  }
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(SNAPSHOT_MARKER);
  try {
    const ciphertext = Buffer.concat([cipher.update(snapshotBytes), cipher.final()]);
    return Buffer.concat([SNAPSHOT_MARKER, nonce, cipher.getAuthTag(), ciphertext]);
  } finally {
    snapshotBytes.fill(0);
  }
}

function decryptDatabaseSnapshot(key, encryptedSnapshot) {
  if (!Buffer.isBuffer(encryptedSnapshot) || encryptedSnapshot.length <= SNAPSHOT_MARKER.length + NONCE_BYTES + TAG_BYTES
      || !encryptedSnapshot.subarray(0, SNAPSHOT_MARKER.length).equals(SNAPSHOT_MARKER)) {
    if (Buffer.isBuffer(encryptedSnapshot) && encryptedSnapshot.subarray(0, SQLITE_SIGNATURE.length).equals(SQLITE_SIGNATURE)) {
      throw new Error('legacy plaintext SQLite queue detected; refusing to open or overwrite it');
    }
    throw new Error('encrypted SQLite queue snapshot is invalid');
  }
  const offset = SNAPSHOT_MARKER.length;
  const nonce = encryptedSnapshot.subarray(offset, offset + NONCE_BYTES);
  const tag = encryptedSnapshot.subarray(offset + NONCE_BYTES, offset + NONCE_BYTES + TAG_BYTES);
  const ciphertext = encryptedSnapshot.subarray(offset + NONCE_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(SNAPSHOT_MARKER);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (!plaintext.subarray(0, SQLITE_SIGNATURE.length).equals(SQLITE_SIGNATURE)) {
    plaintext.fill(0);
    throw new Error('decrypted SQLite queue snapshot is invalid');
  }
  return plaintext;
}

function persistEncryptedDatabaseSnapshot(filename, key, snapshot) {
  const temporary = filename + '.' + randomUUID() + '.tmp';
  const encrypted = encryptDatabaseSnapshot(key, snapshot);
  let descriptor;
  let created = false;
  try {
    descriptor = openSync(temporary, 'wx', 0o600);
    created = true;
    writeFileSync(descriptor, encrypted);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporary, filename);
    created = false;
    return Buffer.from(encrypted);
  } catch (error) {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch {}
    }
    if (created) {
      try { unlinkSync(temporary); } catch {}
    }
    throw error;
  } finally {
    encrypted.fill(0);
  }
}

function saveDatabaseSnapshot(database, filename, key, snapshotPersister) {
  const snapshot = database.serialize();
  try {
    return snapshotPersister(filename, key, snapshot);
  } finally {
    snapshot.fill(0);
  }
}

function openMemoryDatabase(runtime, key, encryptedSnapshot) {
  const plaintext = decryptDatabaseSnapshot(key, encryptedSnapshot);
  return new SqliteMemoryDatabase(runtime, plaintext);
}

function assertSupportedSchema(database) {
  const version = Number(database.prepare('PRAGMA user_version').get().user_version);
  if (version !== 1) throw new Error('encrypted SQLite queue schema version is not supported');
  database.prepare('SELECT operation_id, status, sealed_record FROM v3_sync_queue_operations LIMIT 0').all();
}

function createSchema(database) {
  database.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA journal_mode = MEMORY;
    PRAGMA synchronous = OFF;
    PRAGMA temp_store = MEMORY;
    PRAGMA secure_delete = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA user_version = 1;
    CREATE TABLE IF NOT EXISTS v3_sync_queue_operations (
      operation_id TEXT PRIMARY KEY,
      status TEXT NOT NULL CHECK (status IN (${QUEUE_STATE_SQL})),
      created_at INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      sending_at INTEGER,
      lease_until INTEGER,
      attempts INTEGER NOT NULL CHECK (attempts >= 0),
      sealed_record BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS v3_sync_queue_ready
      ON v3_sync_queue_operations(status, next_attempt_at, created_at);
    CREATE TABLE IF NOT EXISTS v3_sync_queue_drafts (
      draft_id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK (state = 'draft_only'),
      created_at INTEGER NOT NULL,
      sealed_record BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS v3_sync_queue_mutations (
      operation_id TEXT PRIMARY KEY REFERENCES v3_sync_queue_operations(operation_id),
      sealed_record BLOB NOT NULL
    );
    CREATE TABLE IF NOT EXISTS v3_offline_invoice_ranges (
      range_id TEXT PRIMARY KEY,
      document_kind TEXT NOT NULL,
      year INTEGER NOT NULL,
      device_id TEXT NOT NULL,
      first_number TEXT NOT NULL,
      last_number TEXT NOT NULL,
      next_number TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('${INVOICE_RANGE_STATUSES.join("','")}')),
      sealed_record BLOB NOT NULL
    );
    CREATE INDEX IF NOT EXISTS v3_offline_invoice_ranges_year_idx
      ON v3_offline_invoice_ranges(document_kind, year, device_id);
    CREATE TABLE IF NOT EXISTS v3_offline_invoice_number_reservations (
      operation_id TEXT PRIMARY KEY,
      range_id TEXT NOT NULL REFERENCES v3_offline_invoice_ranges(range_id),
      device_id TEXT NOT NULL,
      document_kind TEXT NOT NULL,
      year INTEGER NOT NULL,
      invoice_number TEXT NOT NULL,
      invoice_id TEXT NOT NULL,
      invoice_date TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('${INVOICE_RESERVATION_STATES.join("','")}')),
      sealed_record BLOB NOT NULL,
      UNIQUE (range_id, invoice_number)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS v3_offline_invoice_one_number_idx
      ON v3_offline_invoice_number_reservations(invoice_id);
  `);
}

function metadataMatches(record, metadata) {
  const actual = operationMetadata(record);
  return Object.keys(metadata).every((key) => actual[key] === metadata[key]);
}

function mapOperationRow(key, row) {
  const metadata = metadataFromRow(row);
  const record = unseal(key, 'v3_sync_queue_operations', row.operation_id, metadata, row.sealed_record);
  if (record.operationId !== row.operation_id || !metadataMatches(record, metadata)) {
    throw new Error('encrypted local queue metadata does not match its record');
  }
  return record;
}

function parsePositiveBigint(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 1) return null;
    return BigInt(value);
  }
  if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= 9223372036854775807n ? parsed : null;
}

function invoiceDateYear(value) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value)) return null;
  const parsed = new Date(value + 'T00:00:00.000Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? Number(value.slice(0, 4)) : null;
}

function invoiceRangeMetadata(row) {
  return {
    documentKind: row.document_kind, year: row.year, deviceId: row.device_id,
    firstNumber: row.first_number, lastNumber: row.last_number,
    nextNumber: row.next_number, status: row.status
  };
}

function mapInvoiceRangeRow(key, row) {
  const metadata = invoiceRangeMetadata(row);
  const range = unseal(key, 'v3_offline_invoice_ranges', row.range_id, metadata, row.sealed_record);
  if (range.rangeId !== row.range_id || Object.keys(metadata).some((name) => range[name] !== metadata[name])) {
    throw new Error('encrypted offline invoice range metadata does not match its record');
  }
  return Object.freeze(range);
}

function invoiceReservationMetadata(row) {
  return {
    rangeId: row.range_id, deviceId: row.device_id, documentKind: row.document_kind,
    year: row.year, number: row.invoice_number, invoiceId: row.invoice_id,
    invoiceDate: row.invoice_date, state: row.state
  };
}

function mapInvoiceReservationRow(key, row) {
  const metadata = invoiceReservationMetadata(row);
  const reservation = unseal(key, 'v3_offline_invoice_number_reservations', row.operation_id, metadata, row.sealed_record);
  if (reservation.operationId !== row.operation_id || Object.keys(metadata).some((name) => reservation[name] !== metadata[name])) {
    throw new Error('encrypted offline invoice number metadata does not match its record');
  }
  return Object.freeze(reservation);
}

function readInvoiceRange(database, key, rangeId) {
  const row = database.prepare('SELECT * FROM v3_offline_invoice_ranges WHERE range_id=?').get(rangeId);
  return row ? mapInvoiceRangeRow(key, row) : null;
}

function readInvoiceReservation(database, key, operationId) {
  const row = database.prepare('SELECT * FROM v3_offline_invoice_number_reservations WHERE operation_id=?').get(operationId);
  return row ? mapInvoiceReservationRow(key, row) : null;
}

export async function createEncryptedSqliteQueueRepository({
  keyProvider,
  databaseRelativePath = undefined,
  dataRootPath = undefined,
  applyLocalMutation = null,
  snapshotPersister = persistEncryptedDatabaseSnapshot
} = {}) {
  if (typeof keyProvider !== 'function') throw new TypeError('an OS-protected queue key provider is required');
  if (applyLocalMutation !== null && typeof applyLocalMutation !== 'function') throw new TypeError('applyLocalMutation must be a function');
  if (typeof snapshotPersister !== 'function') throw new TypeError('snapshotPersister must be a function');

  const relativePath = databaseRelativePath ?? (dataRootPath === undefined ? '.local-data/sync-queue.sqlite' : 'sync-queue.sqlite');
  let filename;
  if (dataRootPath === undefined) {
    const dataRoot = resolveV3Path('.local-data');
    filename = resolveV3Path(relativePath);
    const relativeTarget = relative(dataRoot, filename);
    if (!relativeTarget || relativeTarget === '..' || relativeTarget.startsWith('..' + sep) || isAbsolute(relativeTarget)) {
      throw new Error('SQLite queue database must stay inside madar-v3/.local-data');
    }
  } else {
    filename = resolveConfinedPath(dataRootPath, relativePath);
  }
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });

  const keyMaterial = await keyProvider();
  if (!Buffer.isBuffer(keyMaterial) && !(keyMaterial instanceof Uint8Array)) {
    throw new TypeError('the queue key provider must return cryptographic bytes');
  }
  const key = Buffer.from(keyMaterial ?? []);
  if (key.length !== 32) {
    key.fill(0);
    throw new TypeError('the queue key provider must return exactly 32 bytes');
  }

  let database;
  let sqliteRuntime;
  let durableEncryptedSnapshot;
  try {
    sqliteRuntime = await getSqliteRuntime();
    if (existsSync(filename)) {
      const encryptedSnapshot = readFileSync(filename);
      database = openMemoryDatabase(sqliteRuntime, key, encryptedSnapshot);
      try {
        durableEncryptedSnapshot = Buffer.from(encryptedSnapshot);
      } finally {
        encryptedSnapshot.fill(0);
      }
      assertSupportedSchema(database);
    } else {
      database = new SqliteMemoryDatabase(sqliteRuntime);
      createSchema(database);
      durableEncryptedSnapshot = saveDatabaseSnapshot(database, filename, key, snapshotPersister);
    }
  } catch (error) {
    try { database?.close(); } catch {}
    key.fill(0);
    durableEncryptedSnapshot?.fill(0);
    throw error;
  }

  let tail = Promise.resolve();
  let closed = false;
  let closing = false;
  let closePromise = null;
  const repository = {
    transaction(callback) {
      if (closed || closing || typeof callback !== 'function') throw new TypeError('queue repository is closed or callback is invalid');
      const run = tail.then(async () => {
        database.exec('BEGIN IMMEDIATE');
        let transactionActive = true;
        const ensureActive = () => {
          if (!transactionActive) throw new Error('queue transaction is no longer active');
        };
        const tx = {
          async getOperation(id) {
            ensureActive();
            const row = database.prepare('SELECT * FROM v3_sync_queue_operations WHERE operation_id = ?').get(id);
            return row ? mapOperationRow(key, row) : null;
          },
          async insertOperation(operation) {
            ensureActive();
            const metadata = operationMetadata(operation);
            const sealed = seal(key, 'v3_sync_queue_operations', operation.operationId, metadata, operation);
            database.prepare(`
              INSERT INTO v3_sync_queue_operations
                (operation_id, status, created_at, next_attempt_at, sending_at, lease_until, attempts, sealed_record)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            `).run(operation.operationId, metadata.status, metadata.createdAt, metadata.nextAttemptAt,
              metadata.sendingAt, metadata.leaseUntil, metadata.attempts, sealed);
          },
          async updateOperation(operation) {
            ensureActive();
            const metadata = operationMetadata(operation);
            const sealed = seal(key, 'v3_sync_queue_operations', operation.operationId, metadata, operation);
            const result = database.prepare(`
              UPDATE v3_sync_queue_operations
              SET status = ?, created_at = ?, next_attempt_at = ?, sending_at = ?, lease_until = ?, attempts = ?, sealed_record = ?
              WHERE operation_id = ?
            `).run(metadata.status, metadata.createdAt, metadata.nextAttemptAt, metadata.sendingAt,
              metadata.leaseUntil, metadata.attempts, sealed, operation.operationId);
            if (result.changes !== 1) throw new Error('queue operation update did not match one row');
          },
          async listOperations() {
            ensureActive();
            return database.prepare('SELECT * FROM v3_sync_queue_operations ORDER BY created_at, operation_id')
              .all().map((row) => mapOperationRow(key, row));
          },
          async applyMutation(mutation, operationId) {
            ensureActive();
            const plaintext = stableJson(mutation);
            if (applyLocalMutation) {
              const result = applyLocalMutation(database, mutation, operationId);
              if (result && typeof result.then === 'function') throw new TypeError('local SQLite mutations must be synchronous and use this database connection');
            }
            const sealed = seal(key, 'v3_sync_queue_mutations', operationId, {}, JSON.parse(plaintext));
            database.prepare('INSERT INTO v3_sync_queue_mutations (operation_id, sealed_record) VALUES (?, ?)').run(operationId, sealed);
          },
          async saveDraft(draft) {
            ensureActive();
            const metadata = draftMetadata(draft);
            const sealed = seal(key, 'v3_sync_queue_drafts', draft.id, metadata, draft);
            database.prepare('INSERT INTO v3_sync_queue_drafts (draft_id, state, created_at, sealed_record) VALUES (?, ?, ?, ?)')
              .run(draft.id, metadata.state, metadata.createdAt, sealed);
          },
          async getOfflineInvoiceRange(rangeId) {
            ensureActive();
            return readInvoiceRange(database, key, rangeId);
          },
          async installOfflineInvoiceRange(range) {
            ensureActive();
            const first = parsePositiveBigint(range?.firstNumber);
            const last = parsePositiveBigint(range?.lastNumber);
            if (!UUID_RE.test(range?.rangeId ?? '') || !UUID_RE.test(range?.deviceId ?? '')
                || range.documentKind !== 'invoice' || !Number.isSafeInteger(range.year)
                || range.year < 2000 || range.year > 2200 || first === null || last === null || first > last) {
              throw new DomainError('INVOICE_NUMBER_RANGE_INVALID', 400, 'نطاق أرقام الفواتير المحلي مش صالح.');
            }
            const existing = database.prepare('SELECT * FROM v3_offline_invoice_ranges WHERE range_id=?').get(range.rangeId);
            if (existing) {
              const prior = mapInvoiceRangeRow(key, existing);
              if (prior.documentKind !== range.documentKind || prior.year !== range.year || prior.deviceId !== range.deviceId
                  || prior.firstNumber !== first.toString() || prior.lastNumber !== last.toString()) {
                throw new DomainError('INVOICE_NUMBER_RANGE_ID_REUSED', 409, 'معرّف نطاق الأرقام المحلي مستخدم بتفاصيل مختلفة.');
              }
              return Object.freeze({ ...prior, duplicate: true });
            }
            const overlap = database.prepare(`
              SELECT range_id FROM v3_offline_invoice_ranges
              WHERE document_kind=? AND year=?
                AND CAST(first_number AS INTEGER)<=CAST(? AS INTEGER)
                AND CAST(last_number AS INTEGER)>=CAST(? AS INTEGER)
              LIMIT 1
            `).get(range.documentKind, range.year, last.toString(), first.toString());
            if (overlap) throw new DomainError('INVOICE_NUMBER_RANGE_OVERLAP', 409, 'فيه نطاق محلي متداخل لنفس السنة.');
            const record = Object.freeze({
              rangeId: range.rangeId, documentKind: range.documentKind, year: range.year,
              deviceId: range.deviceId, firstNumber: first.toString(), lastNumber: last.toString(),
              nextNumber: first.toString(), status: 'active'
            });
            const metadata = {
              documentKind: record.documentKind, year: record.year, deviceId: record.deviceId,
              firstNumber: record.firstNumber, lastNumber: record.lastNumber,
              nextNumber: record.nextNumber, status: record.status
            };
            const sealed = seal(key, 'v3_offline_invoice_ranges', record.rangeId, metadata, record);
            database.prepare(`
              INSERT INTO v3_offline_invoice_ranges
                (range_id, document_kind, year, device_id, first_number, last_number, next_number, status, sealed_record)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(record.rangeId, record.documentKind, record.year, record.deviceId, record.firstNumber,
              record.lastNumber, record.nextNumber, record.status, sealed);
            return record;
          },
          async getOfflineInvoiceReservation(operationId) {
            ensureActive();
            return readInvoiceReservation(database, key, operationId);
          },
          async reserveOfflineInvoiceNumber(input) {
            ensureActive();
            const operationId = input?.operationId;
            const rangeId = input?.rangeId;
            const deviceId = input?.deviceId;
            const invoiceId = input?.invoiceId;
            const year = invoiceDateYear(input?.invoiceDate);
            if (!UUID_RE.test(operationId ?? '') || !UUID_RE.test(rangeId ?? '') || !UUID_RE.test(deviceId ?? '')
                || !UUID_RE.test(invoiceId ?? '') || !year) {
              throw new DomainError('INVOICE_NUMBER_INVALID', 400, 'بيانات حجز رقم الفاتورة المحلي مش صالحة.');
            }
            const existing = readInvoiceReservation(database, key, operationId);
            if (existing) {
              if (existing.rangeId !== rangeId || existing.deviceId !== deviceId || existing.invoiceId !== invoiceId
                  || existing.invoiceDate !== input.invoiceDate) {
                throw new DomainError('INVOICE_NUMBER_OPERATION_REUSED', 409, 'عملية حجز الرقم المحلي مستخدمة بفاتورة مختلفة.');
              }
              return Object.freeze({ ...existing, duplicate: true });
            }
            const range = readInvoiceRange(database, key, rangeId);
            if (!range || range.status !== 'active' || range.deviceId !== deviceId || range.year !== year) {
              throw new DomainError('INVOICE_NUMBER_RANGE_UNAVAILABLE', 409, 'النطاق المحلي مش متاح للجهاز أو السنة دي.');
            }
            const next = BigInt(range.nextNumber);
            if (next > BigInt(range.lastNumber)) throw new DomainError('INVOICE_NUMBER_RANGE_EXHAUSTED', 409, 'أرقام الفواتير المحجوزة خلصت.');
            const number = next.toString();
            const updatedRange = Object.freeze({ ...range, nextNumber: (next + 1n).toString() });
            const rangeMetadata = {
              documentKind: updatedRange.documentKind, year: updatedRange.year, deviceId: updatedRange.deviceId,
              firstNumber: updatedRange.firstNumber, lastNumber: updatedRange.lastNumber,
              nextNumber: updatedRange.nextNumber, status: updatedRange.status
            };
            const updatedBlob = seal(key, 'v3_offline_invoice_ranges', updatedRange.rangeId, rangeMetadata, updatedRange);
            const updated = database.prepare(`
              UPDATE v3_offline_invoice_ranges SET next_number=?, sealed_record=?
              WHERE range_id=? AND next_number=? AND status='active'
            `).run(updatedRange.nextNumber, updatedBlob, range.rangeId, number);
            if (updated.changes !== 1) throw new DomainError('INVOICE_NUMBER_RANGE_CHANGED', 409, 'النطاق المحلي اتغير أثناء الحجز.');

            const reservation = Object.freeze({
              operationId, rangeId, deviceId, documentKind: range.documentKind, year,
              number, invoiceId, invoiceDate: input.invoiceDate, state: 'reserved'
            });
            const reservationMetadata = {
              rangeId: reservation.rangeId, deviceId: reservation.deviceId, documentKind: reservation.documentKind,
              year: reservation.year, number: reservation.number, invoiceId: reservation.invoiceId,
              invoiceDate: reservation.invoiceDate, state: reservation.state
            };
            const reservationBlob = seal(key, 'v3_offline_invoice_number_reservations', operationId, reservationMetadata, reservation);
            try {
              database.prepare(`
                INSERT INTO v3_offline_invoice_number_reservations
                  (operation_id, range_id, device_id, document_kind, year, invoice_number, invoice_id, invoice_date, state, sealed_record)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              `).run(operationId, rangeId, deviceId, reservation.documentKind, year, number, invoiceId,
                input.invoiceDate, reservation.state, reservationBlob);
            } catch (error) {
              if (String(error?.message ?? '').includes('UNIQUE constraint failed')) {
                if (String(error.message).includes('v3_offline_invoice_number_reservations.invoice_id')) {
                  throw new DomainError('INVOICE_ALREADY_NUMBERED', 409, 'الفاتورة دي لها رقم محجوز بالفعل.');
                }
                throw new DomainError('INVOICE_NUMBER_ALREADY_CONSUMED', 409, 'الرقم المحلي اتحجز قبل كده ومش هيتعاد استخدامه.');
              }
              throw error;
            }
            return reservation;
          }
        };
        try {
          const result = await callback(tx);
          database.exec('COMMIT');
          transactionActive = false;

          let snapshot;
          let nextEncryptedSnapshot;
          try {
            snapshot = database.serialize();
            nextEncryptedSnapshot = snapshotPersister(filename, key, snapshot);
            if (!Buffer.isBuffer(nextEncryptedSnapshot) || nextEncryptedSnapshot.length === 0) {
              throw new Error('encrypted SQLite snapshot persistence returned an invalid result');
            }
          } catch (error) {
            try { database.close(); } catch {}
            try {
              database = openMemoryDatabase(sqliteRuntime, key, durableEncryptedSnapshot);
            } catch (restoreError) {
              closed = true;
              throw new AggregateError([error, restoreError], 'queue snapshot persistence and memory restore both failed');
            }
            throw error;
          } finally {
            snapshot?.fill(0);
          }
          durableEncryptedSnapshot.fill(0);
          durableEncryptedSnapshot = Buffer.from(nextEncryptedSnapshot);
          nextEncryptedSnapshot.fill(0);
          return result;
        } catch (error) {
          if (transactionActive) database.exec('ROLLBACK');
          transactionActive = false;
          throw error;
        }
      });
      tail = run.catch(() => {});
      return run;
    },
    async listOperations() {
      await tail;
      if (closed) throw new TypeError('queue repository is closed');
      return database.prepare('SELECT * FROM v3_sync_queue_operations ORDER BY created_at, operation_id')
        .all().map((row) => mapOperationRow(key, row));
    },
    async getStatusSummary() {
      await tail;
      if (closed) throw new TypeError('queue repository is closed');
      const statuses = Object.fromEntries(QUEUE_STATES.map((status) => [status, 0]));
      for (const row of database.prepare('SELECT status, COUNT(*) AS count FROM v3_sync_queue_operations GROUP BY status').all()) {
        if (Object.hasOwn(statuses, row.status)) statuses[row.status] = Number(row.count);
      }
      const drafts = Number(database.prepare('SELECT COUNT(*) AS count FROM v3_sync_queue_drafts').get().count);
      return Object.freeze({ statuses: Object.freeze(statuses), drafts });
    },
    async getDraft(id) {
      await tail;
      if (closed) throw new TypeError('queue repository is closed');
      const row = database.prepare('SELECT * FROM v3_sync_queue_drafts WHERE draft_id = ?').get(id);
      if (!row) return null;
      const metadata = { state: row.state, createdAt: row.created_at };
      const draft = unseal(key, 'v3_sync_queue_drafts', row.draft_id, metadata, row.sealed_record);
      if (draft.id !== row.draft_id || draft.state !== metadata.state || draft.createdAt !== metadata.createdAt) {
        throw new Error('encrypted local draft metadata does not match its record');
      }
      return draft;
    },
    async close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        await tail;
        closed = true;
        database.close();
        key.fill(0);
        durableEncryptedSnapshot.fill(0);
      })();
      return closePromise;
    }
  };

  return repository;
}
