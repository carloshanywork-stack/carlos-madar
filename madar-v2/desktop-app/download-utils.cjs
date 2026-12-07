const { basename, extname, join, parse } = require('node:path');

const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

function sanitizeDownloadFilename(input) {
  let filename = basename(String(input ?? '').replaceAll('\\', '/')).trim();
  filename = filename.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/[ .]+$/g, '').trim();
  if (!filename || filename === '.' || filename === '..') filename = 'madar-download';
  if (WINDOWS_DEVICE_NAME.test(filename)) filename = `_${filename}`;
  if (filename.length > 220) {
    const extension = extname(filename);
    const stem = parse(filename).name;
    filename = `${stem.slice(0, Math.max(1, 220 - extension.length))}${extension}`;
  }
  return filename;
}

function downloadFileKind(filename) {
  const extension = extname(String(filename ?? '')).toLowerCase();
  if (extension === '.apk') return 'تطبيق المندوب (APK)';
  if (extension === '.zip') return 'ملف ZIP';
  if (extension === '.pdf') return 'ملف PDF';
  return 'ملف';
}

function reserveDownloadPath(directory, inputFilename, { exists = () => false, reservations = new Set() } = {}) {
  const filename = sanitizeDownloadFilename(inputFilename);
  const extension = extname(filename);
  const stem = extension ? filename.slice(0, -extension.length) : filename;
  let suffix = 0;
  let candidate;
  do {
    const nextFilename = `${stem}${suffix ? ` (${suffix})` : ''}${extension}`;
    candidate = join(directory, nextFilename);
    suffix += 1;
  } while (exists(candidate) || reservations.has(candidate.toLowerCase()));
  reservations.add(candidate.toLowerCase());
  return {
    filename: candidate.split(/[\\/]/).pop(),
    path: candidate,
    release: () => reservations.delete(candidate.toLowerCase()),
  };
}

function buildSaveDialogOptions(directory, inputFilename) {
  const filename = sanitizeDownloadFilename(inputFilename);
  const extension = extname(filename).slice(1).toLowerCase();
  const kind = downloadFileKind(filename);
  const filters = [];
  if (extension) {
    const filterName = kind !== 'ملف' ? kind : `ملف ${extension.toUpperCase()}`;
    filters.push({ name: filterName, extensions: [extension] });
  }
  filters.push({ name: 'كل الملفات', extensions: ['*'] });

  return {
    title: 'اختر مكان حفظ الملف - MADAR',
    defaultPath: directory ? join(directory, filename) : filename,
    buttonLabel: 'حفظ',
    filters,
    properties: ['showOverwriteConfirmation'],
  };
}

module.exports = { buildSaveDialogOptions, downloadFileKind, reserveDownloadPath, sanitizeDownloadFilename };
