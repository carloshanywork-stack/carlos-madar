import { readFileSync, existsSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { google } from 'googleapis';
import { HttpError } from './http.js';

/**
 * MADAR V2 — Google Drive storage adapter.
 *
 * The primary cloud file store is a personal Google Drive (Google One) folder
 * reached through an OAuth2 refresh token:
 *
 *   GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN
 *   GOOGLE_DRIVE_FOLDER_ID
 *
 * A service account is supported only as an explicit fallback for Shared
 * Drives. Personal service accounts have no storage quota of their own, so the
 * OAuth2 refresh token stays the recommended (and default) authentication.
 *
 * Files are addressed by their repository-relative storage path, e.g.
 * `Clients/CIB/Maintenance/ORD-1/M-01/photo.jpg`. Folders are created on
 * demand beneath GOOGLE_DRIVE_FOLDER_ID and their IDs are cached in memory so
 * repeated uploads/reads need at most one `files.list` call per path segment.
 */

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';
const RESUMABLE_CHUNK_BYTES = 8 * 1024 * 1024;
const FOLDER_CACHE_LIMIT = 5000;
const FILE_CACHE_LIMIT = 10000;

const FOLDER_MIME_BY_EXTENSION = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.svg', 'image/svg+xml'],
  ['.pdf', 'application/pdf'],
  ['.json', 'application/json'],
  ['.csv', 'text/csv'],
  ['.txt', 'text/plain'],
  ['.zip', 'application/zip'],
  ['.gz', 'application/gzip'],
  ['.dxf', 'application/dxf'],
  ['.cdr', 'application/vnd.corel-draw'],
  ['.ai', 'application/postscript'],
]);

let cachedDriveClient = null;
let cachedAuth = null;
let cachedAuthKind = null;
const folderIdCache = new Map();
const fileIdCache = new Map();

function envValue(name) {
  return process.env[name]?.trim() || '';
}

function hasOAuthCredentials() {
  return Boolean(
    envValue('GOOGLE_CLIENT_ID')
    && envValue('GOOGLE_CLIENT_SECRET')
    && envValue('GOOGLE_REFRESH_TOKEN'),
  );
}

function serviceAccountCredentials() {
  const inline = envValue('GOOGLE_SERVICE_ACCOUNT_JSON');
  if (inline) {
    try {
      return JSON.parse(inline);
    } catch (error) {
      throw new Error(`GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON: ${error.message}`);
    }
  }
  const keyPath = envValue('GOOGLE_SERVICE_ACCOUNT_JSON_PATH');
  if (!keyPath) return null;
  const resolvedPath = resolve(keyPath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`GOOGLE_SERVICE_ACCOUNT_JSON_PATH was not found at ${resolvedPath}.`);
  }
  try {
    return JSON.parse(readFileSync(resolvedPath, 'utf8'));
  } catch (error) {
    throw new Error(`Unable to read the Google service account key: ${error.message}`);
  }
}

function hasServiceAccountCredentials() {
  try {
    return Boolean(serviceAccountCredentials());
  } catch {
    return true; // Misconfiguration should surface when the client is built.
  }
}

/** True when Google Drive is the configured cloud file store. */
export function isGDriveConfigured() {
  return Boolean(
    envValue('GOOGLE_DRIVE_FOLDER_ID')
    && (hasOAuthCredentials() || hasServiceAccountCredentials()),
  );
}

/** True when only a service account was supplied (Shared Drive fallback). */
export function isGDriveServiceAccountOnly() {
  return !hasOAuthCredentials() && hasServiceAccountCredentials();
}

export function getGDriveRootFolderId() {
  const folderId = envValue('GOOGLE_DRIVE_FOLDER_ID');
  if (!folderId) {
    throw new Error(
      'Google Drive is not configured. Set GOOGLE_DRIVE_FOLDER_ID (and OAuth2 or service account credentials).',
    );
  }
  return folderId;
}

function createAuthClient() {
  if (cachedAuth) return cachedAuth;

  if (hasOAuthCredentials()) {
    const auth = new google.auth.OAuth2(
      envValue('GOOGLE_CLIENT_ID'),
      envValue('GOOGLE_CLIENT_SECRET'),
    );
    auth.setCredentials({ refresh_token: envValue('GOOGLE_REFRESH_TOKEN') });
    cachedAuth = auth;
    cachedAuthKind = 'oauth2';
    return cachedAuth;
  }

  const credentials = serviceAccountCredentials();
  if (!credentials) {
    throw new Error(
      'Google Drive credentials are missing. Set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REFRESH_TOKEN (recommended), or GOOGLE_SERVICE_ACCOUNT_JSON* for Shared Drives.',
    );
  }

  cachedAuth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/drive'],
  });
  cachedAuthKind = 'service-account';
  return cachedAuth;
}

/** Exposed for diagnostics and CLI scripts. */
export function getGDriveAuthKind() {
  if (!cachedAuthKind) createAuthClient();
  return cachedAuthKind;
}

export function getDriveClient() {
  if (cachedDriveClient) return cachedDriveClient;
  cachedDriveClient = google.drive({ version: 'v3', auth: createAuthClient() });
  return cachedDriveClient;
}

function driveRequestOptions() {
  // Shared Drives need these flags; they are harmless for My Drive.
  return { supportsAllDrives: true, includeItemsFromAllDrives: true };
}

async function getAccessToken() {
  const auth = createAuthClient();
  if (typeof auth.getAccessToken !== 'function') {
    throw new Error('The configured Google Drive credential cannot mint an access token.');
  }
  const result = await auth.getAccessToken();
  if (typeof result === 'string' && result) return result;
  if (result?.token) return result.token;
  if (result?.access_token) return result.access_token;
  throw new Error('Google Drive authentication returned no access token.');
}

/** Normalize a storage path into safe Drive path segments. */
export function parseGDrivePath(storagePath) {
  if (typeof storagePath !== 'string' || !storagePath.trim()) {
    throw new HttpError(400, 'Invalid storage path.');
  }
  if (storagePath.includes('\0') || storagePath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(storagePath)) {
    throw new HttpError(400, 'Invalid storage path.');
  }
  const segments = storagePath
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment.length > 0);
  if (
    segments.length === 0
    || segments.some((segment) => segment === '.' || segment === '..' || segment.includes(':'))
  ) {
    throw new HttpError(400, 'Invalid storage path.');
  }
  return segments;
}

export function normalizeGDrivePath(storagePath) {
  return parseGDrivePath(storagePath).join('/');
}

export function gdriveMimeTypeForPath(storagePath) {
  return FOLDER_MIME_BY_EXTENSION.get(extname(String(storagePath)).toLowerCase())
    ?? 'application/octet-stream';
}

function escapeDriveQuery(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function rememberFolder(path, id) {
  if (folderIdCache.size >= FOLDER_CACHE_LIMIT) folderIdCache.clear();
  folderIdCache.set(path, id);
}

function rememberFile(path, id) {
  if (fileIdCache.size >= FILE_CACHE_LIMIT) fileIdCache.clear();
  fileIdCache.set(path, id);
}

export function clearGDriveCache() {
  cachedDriveClient = null;
  cachedAuth = null;
  cachedAuthKind = null;
  folderIdCache.clear();
  fileIdCache.clear();
}

async function listChildren(parentId, name, { foldersOnly = false } = {}) {
  const drive = getDriveClient();
  const clauses = [
    `'${escapeDriveQuery(parentId)}' in parents`,
    `name = '${escapeDriveQuery(name)}'`,
    'trashed = false',
  ];
  if (foldersOnly) clauses.push(`mimeType = '${FOLDER_MIME}'`);

  const response = await drive.files.list({
    q: clauses.join(' and '),
    fields: 'files(id,name,mimeType,size,modifiedTime)',
    pageSize: 10,
    spaces: 'drive',
    ...driveRequestOptions(),
  });
  return response.data.files?.[0] ?? null;
}

async function createFolder(parentId, name) {
  const drive = getDriveClient();
  const response = await drive.files.create({
    requestBody: {
      name,
      mimeType: FOLDER_MIME,
      parents: [parentId],
    },
    fields: 'id,name,mimeType',
    ...driveRequestOptions(),
  });
  if (!response.data?.id) {
    throw new Error(`Google Drive did not return an id for folder "${name}".`);
  }
  return response.data.id;
}

async function resolveFolderPath(segments, { create = false } = {}) {
  let parentId = getGDriveRootFolderId();
  let currentPath = '';
  for (const segment of segments) {
    currentPath = currentPath ? `${currentPath}/${segment}` : segment;
    const cached = folderIdCache.get(currentPath);
    if (cached) {
      parentId = cached;
      continue;
    }
    const existing = await listChildren(parentId, segment, { foldersOnly: true });
    if (existing?.id) {
      rememberFolder(currentPath, existing.id);
      parentId = existing.id;
      continue;
    }
    if (!create) return null;
    const folderId = await createFolder(parentId, segment);
    rememberFolder(currentPath, folderId);
    parentId = folderId;
  }
  return parentId;
}

async function ensureFolderPath(segments) {
  const folderId = await resolveFolderPath(segments, { create: true });
  if (!folderId) throw new Error('Unable to resolve the Google Drive folder path.');
  return folderId;
}

/** Resolve (and create) the Drive folder that holds a storage path. */
export async function ensureGDriveFolder(storagePath) {
  const segments = parseGDrivePath(storagePath);
  return ensureFolderPath(segments);
}

async function findFileByPath(storagePath) {
  const path = normalizeGDrivePath(storagePath);
  const cachedId = fileIdCache.get(path);
  if (cachedId) {
    try {
      const metadata = await getDriveClient().files.get({
        fileId: cachedId,
        fields: 'id,name,mimeType,size,modifiedTime',
        ...driveRequestOptions(),
      });
      if (metadata.data?.id) return { ...metadata.data, storagePath: path };
    } catch (error) {
      if (error?.code !== 404 && error?.response?.status !== 404) throw error;
    }
    fileIdCache.delete(path);
  }

  const segments = parseGDrivePath(path);
  const fileName = segments.at(-1);
  const folderId = await resolveFolderPath(segments.slice(0, -1));
  if (!folderId) return null;
  const found = await listChildren(folderId, fileName);
  if (!found) return null;
  rememberFile(path, found.id);
  return { ...found, storagePath: path };
}

export async function getGDriveFileMetadata(storagePath) {
  const file = await findFileByPath(storagePath);
  if (!file) return null;
  return {
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    size: Number(file.size ?? 0),
    modifiedTime: file.modifiedTime ?? null,
    storagePath: file.storagePath,
  };
}

async function initiateResumableUpload({ fileId = null, name, folderId, mimeType, size }) {
  const token = await getAccessToken();
  const metadata = fileId
    ? { mimeType }
    : { name, mimeType, parents: [folderId] };
  const url = fileId
    ? `${UPLOAD_API}/files/${encodeURIComponent(fileId)}?uploadType=resumable&supportsAllDrives=true&fields=id%2Cname%2CmimeType%2Csize%2CmodifiedTime`
    : `${UPLOAD_API}/files?uploadType=resumable&supportsAllDrives=true&fields=id%2Cname%2CmimeType%2Csize%2CmodifiedTime`;
  const response = await fetch(url, {
    method: fileId ? 'PATCH' : 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
      ...(Number.isFinite(size) ? { 'X-Upload-Content-Length': String(size) } : {}),
    },
    body: JSON.stringify(metadata),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(
      `Google Drive rejected the upload session (${response.status} ${response.statusText})${detail ? `: ${detail.slice(0, 500)}` : ''}`,
    );
  }
  const sessionUrl = response.headers.get('location');
  if (!sessionUrl) throw new Error('Google Drive did not return a resumable upload session URL.');
  return sessionUrl;
}

async function putUploadChunk(sessionUrl, chunk, start, end, total) {
  const token = await getAccessToken();
  const response = await fetch(sessionUrl, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Length': String(chunk.length),
      'Content-Range': `bytes ${start}-${end}/${total}`,
    },
    body: chunk,
  });
  if (response.status === 308) return { complete: false };
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(
      `Google Drive upload failed (${response.status} ${response.statusText})${detail ? `: ${detail.slice(0, 500)}` : ''}`,
    );
  }
  return { complete: true, file: await response.json().catch(() => ({})) };
}

async function putStreamResumable(sessionUrl, stream, total) {
  let offset = 0;
  let pending = [];
  let pendingLength = 0;
  let completed = null;

  const flush = async () => {
    while (pendingLength > 0) {
      const size = Math.min(RESUMABLE_CHUNK_BYTES, pendingLength);
      const chunk = Buffer.concat(pending, pendingLength);
      const slice = chunk.subarray(0, size);
      const result = await putUploadChunk(sessionUrl, slice, offset, offset + size - 1, total);
      offset += size;
      const rest = size < chunk.length ? chunk.subarray(size) : Buffer.alloc(0);
      pending = rest.length ? [rest] : [];
      pendingLength = rest.length;
      if (result.complete) completed = result.file;
    }
  };

  for await (const part of stream) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part);
    pending.push(chunk);
    pendingLength += chunk.length;
    if (pendingLength >= RESUMABLE_CHUNK_BYTES) await flush();
  }
  await flush();
  return completed;
}

async function uploadBuffer({ fileId, name, folderId, mimeType, buffer }) {
  if (buffer.length === 0) {
    return uploadEmptyFile({ fileId, name, folderId, mimeType });
  }
  const sessionUrl = await initiateResumableUpload({
    fileId, name, folderId, mimeType, size: buffer.length,
  });
  const { complete, file } = await putUploadChunk(sessionUrl, buffer, 0, buffer.length - 1, buffer.length);
  if (!complete) throw new Error('Google Drive upload session did not complete.');
  return file;
}

async function uploadEmptyFile({ fileId, name, folderId, mimeType }) {
  const drive = getDriveClient();
  const response = fileId
    ? await drive.files.update({
      fileId,
      requestBody: { mimeType },
      media: { mimeType, body: Readable.from([]) },
      fields: 'id,name,mimeType,size,modifiedTime',
      ...driveRequestOptions(),
    })
    : await drive.files.create({
      requestBody: { name, mimeType, parents: [folderId] },
      media: { mimeType, body: Readable.from([]) },
      fields: 'id,name,mimeType,size,modifiedTime',
      ...driveRequestOptions(),
    });
  return response.data;
}

function streamFrom(input) {
  if (input instanceof Readable) return { stream: input, size: null };
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    return { stream: Readable.from([Buffer.from(input)]), size: input.length };
  }
  if (input?.stream && typeof input.stream.pipe === 'function') {
    return { stream: input.stream, size: Number.isFinite(input.size) ? input.size : null };
  }
  throw new TypeError('uploadToGDrive() expects a Buffer, Uint8Array, or Readable stream.');
}

/**
 * Upload (or overwrite) a file at a storage path.
 *
 * @param {string} storagePath repository-relative path, e.g. `Areas/2026/MAY/A/B.jpg`
 * @param {Buffer | Uint8Array | import('node:stream').Readable | { stream: import('node:stream').Readable, size?: number }} body
 * @param {string} [mimeType]
 * @returns {Promise<{ id: string, path: string, name: string, mimeType: string, size: number }>}
 */
export async function uploadToGDrive(storagePath, body, mimeType) {
  const path = normalizeGDrivePath(storagePath);
  const segments = parseGDrivePath(path);
  const name = segments.at(-1);
  const folderId = await ensureFolderPath(segments.slice(0, -1));
  const contentType = mimeType || gdriveMimeTypeForPath(name);

  const existing = await findFileByPath(path).catch((error) => {
    if (error instanceof HttpError && error.status === 404) return null;
    throw error;
  });

  const { stream, size: declaredSize } = streamFrom(body);
  let uploaded;
  if (Number.isFinite(declaredSize) && declaredSize === 0) {
    uploaded = await uploadEmptyFile({
      fileId: existing?.id ?? null, name, folderId, mimeType: contentType,
    });
  } else if (Number.isFinite(declaredSize) && declaredSize <= RESUMABLE_CHUNK_BYTES) {
    const chunks = [];
    for await (const part of stream) chunks.push(Buffer.from(part));
    uploaded = await uploadBuffer({
      fileId: existing?.id ?? null,
      name,
      folderId,
      mimeType: contentType,
      buffer: Buffer.concat(chunks),
    });
  } else {
    if (!Number.isFinite(declaredSize)) {
      throw new Error('Streaming uploads to Google Drive must provide a known byte size.');
    }
    const sessionUrl = await initiateResumableUpload({
      fileId: existing?.id ?? null,
      name,
      folderId,
      mimeType: contentType,
      size: declaredSize,
    });
    uploaded = await putStreamResumable(sessionUrl, stream, declaredSize);
    if (!uploaded?.id) {
      const metadata = await getDriveClient().files.get({
        fileId: existing?.id ?? '',
        fields: 'id,name,mimeType,size',
        ...driveRequestOptions(),
      }).catch(() => null);
      uploaded = metadata?.data;
    }
  }

  if (!uploaded?.id) {
    const resolved = await findFileByPath(path);
    if (!resolved) throw new Error(`Google Drive upload for "${path}" completed without a file id.`);
    uploaded = resolved;
  }

  rememberFile(path, uploaded.id);
  return {
    id: uploaded.id,
    path,
    name: uploaded.name ?? name,
    mimeType: uploaded.mimeType ?? contentType,
    size: Number(uploaded.size ?? declaredSize ?? 0),
  };
}

/**
 * Read a file from Google Drive.
 * @returns {Promise<{ stream: import('node:stream').Readable, mimeType: string, size: number, name: string, modifiedTime: string | null }>}
 */
export async function getFromGDrive(storagePath) {
  const file = await findFileByPath(storagePath);
  if (!file) throw new HttpError(404, 'Stored file was not found in Google Drive.');
  const drive = getDriveClient();
  const metadata = await drive.files.get({
    fileId: file.id,
    fields: 'id,name,mimeType,size,modifiedTime',
    ...driveRequestOptions(),
  });
  const media = await drive.files.get(
    { fileId: file.id, alt: 'media', supportsAllDrives: true },
    { responseType: 'stream' },
  );
  return {
    stream: media.data,
    mimeType: metadata.data.mimeType ?? file.mimeType ?? 'application/octet-stream',
    size: Number(metadata.data.size ?? file.size ?? 0),
    name: metadata.data.name ?? file.name,
    modifiedTime: metadata.data.modifiedTime ?? file.modifiedTime ?? null,
  };
}

/** Convenience helper for small files (logos, thumbnails, exports). */
export async function downloadFromGDrive(storagePath) {
  const { stream, mimeType, size } = await getFromGDrive(storagePath);
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const buffer = Buffer.concat(chunks);
  return { buffer, mimeType, size: size || buffer.length };
}

export async function existsInGDrive(storagePath) {
  try {
    return Boolean(await findFileByPath(storagePath));
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return false;
    throw error;
  }
}

/**
 * Delete a file from Google Drive. Returns false when the file is absent.
 */
export async function deleteFromGDrive(storagePath) {
  const path = normalizeGDrivePath(storagePath);
  const file = await findFileByPath(path);
  if (!file) {
    fileIdCache.delete(path);
    return false;
  }
  try {
    await getDriveClient().files.update({
      fileId: file.id,
      requestBody: { trashed: true },
      fields: 'id',
      ...driveRequestOptions(),
    });
  } finally {
    fileIdCache.delete(path);
  }
  return true;
}

/**
 * Stream a Google Drive file to an Express/Serve response with hardened,
 * cacheable headers. Immutable photos/logos keep `private, max-age=3600`.
 */
export function setGDriveResponseHeaders(res, { mimeType, size, fileName } = {}) {
  res.set({
    'Content-Type': mimeType || 'application/octet-stream',
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    ...(Number.isFinite(size) && size >= 0 ? { 'Content-Length': String(size) } : {}),
    ...(fileName ? { 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(fileName)}` } : {}),
  });
}

/**
 * List the files directly inside a Drive folder (non-recursive).
 * Returns an empty array when the folder does not exist.
 */
export async function listGDriveFolder(storagePath, { pageSize = 1000 } = {}) {
  const segments = parseGDrivePath(storagePath);
  const folderId = await resolveFolderPath(segments);
  if (!folderId) return [];
  const drive = getDriveClient();
  const files = [];
  let pageToken;
  do {
    const response = await drive.files.list({
      q: `'${escapeDriveQuery(folderId)}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id,name,mimeType,size,modifiedTime,createdTime)',
      pageSize,
      pageToken,
      spaces: 'drive',
      ...driveRequestOptions(),
    });
    if (response.data.files?.length) files.push(...response.data.files);
    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);
  return files.map((file) => ({
    id: file.id,
    name: file.name,
    mimeType: file.mimeType,
    size: Number(file.size ?? 0),
    modifiedTime: file.modifiedTime ?? null,
    createdTime: file.createdTime ?? null,
  }));
}

/** Health/diagnostics helper: verifies the root folder is reachable. */export async function checkGDriveConnection() {
  if (!isGDriveConfigured()) {
    return { configured: false, reachable: false, auth: null };
  }
  try {
    const response = await getDriveClient().files.get({
      fileId: getGDriveRootFolderId(),
      fields: 'id,name,mimeType',
      ...driveRequestOptions(),
    });
    return {
      configured: true,
      reachable: true,
      auth: getGDriveAuthKind(),
      root: { id: response.data.id, name: response.data.name },
    };
  } catch (error) {
    return {
      configured: true,
      reachable: false,
      auth: getGDriveAuthKind(),
      error: error.message,
    };
  }
}
