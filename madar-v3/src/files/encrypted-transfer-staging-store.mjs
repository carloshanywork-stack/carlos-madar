import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { dirname, relative, sep } from 'node:path';
import { DomainError } from '../core/api-errors.mjs';
import { resolveV3Path, V3_ROOT } from '../safety/boundaries.mjs';

const MAGIC = Buffer.from('MADARV3C');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEADER_BYTES = MAGIC.length + 12 + 16;

function assertKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new TypeError('transfer staging requires an injected 32-byte protected key');
}

function aad(transferId, offset, length) {
  return Buffer.from('madar-v3-upload:v1:' + transferId + ':' + offset + ':' + length, 'utf8');
}

function parseStored(value, transferId, offset, key) {
  if (value.length < HEADER_BYTES || !value.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new DomainError('FILE_TRANSFER_STAGE_CORRUPT', 503, 'جزء الرفع المحلي تالف.');
  }
  const length = value.length - HEADER_BYTES;
  const nonce = value.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = value.subarray(MAGIC.length + 12, HEADER_BYTES);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(aad(transferId, offset, length));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(value.subarray(HEADER_BYTES)), decipher.final()]);
  } catch {
    throw new DomainError('FILE_TRANSFER_STAGE_CORRUPT', 503, 'تعذر التحقق من جزء الرفع المحلي.');
  }
}

function segmentPath(rootRelative, transferId, offset) {
  if (!UUID_RE.test(transferId) || !Number.isSafeInteger(offset) || offset < 0) {
    throw new DomainError('FILE_TRANSFER_STAGE_INVALID', 400, 'بيانات جزء الرفع غير صالحة.');
  }
  const relativePath = rootRelative + '/' + transferId + '/' + String(offset).padStart(10, '0') + '.m3c';
  return resolveV3Path(relativePath);
}

export function createEncryptedTransferStagingStore({ key, rootRelative = '.local-data/file-transfer-staging' } = {}) {
  assertKey(key);
  const root = resolveV3Path(rootRelative);
  const rel = relative(V3_ROOT, root);
  if (rel === '..' || rel.startsWith('..' + sep)) throw new Error('transfer staging must remain inside madar-v3');
  const contentKey = Buffer.from(key);
  let closed = false;

  async function getChunk(transferId, offset) {
    if (closed) throw new DomainError('FILE_STORE_CLOSED', 410, 'مخزن أجزاء الرفع اتقفل.');
    const filename = segmentPath(rootRelative, transferId, offset);
    try {
      const envelope = await readFile(filename);
      return parseStored(envelope, transferId, offset, contentKey);
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function putChunk(transferId, offset, input) {
    if (closed) throw new DomainError('FILE_STORE_CLOSED', 410, 'مخزن أجزاء الرفع اتقفل.');
    if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) throw new TypeError('upload chunks must be bytes');
    const bytes = Buffer.from(input);
    if (bytes.length < 1 || bytes.length > 256 * 1024) throw new DomainError('FILE_CHUNK_INVALID', 413, 'حجم جزء الرفع خارج الحد المسموح.');
    const filename = segmentPath(rootRelative, transferId, offset);
    const directory = dirname(filename);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const existing = await getChunk(transferId, offset);
    if (existing) {
      if (!existing.equals(bytes)) throw new DomainError('FILE_CHUNK_REPLAY_CONFLICT', 409, 'جزء الرفع اتبعت قبل كده بمحتوى مختلف.');
      return Object.freeze({ byteSize: bytes.length, duplicate: true });
    }
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', contentKey, nonce);
    cipher.setAAD(aad(transferId, offset, bytes.length));
    const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
    const envelope = Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), ciphertext]);
    const tempPath = resolveV3Path(rootRelative + '/' + transferId + '/.' + String(offset).padStart(10, '0') + '.' + randomBytes(12).toString('hex') + '.tmp');
    const handle = await open(tempPath, 'wx', 0o600);
    try {
      await handle.writeFile(envelope);
      await handle.sync();
    } catch (error) {
      await handle.close();
      await rm(tempPath, { force: true });
      throw error;
    }
    await handle.close();
    try {
      await rename(tempPath, filename);
    } catch (error) {
      await rm(tempPath, { force: true });
      if (error?.code === 'EEXIST' || error?.code === 'EPERM') {
        const raced = await getChunk(transferId, offset);
        if (raced?.equals(bytes)) return Object.freeze({ byteSize: bytes.length, duplicate: true });
      }
      throw error;
    }
    return Object.freeze({ byteSize: bytes.length, duplicate: false });
  }

  async function readAll(transferId, expectedBytes) {
    if (closed) throw new DomainError('FILE_STORE_CLOSED', 410, 'مخزن أجزاء الرفع اتقفل.');
    if (!UUID_RE.test(transferId) || !Number.isSafeInteger(expectedBytes) || expectedBytes < 0 || expectedBytes > 50 * 1024 * 1024) {
      throw new DomainError('FILE_TRANSFER_STAGE_INVALID', 400, 'بيانات النقل غير صالحة.');
    }
    const directory = resolveV3Path(rootRelative + '/' + transferId);
    let names;
    try { names = await readdir(directory); } catch (error) {
      if (error?.code === 'ENOENT' && expectedBytes === 0) return Buffer.alloc(0);
      throw error;
    }
    const offsets = names.filter((name) => /^\d{10}\.m3c$/.test(name)).map((name) => Number(name.slice(0, 10))).sort((a, b) => a - b);
    const chunks = [];
    let completed = 0;
    for (const offset of offsets) {
      if (offset !== completed) throw new DomainError('FILE_TRANSFER_STAGE_GAP', 409, 'أجزاء الرفع فيها فجوة أو ترتيب غير صالح.');
      const bytes = await getChunk(transferId, offset);
      if (!bytes || bytes.length < 1 || completed + bytes.length > expectedBytes) {
        throw new DomainError('FILE_TRANSFER_STAGE_INVALID', 409, 'حجم أجزاء الرفع لا يطابق الجلسة.');
      }
      chunks.push(bytes);
      completed += bytes.length;
    }
    if (completed !== expectedBytes) throw new DomainError('FILE_TRANSFER_INCOMPLETE', 409, 'الرفع لسه ناقص.');
    return Buffer.concat(chunks, completed);
  }

  async function remove(transferId) {
    if (closed) throw new DomainError('FILE_STORE_CLOSED', 410, 'مخزن أجزاء الرفع اتقفل.');
    if (!UUID_RE.test(transferId)) throw new DomainError('FILE_TRANSFER_STAGE_INVALID', 400, 'معرّف الرفع غير صالح.');
    await rm(resolveV3Path(rootRelative + '/' + transferId), { recursive: true, force: true });
  }

  return Object.freeze({
    putChunk,
    getChunk,
    readAll,
    remove,
    close() { if (!closed) contentKey.fill(0); closed = true; }
  });
}
