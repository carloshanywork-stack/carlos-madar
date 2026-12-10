import { createHash } from 'node:crypto';
import { HttpError } from '../http.js';
import {
  downloadFromGDrive,
  getGDriveFileMetadata,
  isGDriveConfigured,
  uploadToGDrive,
} from '../gdrive-storage.js';

const RELEASES = Object.freeze({
  rep: 'madar-rep-release.apk',
  system: 'madar-manager-release.apk',
});
const RELEASE_FOLDER = 'ApplicationReleases';

export function neonReleaseArtifactPath(target = 'rep', { versionCode = null, sha256 = null } = {}) {
  const name = RELEASES[target];
  if (!name) throw new HttpError(400, 'target must be rep or system.');
  if (versionCode === null && sha256 === null) return `${RELEASE_FOLDER}/${name}`;
  if (!Number.isSafeInteger(versionCode) || versionCode < 1 || !/^[0-9a-f]{64}$/i.test(String(sha256 ?? ''))) {
    throw new HttpError(400, 'Invalid versioned APK artifact identity.');
  }
  return `${RELEASE_FOLDER}/${target}/v${versionCode}/${String(sha256).toLowerCase().slice(0, 16)}/${name}`;
}

function validateArtifactPath(target, path) {
  const fileName = RELEASES[target];
  if (!fileName) throw new HttpError(400, 'target must be rep or system.');
  const stablePath = `${RELEASE_FOLDER}/${fileName}`;
  const versionedPath = new RegExp(`^${RELEASE_FOLDER}/${target}/v[1-9][0-9]*/[a-f0-9]{16}/${fileName.replaceAll('.', '\\.')}$`);
  if (path !== stablePath && !versionedPath.test(String(path ?? ''))) {
    throw new HttpError(409, 'The registered cloud APK path is invalid.');
  }
  return path;
}

export function verifyNeonReleaseBundle(apkBytesValue, manifestBytesValue, expectedSigner = process.env.MADAR_REP_SIGNER_CERT_SHA256) {
  const apkBytes = Buffer.isBuffer(apkBytesValue) ? apkBytesValue : Buffer.from(apkBytesValue ?? []);
  let manifest;
  try {
    manifest = JSON.parse(Buffer.isBuffer(manifestBytesValue)
      ? manifestBytesValue.toString('utf8')
      : String(manifestBytesValue ?? ''));
  } catch {
    throw new HttpError(409, 'Release build metadata is invalid.');
  }
  const apkSha256 = createHash('sha256').update(apkBytes).digest('hex');
  if (manifest?.buildType !== 'release' || manifest.sourceTreeDirty !== false
      || !Number.isSafeInteger(manifest.versionCode) || manifest.versionCode < 1
      || typeof manifest.versionName !== 'string' || !manifest.versionName.trim() || manifest.versionName.length > 40
      || !/^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(manifest.sourceRevision ?? '')
      || !Number.isFinite(Date.parse(manifest.builtAt ?? ''))
      || !/^[0-9a-f]{64}$/i.test(manifest.apkSha256 ?? '') || manifest.apkSha256.toLowerCase() !== apkSha256
      || !/^[0-9a-f]{64}$/i.test(manifest.signerCertificateSha256 ?? '')) {
    throw new HttpError(409, 'Release metadata does not match a clean, signed APK.');
  }
  if (!/^[0-9a-f]{64}$/.test(String(expectedSigner ?? '').toLowerCase())) {
    throw new HttpError(503, 'Configure the approved release signer fingerprint before distributing releases.');
  }
  if (manifest.signerCertificateSha256.toLowerCase() !== String(expectedSigner).toLowerCase()) {
    throw new HttpError(409, 'This APK was not signed by the configured approved release key.');
  }
  return { manifest, apkSha256, apkBytes };
}

/** Copy a locally built, already authenticated release into the durable cloud artifact store. */
export async function uploadNeonReleaseArtifact({ target = 'rep', apkBytes, manifest }, storage = {}) {
  if (!isGDriveConfigured() && !storage.upload) {
    throw new HttpError(503, 'Google Drive must be configured before publishing a cloud APK release.');
  }
  const bundle = verifyNeonReleaseBundle(apkBytes, Buffer.from(JSON.stringify(manifest)));
  const path = neonReleaseArtifactPath(target, { versionCode: bundle.manifest.versionCode, sha256: bundle.apkSha256 });
  const put = storage.upload ?? uploadToGDrive;
  const manifestPath = `${path}.manifest.json`;
  await put(path, bundle.apkBytes, 'application/vnd.android.package-archive');
  await put(manifestPath, Buffer.from(JSON.stringify(bundle.manifest)), 'application/json');
  return { artifactPath: path, apkSha256: bundle.apkSha256, size: bundle.apkBytes.length };
}

/** Load and authenticate cloud bytes before a status or download response is sent. */
export async function readNeonReleaseArtifact(target = 'rep', storagePath = null, storage = {}) {
  const path = validateArtifactPath(target, storagePath ?? neonReleaseArtifactPath(target));
  const get = storage.download ?? downloadFromGDrive;
  const getMetadata = storage.metadata ?? getGDriveFileMetadata;
  const [apk, manifestFile, metadata] = await Promise.all([
    get(path),
    get(`${path}.manifest.json`),
    getMetadata(path),
  ]);
  const bundle = verifyNeonReleaseBundle(apk?.buffer, manifestFile?.buffer);
  const identity = new RegExp(`^${RELEASE_FOLDER}/${target}/v([1-9][0-9]*)/([a-f0-9]{16})/`)
    .exec(path);
  if (identity && (Number(identity[1]) !== bundle.manifest.versionCode
      || identity[2] !== bundle.apkSha256.slice(0, 16))) {
    throw new HttpError(409, 'The cloud APK path does not match its verified release identity.');
  }
  if (metadata?.size !== undefined && Number(metadata.size) !== bundle.apkBytes.length) {
    throw new HttpError(409, 'The cloud APK size does not match the verified artifact.');
  }
  return {
    ...bundle,
    artifactPath: path,
    size: Number(metadata?.size ?? apk?.size ?? bundle.apkBytes.length),
    modifiedAt: metadata?.modifiedTime ?? null,
  };
}
