import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, positiveId } from '../http.js';

function view(row) {
  return { id: Number(row.id), versionCode: Number(row.version_code), versionName: row.version_name,
    sourceRevision: row.source_revision, sourceTreeDirty: Boolean(row.source_tree_dirty),
    apkSha256: row.apk_sha256, signerCertificateSha256: row.signer_certificate_sha256,
    status: row.status, publishedAt: toIsoString(row.published_at), notes: row.notes,
    artifactPath: row.artifact_path };
}

export async function listReleaseHistoryNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(`SELECT id,version_code,version_name,source_revision,source_tree_dirty,apk_sha256,
      signer_certificate_sha256,status,published_at,notes,artifact_path
    FROM apk_releases ORDER BY version_code DESC,id DESC LIMIT 100`);
  return rows.map(view);
}

export async function getLatestAvailableReleaseNeon(artifactName = 'madar-rep-release.apk', executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const suffix = `%/${artifactName}`;
  const row = await executor.queryOne(`SELECT id,version_code,version_name,source_revision,source_tree_dirty,apk_sha256,
      signer_certificate_sha256,status,published_at,notes,artifact_path
    FROM apk_releases WHERE status='available' AND (artifact_path=$1 OR artifact_path LIKE $2)
    ORDER BY version_code DESC,id DESC LIMIT 1`, [artifactName, suffix]);
  return row ? view(row) : null;
}

export async function getLatestReleaseNeon(artifactName = 'madar-rep-release.apk', executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const row = await executor.queryOne(`SELECT id,version_code,version_name,source_revision,source_tree_dirty,apk_sha256,
      signer_certificate_sha256,status,published_at,notes,artifact_path
    FROM apk_releases WHERE artifact_path=$1 OR artifact_path LIKE $2
    ORDER BY version_code DESC,id DESC LIMIT 1`, [artifactName, `%/${artifactName}`]);
  return row ? view(row) : null;
}

export async function getReleaseRegistryEntryNeon(metadata, artifactName = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const pathSuffix = artifactName ? `%/${artifactName}` : null;
  const row = artifactName
    ? await executor.queryOne(`SELECT id,version_code,version_name,apk_sha256,signer_certificate_sha256,status,published_at,artifact_path
      FROM apk_releases WHERE version_code=$1 AND (artifact_path=$2 OR artifact_path LIKE $3 OR artifact_path IS NULL)
      ORDER BY id DESC LIMIT 1`, [metadata.versionCode, artifactName, pathSuffix])
    : await executor.queryOne(`SELECT id,version_code,version_name,apk_sha256,signer_certificate_sha256,status,published_at,artifact_path
      FROM apk_releases WHERE version_code=$1 ORDER BY id DESC LIMIT 1`, [metadata.versionCode]);
  if (!row) return { recorded: false, status: 'unrecorded', versionCode: metadata.versionCode,
    versionName: metadata.versionName, publishedAt: null };
  const matches = String(row.apk_sha256).toLowerCase() === String(metadata.apkSha256).toLowerCase()
    && String(row.signer_certificate_sha256).toLowerCase() === String(metadata.signerCertificateSha256).toLowerCase();
  return { recorded: matches, status: matches ? row.status : 'mismatch', versionCode: Number(row.version_code),
    versionName: row.version_name, publishedAt: toIsoString(row.published_at) };
}

export async function recordVerifiedReleaseNeon({ actorId, notes = null, target = 'rep', manifest, apkSha256, artifactName, artifactPath = null }, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const actor = positiveId(actorId, 'actorId');
  if (!['rep', 'system'].includes(target)) throw new HttpError(400, 'Unsupported release target.');
  const expectedArtifact = target === 'system' ? 'madar-manager-release.apk' : 'madar-rep-release.apk';
  if (artifactName !== expectedArtifact) throw new HttpError(409, 'The release artifact does not match the selected application.');
  const registeredPath = artifactPath ?? artifactName;
  const cloudPathPattern = new RegExp(`^ApplicationReleases/${target}/v${manifest.versionCode}/[a-f0-9]{16}/${expectedArtifact.replaceAll('.', '\\.')}$`);
  if (artifactPath && !cloudPathPattern.test(artifactPath)) {
    throw new HttpError(409, 'The cloud release artifact path does not match its version.');
  }
  return withTransaction(executor, async (tx) => {
    const duplicatePathSuffix = `%/${artifactName}`;
    const existing = await tx.queryOne(`SELECT id FROM apk_releases WHERE version_code=$1
      AND (artifact_path=$2 OR artifact_path LIKE $3 OR artifact_path IS NULL) FOR UPDATE`,
    [manifest.versionCode, artifactName, duplicatePathSuffix]);
    if (existing) throw new HttpError(409, 'This release version code has already been recorded for this application.');
    const inserted = await tx.queryOne(`INSERT INTO apk_releases
      (version_code,version_name,source_revision,source_tree_dirty,apk_sha256,signer_certificate_sha256,
       artifact_path,status,published_by,notes)
      VALUES ($1,$2,$3,0,$4,$5,$6,'available',$7,$8)
      RETURNING id,version_code,version_name,source_revision,source_tree_dirty,apk_sha256,
        signer_certificate_sha256,status,published_at,notes,artifact_path`,
    [manifest.versionCode, manifest.versionName, manifest.sourceRevision, apkSha256,
      manifest.signerCertificateSha256.toLowerCase(), registeredPath, actor, notes]);
    await recordAuditAsync({ tx, actorId: actor, action: target === 'system' ? 'manager_release_published' : 'rep_release_published',
      entityType: 'apk_release', entityId: inserted.id,
      newValues: { version_code: Number(manifest.versionCode), version_name: manifest.versionName,
        source_revision: manifest.sourceRevision, apk_sha256: apkSha256,
        signer_certificate_sha256: manifest.signerCertificateSha256.toLowerCase(), artifact_path: registeredPath, notes } });
    return view(inserted);
  });
}

export async function withdrawReleaseNeon(releaseIdValue, actorId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(releaseIdValue, 'releaseId'); const actor = positiveId(actorId, 'actorId');
  return withTransaction(executor, async (tx) => {
    const current = await tx.queryOne(`SELECT id,status,version_code,version_name FROM apk_releases WHERE id=$1 FOR UPDATE`, [id]);
    if (!current) throw new HttpError(404, 'Release was not found.');
    if (current.status === 'withdrawn') return { id: Number(current.id), status: current.status,
      version_code: Number(current.version_code), version_name: current.version_name };
    await tx.execute("UPDATE apk_releases SET status='withdrawn' WHERE id=$1", [id]);
    await recordAuditAsync({ tx, actorId: actor, action: 'rep_release_withdrawn', entityType: 'apk_release', entityId: id,
      oldValues: { status: current.status }, newValues: { status: 'withdrawn', version_code: Number(current.version_code), version_name: current.version_name } });
    return { id: Number(current.id), status: 'withdrawn', version_code: Number(current.version_code), version_name: current.version_name };
  });
}
