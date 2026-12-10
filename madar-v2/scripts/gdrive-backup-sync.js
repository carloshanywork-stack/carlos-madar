import 'dotenv/config';
import { google } from 'googleapis';
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * MADAR V2 — Google Drive Backup Sync Script (Ubuntu Backup-Only Receiver)
 *
 * Intended to run on the Ubuntu server (via cron or PM2) after cloud cutover:
 * - Pulls new/updated files from the configured Google Drive folder into LOCAL_BACKUP_SYNC_DIR.
 * - Can also be invoked with `--upload <local-file>` to push a Neon dump/archive to Google Drive.
 *
 * Required environment variables:
 * - GOOGLE_DRIVE_FOLDER_ID
 * - GOOGLE_SERVICE_ACCOUNT_JSON_PATH (or GOOGLE_SERVICE_ACCOUNT_JSON inline)
 * - LOCAL_BACKUP_SYNC_DIR (defaults to ./Backups/gdrive-sync)
 */

function loadServiceAccountCredentials() {
  const inline = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim();
  if (inline) {
    return JSON.parse(inline);
  }

  const keyPath = process.env.GOOGLE_SERVICE_ACCOUNT_JSON_PATH?.trim();
  if (!keyPath) {
    throw new Error('Set GOOGLE_SERVICE_ACCOUNT_JSON_PATH or GOOGLE_SERVICE_ACCOUNT_JSON.');
  }

  const resolvedPath = resolve(keyPath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`Google Service Account key file not found at: ${resolvedPath}`);
  }
  return JSON.parse(readFileSync(resolvedPath, 'utf8'));
}

function createDriveClient() {
  const credentials = loadServiceAccountCredentials();
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/drive'],
  });
  return google.drive({ version: 'v3', auth });
}

async function listFolderEntries(drive, folderId) {
  const items = [];
  let pageToken = undefined;
  do {
    const response = await drive.files.list({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken, files(id, name, mimeType, size, modifiedTime)',
      pageSize: 100,
      pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });
    if (response.data.files) {
      items.push(...response.data.files);
    }
    pageToken = response.data.nextPageToken || undefined;
  } while (pageToken);

  return items;
}

async function downloadFile(drive, file, targetDir) {
  const safeName = file.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  const destination = join(targetDir, safeName);
  mkdirSync(dirname(destination), { recursive: true });

  if (existsSync(destination)) {
    const localStats = statSync(destination);
    const remoteTime = file.modifiedTime ? Date.parse(file.modifiedTime) : 0;
    const remoteSize = file.size ? Number(file.size) : null;
    if (localStats.mtimeMs >= remoteTime && (remoteSize === null || localStats.size === remoteSize)) {
      return { action: 'skipped', path: destination };
    }
  }

  const res = await drive.files.get(
    { fileId: file.id, alt: 'media', supportsAllDrives: true },
    { responseType: 'stream' },
  );
  await pipeline(res.data, createWriteStream(destination));
  return { action: 'downloaded', path: destination };
}

async function syncFolderRecursive(drive, folderId, localDir, stats = { downloaded: 0, skipped: 0 }) {
  mkdirSync(localDir, { recursive: true });
  const entries = await listFolderEntries(drive, folderId);

  for (const entry of entries) {
    if (entry.mimeType === 'application/vnd.google-apps.folder') {
      const subDir = join(localDir, entry.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_'));
      await syncFolderRecursive(drive, entry.id, subDir, stats);
    } else if (!entry.mimeType?.startsWith('application/vnd.google-apps.')) {
      const result = await downloadFile(drive, entry, localDir);
      if (result.action === 'downloaded') stats.downloaded += 1;
      else stats.skipped += 1;
    }
  }
  return stats;
}

async function main() {
  const folderId = process.env.GOOGLE_DRIVE_FOLDER_ID?.trim();
  if (!folderId) {
    throw new Error('GOOGLE_DRIVE_FOLDER_ID is required.');
  }

  const localBackupDir = resolve(process.env.LOCAL_BACKUP_SYNC_DIR?.trim() || './Backups/gdrive-sync');
  const drive = createDriveClient();

  console.log(`[GDrive Backup Sync] Pulling from folder ${folderId} -> ${localBackupDir}`);
  const summary = await syncFolderRecursive(drive, folderId, localBackupDir);
  console.log(`[GDrive Backup Sync] Done. Downloaded: ${summary.downloaded}, Skipped (up-to-date): ${summary.skipped}`);
}

main().catch((error) => {
  console.error('[GDrive Backup Sync] Failed:', error.message);
  process.exitCode = 1;
});
