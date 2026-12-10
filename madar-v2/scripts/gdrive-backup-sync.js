import 'dotenv/config';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  getDriveClient,
  isGDriveConfigured,
  normalizeGDrivePath,
  uploadToGDrive,
} from '../server/modules/gdrive-storage.js';

/**
 * MADAR V2 — Google Drive Backup Sync
 *
 * Runs on the Ubuntu host (cron/PM2) as a backup-only receiver:
 *   node scripts/gdrive-backup-sync.js
 *     Pulls every file under GOOGLE_DRIVE_FOLDER_ID into LOCAL_BACKUP_SYNC_DIR
 *     (default ./Backups/gdrive-sync), skipping files that are already current.
 *
 *   node scripts/gdrive-backup-sync.js --upload ./Backups/neon-snapshot.json.gz
 *     Pushes one local file into Google Drive. Default remote path is
 *     Backups/<file name>; override with --remote <path>.
 *
 * Credentials (checked by gdrive-storage.js):
 *   - OAuth2: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN
 *   - Service account fallback: GOOGLE_SERVICE_ACCOUNT_JSON or
 *     GOOGLE_SERVICE_ACCOUNT_JSON_PATH (Shared Drives only; personal service
 *     accounts have no storage quota).
 *
 * Optional:
 *   GOOGLE_DRIVE_FOLDER_ID (required)
 *   LOCAL_BACKUP_SYNC_DIR (default ./Backups/gdrive-sync)
 */

function parseArgs(argv) {
  const options = {
    upload: null,
    remote: null,
    folderId: process.env.GOOGLE_DRIVE_FOLDER_ID?.trim() || '',
    destination: resolve(process.env.LOCAL_BACKUP_SYNC_DIR?.trim() || './Backups/gdrive-sync'),
    dryRun: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--upload') options.upload = argv[++index];
    else if (arg === '--remote') options.remote = argv[++index];
    else if (arg === '--folder') options.folderId = argv[++index];
    else if (arg === '--dest') options.destination = resolve(argv[++index]);
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node scripts/gdrive-backup-sync.js [options]

  --upload <file>   Upload one local file to Google Drive instead of pulling.
  --remote <path>   Remote storage path for --upload (default Backups/<name>).
  --folder <id>     Override GOOGLE_DRIVE_FOLDER_ID.
  --dest <dir>      Local destination for pulls (default LOCAL_BACKUP_SYNC_DIR).
  --dry-run         List what would be uploaded/downloaded without writing.`);
      process.exit(0);
    }
  }
  return options;
}

function safeLocalName(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+$/, '_');
}

async function listFolderEntries(drive, folderId) {
  const items = [];
  let pageToken;
  do {
    const response = await drive.files.list({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime)',
      pageSize: 1000,
      pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    if (response.data.files?.length) items.push(...response.data.files);
    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);
  return items;
}

async function downloadFile(drive, file, targetDir, stats, dryRun) {
  const destination = join(targetDir, safeLocalName(file.name));
  await mkdir(dirname(destination), { recursive: true });

  try {
    const local = await stat(destination);
    const remoteTime = file.modifiedTime ? Date.parse(file.modifiedTime) : 0;
    const remoteSize = file.size ? Number(file.size) : null;
    if (local.mtimeMs >= remoteTime && (remoteSize === null || local.size === remoteSize)) {
      stats.skipped += 1;
      return;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  if (dryRun) {
    console.log(`[dry-run] download ${file.name} -> ${destination}`);
    stats.downloaded += 1;
    return;
  }

  const partial = `${destination}.part`;
  try {
    const res = await drive.files.get(
      { fileId: file.id, alt: 'media', supportsAllDrives: true },
      { responseType: 'stream' },
    );
    await pipeline(res.data, createWriteStream(partial));
    await rename(partial, destination);
    stats.downloaded += 1;
  } catch (error) {
    await rm(partial, { force: true }).catch(() => {});
    throw error;
  }
}

async function syncFolderRecursive(drive, folderId, localDir, stats, dryRun) {
  await mkdir(localDir, { recursive: true });
  const entries = await listFolderEntries(drive, folderId);
  for (const entry of entries) {
    if (entry.mimeType === 'application/vnd.google-apps.folder') {
      await syncFolderRecursive(
        drive,
        entry.id,
        join(localDir, safeLocalName(entry.name)),
        stats,
        dryRun,
      );
    } else if (!entry.mimeType?.startsWith('application/vnd.google-apps.')) {
      await downloadFile(drive, entry, localDir, stats, dryRun);
    }
  }
}

async function main() {
  if (!isGDriveConfigured()) {
    throw new Error(
      'Google Drive is not configured. Set GOOGLE_DRIVE_FOLDER_ID plus GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET/GOOGLE_REFRESH_TOKEN (or service account variables).',
    );
  }

  const options = parseArgs(process.argv.slice(2));

  if (options.upload) {
    const localFile = resolve(options.upload);
    const metadata = await stat(localFile);
    if (!metadata.isFile()) throw new Error(`Not a regular file: ${localFile}`);
    const remotePath = normalizeGDrivePath(
      options.remote?.trim() || `Backups/${basename(localFile)}`,
    );
    if (options.dryRun) {
      console.log(`[dry-run] upload ${localFile} -> ${remotePath} (${metadata.size} bytes)`);
      return;
    }
    const uploaded = await uploadToGDrive(remotePath, {
      stream: createReadStream(localFile),
      size: metadata.size,
    });
    console.log(`[GDrive Backup Sync] Uploaded ${localFile} -> ${remotePath} (${uploaded.id}).`);
    return;
  }

  if (!options.folderId) throw new Error('GOOGLE_DRIVE_FOLDER_ID (or --folder) is required.');
  const drive = getDriveClient();
  const stats = { downloaded: 0, skipped: 0 };
  console.log(`[GDrive Backup Sync] Pulling folder ${options.folderId} -> ${options.destination}`);
  await syncFolderRecursive(drive, options.folderId, options.destination, stats, options.dryRun);
  console.log(
    `[GDrive Backup Sync] Done. Downloaded: ${stats.downloaded}, skipped (up-to-date): ${stats.skipped}.`,
  );
}

main().catch((error) => {
  console.error('[GDrive Backup Sync] Failed:', error.message);
  process.exitCode = 1;
});
