import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';
import { DomainError } from '../../src/core/api-errors.mjs';

const reportId = '123e4567-e89b-42d3-a456-426614174012';
const clientId = '123e4567-e89b-42d3-a456-426614174013';
const principal = { userId: '123e4567-e89b-42d3-a456-426614174010', role: 'admin', permissionCodes: ['maintenance.manage'] };
const env = { MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1', MADAR_V3_API_PORT: '4174', MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data' };
let previewBytes = Buffer.from('synthetic-image');

async function call(handler, method, url, { authenticated = true, body } = {}) {
  const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  request.method = method;
  request.url = url;
  request.headers = authenticated ? { authorization: 'Bearer synthetic-token', ...(body === undefined ? {} : { 'content-type': 'application/json' }) } : {};
  const response = { writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; }, end(value) { this.body = value; } };
  await handler(request, response);
  return response;
}

test('maintenance report API authenticates, creates idempotent drafts, lists versions and reads one version', async () => {
  let principalForRequest = principal;
  let createCount = 0;
  const input = { operationId: reportId, clientId, month: '2026-11', reportKind: 'powerpoint', selectedPhotos: [], selectedReasons: [], selectedActions: [] };
  const integrations = {
    resolvePrincipal: async (request) => request.headers.authorization ? principalForRequest : null,
    createMaintenanceReportVersion: async (actor) => {
      if (!actor.permissionCodes.includes('maintenance.manage')) throw new DomainError('REPORT_FORBIDDEN', 403, 'Forbidden');
      createCount += 1;
      return { reportVersionId: reportId, status: 'draft', duplicate: createCount > 1 };
    },
    listMaintenanceReportVersions: async (_principal, id, month, kind) => ({ id, month, kind }),
    getMaintenanceReportVersion: async (_principal, id) => ({ reportVersionId: id, status: 'draft' }),
    exportMaintenanceReport: async (_actor, id, format) => {
      assert.equal(id, reportId);
      if (format !== 'pdf') throw new DomainError('REPORT_FORMAT_MISMATCH', 409, 'Mismatch');
      return { bytes: Buffer.from('%PDF-synthetic'), reportKind: 'pdf', month: '2026-11', version: 2 };
    },
    getMaintenanceReportPhotoPreview: async (_actor, client, month, file, type, source) => {
      assert.deepEqual([client, month, file, type, source], [clientId, '2026-11', reportId, 'visit', reportId]);
      return { bytes: previewBytes, mimeType: 'image/png' };
    },
    listMaintenanceReportClients: async (actor) => {
      if (!actor.permissionCodes.includes('maintenance.manage')) throw new DomainError('REPORT_FORBIDDEN', 403, 'Forbidden');
      return [{ id: clientId, code: 'CIB', name: 'عميل تجريبي' }];
    },
    getMaintenanceReportCandidates: async (_actor, id, month) => ({ client: { id, code: 'CIB' }, month, cards: [] })
  };
  const handler = createApiHandler(env, integrations);
  assert.equal((await call(handler, 'POST', '/api/v3/maintenance/reports', { authenticated: false, body: input })).statusCode, 401);
  const created = await call(handler, 'POST', '/api/v3/maintenance/reports', { body: input });
  assert.equal(created.statusCode, 201);
  const replay = await call(handler, 'POST', '/api/v3/maintenance/reports', { body: input });
  assert.equal(replay.statusCode, 200);
  assert.equal((await call(handler, 'GET', `/api/v3/maintenance/reports/${reportId}`)).statusCode, 200);
  assert.equal((await call(handler, 'GET', `/api/v3/maintenance/reports/${reportId}/export?format=pdf`, { authenticated: false })).statusCode, 401);
  assert.equal((await call(handler, 'GET', `/api/v3/maintenance/reports/${reportId}/export`)).statusCode, 400);
  assert.equal((await call(handler, 'GET', `/api/v3/maintenance/reports/${reportId}/export?format=pdf&format=pdf`)).statusCode, 400);
  const download = await call(handler, 'GET', `/api/v3/maintenance/reports/${reportId}/export?format=pdf`);
  assert.equal(download.statusCode, 200);
  assert.equal(download.headers['content-type'], 'application/pdf');
  assert.equal(download.headers['content-length'], Buffer.byteLength('%PDF-synthetic'));
  assert.equal(download.headers['cache-control'], 'private, no-store');
  assert.equal(download.headers['x-content-type-options'], 'nosniff');
  assert.match(download.headers['content-disposition'], /MADAR-V3-2026-11-v2\.pdf/);
  assert.equal(download.body.toString(), '%PDF-synthetic');
  const photoPreview = await call(handler, 'GET', `/api/v3/maintenance/reports/photo-preview?clientId=${clientId}&month=2026-11&fileId=${reportId}&sourceType=visit&sourceId=${reportId}`);
  assert.equal(photoPreview.statusCode, 200);
  assert.equal(photoPreview.headers['content-type'], 'image/png');
  assert.equal(photoPreview.headers['cache-control'], 'private, no-store');
  assert.equal(photoPreview.headers['x-content-type-options'], 'nosniff');
  assert.equal(photoPreview.body.toString(), 'synthetic-image');
  previewBytes = Buffer.alloc(0);
  const emptyPhotoPreview = await call(handler, 'GET', `/api/v3/maintenance/reports/photo-preview?clientId=${clientId}&month=2026-11&fileId=${reportId}&sourceType=visit&sourceId=${reportId}`);
  assert.equal(emptyPhotoPreview.statusCode, 500);
  assert.equal(JSON.parse(emptyPhotoPreview.body).error.code, 'REPORT_PHOTO_PREVIEW_FAILED');
  previewBytes = Buffer.from('synthetic-image');
  assert.equal((await call(handler, 'GET', `/api/v3/maintenance/reports/photo-preview?clientId=${clientId}&month=2026-11&fileId=${reportId}&sourceType=visit`)).statusCode, 400);
  const mismatch = await call(handler, 'GET', `/api/v3/maintenance/reports/${reportId}/export?format=powerpoint`);
  assert.equal(mismatch.statusCode, 409);
  const listed = await call(handler, 'GET', `/api/v3/maintenance/reports?clientId=${clientId}&month=2026-11&reportKind=powerpoint`);
  assert.equal(listed.statusCode, 200);
  assert.equal(JSON.parse(listed.body).reports.kind, 'powerpoint');
  const clients = await call(handler, 'GET', '/api/v3/maintenance/reports/clients');
  assert.equal(clients.statusCode, 200);
  assert.equal(JSON.parse(clients.body).clients[0].code, 'CIB');
  assert.equal((await call(handler, 'GET', '/api/v3/maintenance/reports/clients?search=anything')).statusCode, 400);
  assert.equal((await call(handler, 'GET', '/api/v3/maintenance/reports/candidates', { authenticated: false })).statusCode, 401);
  const candidates = await call(handler, 'GET', `/api/v3/maintenance/reports/candidates?clientId=${clientId}&month=2026-11`);
  assert.equal(candidates.statusCode, 200);
  assert.equal(JSON.parse(candidates.body).month, '2026-11');
  assert.equal((await call(handler, 'GET', `/api/v3/maintenance/reports/candidates?clientId=${clientId}&month=2026-11&extra=1`)).statusCode, 400);
  assert.equal((await call(handler, 'GET', `/api/v3/maintenance/reports?clientId=${clientId}&month=2026-11&other=secret`)).statusCode, 400);
  principalForRequest = { ...principal, permissionCodes: [] };
  assert.equal((await call(handler, 'POST', '/api/v3/maintenance/reports', { body: input })).statusCode, 403);
});
