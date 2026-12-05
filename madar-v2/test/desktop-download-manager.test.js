import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import downloadUtils from '../desktop-app/download-utils.cjs';

const { downloadFileKind, reserveDownloadPath, sanitizeDownloadFilename } = downloadUtils;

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
