import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { DomainError } from '../core/api-errors.mjs';
import { resolveV3Path, V3_ROOT } from '../safety/boundaries.mjs';

const MAGIC = Buffer.from('MADARV3F');
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const RELATIVE_KEY_RE = /^[0-9a-f]{2}\/[0-9a-f]{64}\.m3f$/;

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function assertKey(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) {
    throw new TypeError('local file store requires an injected 32-byte protected key');
  }
}

function makeRelativeKey(sha256) {
  return sha256.slice(0, 2) + '/' + sha256 + '.m3f';
}

function makeAad(sha256, byteSize) {
  return Buffer.from('madar-v3-file:v1:' + sha256 + ':' + byteSize, 'utf8');
}

function encryptedEnvelope(bytes, key, sha256) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(makeAad(sha256, bytes.length));
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), ciphertext]);
}

function decryptedEnvelope(envelope, key, sha256, byteSize) {
  const headerBytes = MAGIC.length + NONCE_BYTES + TAG_BYTES;
  if (envelope.length < headerBytes || !envelope.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new DomainError('FILE_INTEGRITY_FAILED', 422, 'ملف V3 المحلي تالف أو مش معروف.');
  }
  const nonceStart = MAGIC.length;
  const tagStart = nonceStart + NONCE_BYTES;
  const dataStart = tagStart + TAG_BYTES;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, envelope.subarray(nonceStart, tagStart));
    decipher.setAAD(makeAad(sha256, byteSize));
    decipher.setAuthTag(envelope.subarray(tagStart, dataStart));
    return Buffer.concat([decipher.update(envelope.subarray(dataStart)), decipher.final()]);
  } catch {
    throw new DomainError('FILE_INTEGRITY_FAILED', 422, 'فشل التحقق من تشفير الملف المحلي.');
  }
}

export function createEncryptedLocalFileStore({ key, rootRelative = '.local-data/private-files' } = {}) {
  assertKey(key);
  const root = resolveV3Path(rootRelative);
  const rel = relative(V3_ROOT, root);
  if (rel === '..' || rel.startsWith('..' + sep)) throw new Error('local file store must remain inside madar-v3');
  const contentKey = Buffer.from(key);
  let closed = false;

  function pathFor(relativeKey) {
    if (typeof relativeKey !== 'string' || !RELATIVE_KEY_RE.test(relativeKey)) {
      throw new DomainError('FILE_KEY_INVALID', 400, 'مسار الملف المحلي غير صالح.');
    }
    const storedPath = resolveV3Path(rootRelative + '/' + relativeKey);
    const storedRelative = relative(root, storedPath);
    if (storedRelative.startsWith('..' + sep) || storedRelative === '..') {
      throw new DomainError('FILE_KEY_INVALID', 400, 'مسار الملف المحلي خارج المجلد المسموح.');
    }
    return storedPath;
  }

  async function get(relativeKey, { sha256, byteSize } = {}) {
    if (closed) throw new DomainError('FILE_STORE_CLOSED', 410, 'مخزن الملفات المحلي اتقفل.');
    if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)
        || !Number.isSafeInteger(byteSize) || byteSize < 0 || byteSize > MAX_FILE_BYTES) {
      throw new DomainError('FILE_METADATA_INVALID', 400, 'بيانات الملف غير صالحة.');
    }
    const expectedKey = makeRelativeKey(sha256);
    if (relativeKey !== expectedKey) throw new DomainError('FILE_KEY_INVALID', 400, 'مفتاح الملف لا يطابق بصمته.');
    const filePath = pathFor(relativeKey);
    const readKey = Buffer.from(contentKey);
    try {
      const envelope = await readFile(filePath);
      const bytes = decryptedEnvelope(envelope, readKey, sha256, byteSize);
      if (bytes.length !== byteSize || digest(bytes) !== sha256) {
        throw new DomainError('FILE_INTEGRITY_FAILED', 422, 'بصمة الملف المحلي لا تطابق السجل.');
      }
      return bytes;
    } catch (error) {
      if (error?.code === 'ENOENT') return null;
      throw error;
    } finally {
      readKey.fill(0);
    }
  }

  async function put(input) {
    if (closed) throw new DomainError('FILE_STORE_CLOSED', 410, 'مخزن الملفات المحلي اتقفل.');
    if (!Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
      throw new TypeError('local file store accepts bytes only');
    }
    if (input.byteLength > MAX_FILE_BYTES) throw new DomainError('FILE_TOO_LARGE', 413, 'حجم الملف أكبر من الحد المحلي.');
    const bytes = Buffer.from(input);
    const sha256 = digest(bytes);
    const relativeKey = makeRelativeKey(sha256);
    const envelope = encryptedEnvelope(bytes, contentKey, sha256);
    const filePath = pathFor(relativeKey);
    await mkdir(dirname(filePath), { recursive: true });
    await resolveV3Path(rootRelative + '/' + relativeKey);
    try {
      await stat(filePath);
      const existing = await get(relativeKey, { sha256, byteSize: bytes.length });
      if (!existing || !existing.equals(bytes)) throw new DomainError('FILE_INTEGRITY_FAILED', 422, 'مفتاح المحتوى موجود بمحتوى مختلف.');
      return Object.freeze({ sha256, byteSize: bytes.length, relativeKey, created: false });
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }

    const actualTemporaryPath = resolve(dirname(filePath), '.' + sha256 + '.' + randomBytes(12).toString('hex') + '.tmp');
    const tempRelative = relative(root, actualTemporaryPath).split(sep).join('/');
    const tempTarget = resolve(root, tempRelative.split('/').join(sep));
    const tempRel = relative(root, tempTarget);
    if (tempRel === '..' || tempRel.startsWith('..' + sep) || resolveV3Path(rootRelative + '/' + tempRelative) !== tempTarget) {
      throw new DomainError('FILE_KEY_INVALID', 400, 'مسار الملف المحلي غير صالح.');
    }
    const fileHandle = await open(actualTemporaryPath, 'wx', 0o600);
    try {
      await fileHandle.writeFile(envelope);
      await fileHandle.sync();
    } catch (error) {
      await fileHandle.close();
      await rm(actualTemporaryPath, { force: true });
      throw error;
    }
    await fileHandle.close();
    try {
      await rename(actualTemporaryPath, filePath);
    } catch (error) {
      await rm(actualTemporaryPath, { force: true });
      if (error?.code === 'EEXIST' || error?.code === 'EPERM') {
        const existing = await get(relativeKey, { sha256, byteSize: bytes.length });
        if (existing?.equals(bytes)) return Object.freeze({ sha256, byteSize: bytes.length, relativeKey, created: false });
      }
      throw error;
    }
    return Object.freeze({ sha256, byteSize: bytes.length, relativeKey, created: true });
  }

  return Object.freeze({
    put,
    get,
    root,
    close() {
      if (!closed) contentKey.fill(0);
      closed = true;
    }
  });
}
