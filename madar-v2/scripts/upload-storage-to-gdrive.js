import 'dotenv/config';
import { createReadStream } from 'node:fs';
import { lstat, readdir, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  existsInGDrive,
  gdriveMimeTypeForPath,
  isGDriveConfigured,
  uploadToGDrive,
} from '../server/modules/gdrive-storage.js';

/**
 * MADAR V2 — one-time upload of the existing local `storage/` tree to Google
 * Drive at cutover.
 *
 * Usage (run from `madar-v2/` on the Ubuntu host):
 *
 *   node scripts/upload-storage-to-gdrive.js                 # upload everything new
 *   node scripts/upload-storage-to-gdrive.js --dry-run       # list what would upload
 *   node scripts/upload-storage-to-gdrive.js --overwrite     # re-upload changed files
 *   node scripts/upload-storage-to-gdrive.js --source ../storage --limit 100
 *
 * Skips files that already exist in Drive unless --overwrite is passed.
 * Never deletes anything locally.
 */

const EXCLUDED_DIRECTORIES = new Set(['.incoming', 'node_modules']);
const EXCLUDED_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

function parseArgs(argv) {
  const options = {
    source: null,
    dryRun: false,
    overwrite: false,
    concurrency: 4,
    limit: Number.POSITIVE_INFINITY,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--source') options.source = resolve(argv[++index]);
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--overwrite') options.overwrite = true;
    else if (arg === '--concurrency') options.concurrency = Math.max(1, Number(argv[++index]) || 4);
    else if (arg === '--limit') options.limit = Math.max(1, Number(argv[++index]) || Number.POSITIVE_INFINITY);
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node scripts/upload-storage-to-gdrive.js [options]

  --source <dir>       Local storage root (default MADAR_V2_STORAGE_ROOT / repo storage).
  --dry-run            List files without uploading.
  --overwrite          Re-upload files that already exist in Google Drive.
  --concurrency <n>    Parallel uploads (default 4).
  --limit <n>          Stop after n files (useful for a smoke test).`);
      process.exit(0);
    }
  }
  return options;
}

async function walk(directory, root, files) {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (EXCLUDED_DIRECTORIES.has(entry.name)) continue;
    const absolute = join(directory, entry.name);
    const metadata = await lstat(absolute);
    if (metadata.isSymbolicLink()) {
      console.warn(`[skip] symbolic link: ${absolute}`);
      continue;
    }
    if (metadata.isDirectory()) {
      await walk(absolute, root, files);
      continue;
    }
    if (!metadata.isFile() || EXCLUDED_FILES.has(entry.name)) continue;
    const relativePath = relative(root, absolute).split(sep).join('/');
    files.push({ absolute, relativePath, size: metadata.size });
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

async function main() {
  if (!isGDriveConfigured()) {
    throw new Error(
      'Google Drive is not configured. Set GOOGLE_DRIVE_FOLDER_ID and OAuth2 credentials (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN).',
    );
  }

  const options = parseArgs(process.argv.slice(2));
  const scriptDirectory = fileURLToPath(new URL('.', import.meta.url));
  const madarRoot = resolve(scriptDirectory, '..');
  const envStorageRoot = process.env.MADAR_V2_STORAGE_ROOT?.trim();
  const defaultSource = envStorageRoot
    ? resolve(madarRoot, envStorageRoot)
    : resolve(scriptDirectory, '..', '..', 'storage');
  const source = options.source || defaultSource;

  const sourceMetadata = await stat(source);
  if (!sourceMetadata.isDirectory()) {
    throw new Error(`Storage source is not a directory: ${source}`);
  }

  console.log(`[storage→gdrive] Source: ${source}`);
  console.log(`[storage→gdrive] Mode: ${options.dryRun ? 'dry-run' : 'upload'}${options.overwrite ? ' (overwrite)' : ''}`);

  const files = [];
  await walk(source, source, files);
  console.log(`[storage→gdrive] Found ${files.length} files.`);

  const selected = files.slice(0, options.limit);
  let uploaded = 0;
  let skipped = 0;
  let failed = 0;
  let bytes = 0;

  await mapWithConcurrency(selected, options.concurrency, async (file, index) => {
    const label = `[${index + 1}/${selected.length}] ${file.relativePath}`;
    try {
      if (!options.overwrite) {
        const alreadyThere = await existsInGDrive(file.relativePath);
        if (alreadyThere) {
          skipped += 1;
          console.log(`[skip] ${label}`);
          return;
        }
      }
      if (options.dryRun) {
        uploaded += 1;
        bytes += file.size;
        console.log(`[dry-run] ${label} (${file.size} bytes)`);
        return;
      }
      await uploadToGDrive(
        file.relativePath,
        { stream: createReadStream(file.absolute), size: file.size },
        gdriveMimeTypeForPath(file.relativePath),
      );
      uploaded += 1;
      bytes += file.size;
      if (uploaded % 25 === 0) console.log(`[progress] ${uploaded} uploaded, ${skipped} skipped, ${failed} failed`);
    } catch (error) {
      failed += 1;
      console.error(`[failed] ${label}: ${error.message}`);
    }
  });

  console.log(
    `[storage→gdrive] Done. Uploaded: ${uploaded}, skipped: ${skipped}, failed: ${failed}, bytes: ${bytes}.`,
  );
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error('[storage→gdrive] Failed:', error.message);
  process.exitCode = 1;
});
