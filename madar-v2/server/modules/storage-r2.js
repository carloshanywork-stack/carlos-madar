import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

let r2Client = null;

export function isR2Configured() {
  return Boolean(
    process.env.R2_ACCOUNT_ID?.trim()
    && process.env.R2_ACCESS_KEY_ID?.trim()
    && process.env.R2_SECRET_ACCESS_KEY?.trim()
    && process.env.R2_BUCKET_NAME?.trim(),
  );
}

export function getR2Client() {
  if (r2Client) return r2Client;
  if (!isR2Configured()) {
    throw new Error(
      'Cloudflare R2 is not configured. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_BUCKET_NAME.',
    );
  }

  r2Client = new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID.trim()}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID.trim(),
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY.trim(),
    },
  });

  return r2Client;
}

function getBucketName() {
  return process.env.R2_BUCKET_NAME.trim();
}

/**
 * Upload a Buffer or Readable stream to Cloudflare R2.
 * @param {string} key Object key (e.g., "Clients/CIB/Maintenance/ORD-1/M-01/photo.jpg")
 * @param {Buffer | Uint8Array | import('node:stream').Readable} body
 * @param {string} [contentType='application/octet-stream']
 */
export async function uploadToR2(key, body, contentType = 'application/octet-stream') {
  const client = getR2Client();
  const normalizedKey = key.replace(/^\/+/, '');
  await client.send(new PutObjectCommand({
    Bucket: getBucketName(),
    Key: normalizedKey,
    Body: body,
    ContentType: contentType,
  }));

  const publicBase = process.env.R2_PUBLIC_URL?.trim()?.replace(/\/+$/, '');
  return {
    key: normalizedKey,
    url: publicBase ? `${publicBase}/${normalizedKey}` : null,
  };
}

/**
 * Download an object stream from Cloudflare R2.
 * @param {string} key
 */
export async function getFromR2(key) {
  const client = getR2Client();
  const normalizedKey = key.replace(/^\/+/, '');
  return client.send(new GetObjectCommand({
    Bucket: getBucketName(),
    Key: normalizedKey,
  }));
}

/**
 * Check if an object exists in Cloudflare R2.
 * @param {string} key
 */
export async function existsInR2(key) {
  const client = getR2Client();
  const normalizedKey = key.replace(/^\/+/, '');
  try {
    await client.send(new HeadObjectCommand({
      Bucket: getBucketName(),
      Key: normalizedKey,
    }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Delete an object from Cloudflare R2.
 * @param {string} key
 */
export async function deleteFromR2(key) {
  const client = getR2Client();
  const normalizedKey = key.replace(/^\/+/, '');
  await client.send(new DeleteObjectCommand({
    Bucket: getBucketName(),
    Key: normalizedKey,
  }));
}

/**
 * Generate a temporary presigned URL for direct download/preview.
 * @param {string} key
 * @param {number} [expiresInSeconds=900]
 */
export async function getR2SignedUrl(key, expiresInSeconds = 900) {
  const client = getR2Client();
  const normalizedKey = key.replace(/^\/+/, '');
  return getSignedUrl(
    client,
    new GetObjectCommand({
      Bucket: getBucketName(),
      Key: normalizedKey,
    }),
    { expiresIn: expiresInSeconds },
  );
}
