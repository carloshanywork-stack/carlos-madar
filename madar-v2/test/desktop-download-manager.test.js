import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import downloadUtils from '../desktop-app/download-utils.cjs';

const { buildSaveDialogOptions, downloadFileKind, reserveDownloadPath, sanitizeDownloadFilename } = downloadUtils;

test('download names preserve the server file type and sanitize unsafe Windows names', () => {
  assert.equal(sanitizeDownloadFilename('folder\\reports\\orders.zip'), 'orders.zip');
  assert.equal(sanitizeDownloadFilename('../../statement.pdf'), 'statement.pdf');
  assert.equal(sanitizeDownloadFilename('machine: 1300.pdf'), 'machine_ 1300.pdf');
  assert.equal(sanitizeDownloadFilename('CON.zip'), '_CON.zip');
  assert.equal(downloadFileKind('مندوب 2.apk'), 'تطبيق المندوب (APK)');
  assert.equal(downloadFileKind('صور الماكينة.zip'), 'ملف ZIP');
  assert.equal(downloadFileKind('تقرير.pdf'), 'ملف PDF');
  assert.equal(downloadFileKind('بيانات.csv'), 'ملف');
});

test('download reservations avoid overwriting existing and concurrent files while keeping extensions', () => {
  const directory = mkdtempSync(join(tmpdir(), 'madar-downloads-'));
  const reservations = new Set();
  const existing = new Set([join(directory, 'bundle.zip')]);
  try {
    const first = reserveDownloadPath(directory, 'bundle.zip', {
      exists: (path) => existing.has(path), reservations,
    });
    const second = reserveDownloadPath(directory, 'bundle.zip', {
      exists: (path) => existing.has(path), reservations,
    });
    assert.equal(first.filename, 'bundle (1).zip');
    assert.equal(second.filename, 'bundle (2).zip');
    assert.ok(reservations.has(first.path.toLowerCase()));
    first.release();
    const reused = reserveDownloadPath(directory, 'bundle.zip', {
      exists: (path) => existing.has(path), reservations,
    });
    assert.equal(reused.filename, 'bundle (1).zip');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('save dialog options prompt in File Explorer with sanitized name and type filters', () => {
  const zipOptions = buildSaveDialogOptions('/tmp/downloads', 'folder\\orders: 1300.zip');
  assert.equal(zipOptions.defaultPath, join('/tmp/downloads', 'orders_ 1300.zip'));
  assert.deepEqual(zipOptions.filters, [
    { name: 'ملف ZIP', extensions: ['zip'] },
    { name: 'كل الملفات', extensions: ['*'] },
  ]);
  assert.ok(zipOptions.properties.includes('showOverwriteConfirmation'));

  const excelOptions = buildSaveDialogOptions('/tmp/downloads', 'تقرير.xlsx');
  assert.deepEqual(excelOptions.filters, [
    { name: 'ملف XLSX', extensions: ['xlsx'] },
    { name: 'كل الملفات', extensions: ['*'] },
  ]);

  const plainOptions = buildSaveDialogOptions('/tmp/downloads', 'README');
  assert.deepEqual(plainOptions.filters, [
    { name: 'كل الملفات', extensions: ['*'] },
  ]);
});
