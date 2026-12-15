import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createDiagnosticExportController, createDiagnosticReport } from '../../src/diagnostics/diagnostic-report.mjs';
import { resolveV3Path } from '../../src/safety/boundaries.mjs';

const context = Object.freeze({
  appCode: 'windows',
  appVersion: '3.0.0-rc.0',
  platform: 'win32',
  architecture: 'x64',
  electronVersion: '45.7.0',
  nodeVersion: '22.12.0',
  connection: 'api_shell_only',
  diskFreePercent: 42,
  queueSummary: {
    statuses: { queued: 2, sending: 0, received: 1, pending_admin: 1, conflict: 0, rejected: 0, applied: 5 },
    drafts: 3
  },
  recentSteps: [
    { code: 'app_started', occurredAt: '2026-12-15T09:00:00Z' },
    { code: 'connection_check', occurredAt: '2026-12-15T09:01:00Z' }
  ],
  generatedAt: '2026-12-15T09:02:00Z'
});

const input = Object.freeze({
  screenCode: 'windows_connection',
  errorCode: 'AUTH_NOT_CONFIGURED',
  descriptionCategory: 'connection'
});

test('diagnostic report includes allowlisted device, version, resource, sync and health fields only', () => {
  const report = createDiagnosticReport(input, context, {
    now: () => Date.parse('2026-12-15T09:02:00Z'),
    idFactory: () => '123e4567-e89b-42d3-a456-426614174000'
  });

  assert.equal(report.schema, 'madar-v3-diagnostic-v1');
  assert.equal(report.reportId, '123e4567-e89b-42d3-a456-426614174000');
  assert.deepEqual(report.application, { code: 'windows', version: '3.0.0-rc.0', electronVersion: '45.7.0', nodeVersion: '22.12.0' });
  assert.deepEqual(report.device, { platform: 'win32', architecture: 'x64' });
  assert.deepEqual(report.services, [{ name: 'v3_local_api', state: 'reachable' }]);
  assert.deepEqual(report.resources, { diskFreePercent: 42 });
  assert.deepEqual(report.sync, { connection: 'api_shell_only', pendingOperations: 4, appliedOperations: 5, localDrafts: 3 });
  assert.deepEqual(report.recentSteps.map((step) => step.code), ['app_started', 'connection_check']);
  assert.equal(report.attachmentsIncluded, false);
  assert.equal(report.manuallyExported, true);
  for (const field of ['user', 'coordinates', 'financialValues', 'attachments']) {
    assert.equal(Object.hasOwn(report, field), false, `report unexpectedly contains ${field}`);
  }
});

test('free-text details require review and redact credentials, contact details, coordinates, amounts, and paths', () => {
  const description = 'العطل عند https://private.example/path; mail user@example.test; token=secret123; coordinates 30.0444,31.2357; phone 01012345678; amount 1200 EGP; path C:\\Users\\Carlos\\work\\file.db';
  assert.throws(() => createDiagnosticReport({ ...input, description }, context), /reviewed/);
  const report = createDiagnosticReport({ ...input, description, descriptionReviewed: true }, context);
  const serialized = JSON.stringify(report);
  for (const sentinel of ['private.example', 'user@example.test', 'secret123', '30.0444', '31.2357', '01012345678', '1200 EGP', 'C:\\Users\\Carlos']) {
    assert.equal(serialized.includes(sentinel), false, `sensitive value remained: ${sentinel}`);
  }
  assert.equal(report.incident.descriptionReviewed, true);
  assert.match(report.incident.description, /محذوف/);
});

test('diagnostic inputs reject unknown fields, screenshots, invalid counts, and free-form history', () => {
  assert.throws(() => createDiagnosticReport({ ...input, accessToken: 'secret' }, context), /unsupported fields/);
  assert.throws(() => createDiagnosticReport({ ...input, screenshot: 'data:image/png;base64,private' }, context), /unsupported fields/);
  assert.throws(() => createDiagnosticReport(input, {
    ...context,
    queueSummary: { ...context.queueSummary, statuses: { ...context.queueSummary.statuses, queued: -1 } }
  }), /queue.queued is invalid/);
  assert.throws(() => createDiagnosticReport(input, {
    ...context,
    recentSteps: [{ code: 'login_attempt', details: 'secret' }]
  }), /unsupported fields/);
  assert.throws(() => createDiagnosticReport(input, {
    ...context,
    queueSummary: { ...context.queueSummary, user: 'private' }
  }), /queue summary is invalid/);
});

test('diagnostic export requires a one-time preview and writes only after the user picks a JSON path', async () => {
  const writes = [];
  const requestedNames = [];
  const targetPath = resolve('MADAR-V3-diagnostic-test.json');
  const controller = createDiagnosticExportController({
    contextProvider: () => context,
    showSaveDialog: async (suggestedFileName) => {
      requestedNames.push(suggestedFileName);
      return { canceled: false, filePath: targetPath };
    },
    writeReport: async (filePath, contents) => writes.push({ filePath, contents }),
    now: () => Date.parse('2026-12-15T09:03:00Z'),
    tokenFactory: () => '123e4567-e89b-42d3-a456-426614174001'
  });

  assert.deepEqual(await controller.save('missing'), { status: 'error', code: 'DIAGNOSTIC_PREVIEW_EXPIRED' });
  const preview = await controller.preview(input);
  assert.equal(preview.report.incident.errorCode, 'AUTH_NOT_CONFIGURED');
  const saved = await controller.save(preview.token);
  assert.deepEqual(saved, {
    status: 'saved', fileName: 'MADAR-V3-diagnostic-test.json',
    bytes: Buffer.byteLength(writes[0].contents)
  });
  assert.equal(requestedNames.length, 1);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].filePath, targetPath);
  assert.equal(JSON.parse(writes[0].contents).manuallyExported, true);
  assert.deepEqual(await controller.save(preview.token), { status: 'error', code: 'DIAGNOSTIC_PREVIEW_EXPIRED' });
});

test('cancelled, invalid, expired, and existing-file exports do not claim a saved report', async () => {
  let now = Date.parse('2026-12-15T09:03:00Z');
  let dialogResult = { canceled: true };
  let writeError = null;
  let writes = 0;
  const controller = createDiagnosticExportController({
    contextProvider: () => context,
    showSaveDialog: async () => dialogResult,
    writeReport: async () => { writes += 1; if (writeError) throw writeError; },
    now: () => now,
    tokenFactory: () => '123e4567-e89b-42d3-a456-426614174002',
    previewTtlMs: 1000
  });

  const canceledPreview = await controller.preview(input);
  assert.deepEqual(await controller.save(canceledPreview.token), { status: 'canceled' });
  dialogResult = { canceled: false, filePath: 'relative.json' };
  assert.deepEqual(await controller.save(canceledPreview.token), { status: 'error', code: 'DIAGNOSTIC_PATH_INVALID' });
  dialogResult = { canceled: false, filePath: resolve('existing.json') };
  writeError = Object.assign(new Error('already exists'), { code: 'EEXIST' });
  assert.deepEqual(await controller.save(canceledPreview.token), { status: 'error', code: 'DIAGNOSTIC_FILE_EXISTS' });
  assert.equal(writes, 1);

  const expiredPreview = await controller.preview(input);
  now += 1001;
  assert.deepEqual(await controller.save(expiredPreview.token), { status: 'error', code: 'DIAGNOSTIC_PREVIEW_EXPIRED' });
});

test('diagnostic export writes only inside a temporary V3 profile and refuses to overwrite an existing file', async () => {
  const localData = resolveV3Path('.local-data');
  await mkdir(localData, { recursive: true });
  const temporaryRoot = await mkdtemp(join(localData, 'diagnostic-export-'));
  const filePath = join(temporaryRoot, 'report.json');
  let tokenSequence = 1;
  const controller = createDiagnosticExportController({
    contextProvider: () => context,
    showSaveDialog: async () => ({ canceled: false, filePath }),
    writeReport: (target, contents) => writeFile(target, contents, { flag: 'wx', mode: 0o600 }),
    now: () => Date.parse('2026-12-15T09:03:00Z'),
    tokenFactory: () => `123e4567-e89b-42d3-a456-426614174${String(tokenSequence++).padStart(3, '0')}`
  });

  try {
    const firstPreview = await controller.preview(input);
    assert.equal((await controller.save(firstPreview.token)).status, 'saved');
    const originalContents = await readFile(filePath, 'utf8');
    assert.equal(JSON.parse(originalContents).schema, 'madar-v3-diagnostic-v1');

    const retryPreview = await controller.preview(input);
    assert.deepEqual(await controller.save(retryPreview.token), { status: 'error', code: 'DIAGNOSTIC_FILE_EXISTS' });
    assert.equal(await readFile(filePath, 'utf8'), originalContents, 'existing file must remain byte-for-byte unchanged');
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});
