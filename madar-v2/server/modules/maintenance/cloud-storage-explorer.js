import { extname } from 'node:path';
import { getGDriveFileMetadata, listGDriveFolder } from '../gdrive-storage.js';
import { HttpError } from '../http.js';

const FOLDER_MIME = 'application/vnd.google-apps.folder';
const PHOTO_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png']);

export async function listCloudStorageDirectories(storagePath, {
  listFolder = listGDriveFolder,
  getMetadata = getGDriveFileMetadata,
  concurrency = 8,
} = {}) {
  const normalizedPath = String(storagePath ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (normalizedPath !== 'Areas' && !normalizedPath.startsWith('Areas/')) {
    throw new HttpError(400, 'Cloud storage explorer is limited to the Areas folder.');
  }
  if (normalizedPath !== 'Areas') {
    const current = await getMetadata(normalizedPath);
    if (!current) throw new HttpError(404, 'Storage folder was not found.');
    if (current.mimeType !== FOLDER_MIME) throw new HttpError(403, 'Storage path is not a folder.');
  }

  const entries = await listFolder(normalizedPath);
  const folders = entries.filter((entry) => entry.mimeType === FOLDER_MIME && !entry.name.startsWith('.'));
  const result = new Array(folders.length);
  let index = 0;
  async function worker() {
    while (true) {
      const currentIndex = index;
      index += 1;
      if (currentIndex >= folders.length) return;
      const folder = folders[currentIndex];
      const children = await listFolder(`${normalizedPath}/${folder.name}`);
      const visibleChildren = children.filter((entry) => !entry.name.startsWith('.'));
      result[currentIndex] = {
        name: folder.name,
        hasSubfolders: visibleChildren.some((entry) => entry.mimeType === FOLDER_MIME),
        photoCount: visibleChildren.filter((entry) => entry.mimeType !== FOLDER_MIME
          && PHOTO_EXTENSIONS.has(extname(entry.name).toLowerCase())).length,
      };
    }
  }
  const workerCount = Math.min(Math.max(1, Number(concurrency) || 1), folders.length || 1);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return result.sort((left, right) => left.name.localeCompare(right.name, 'ar'));
}
