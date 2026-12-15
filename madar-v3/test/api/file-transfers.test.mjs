import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';

const env = {
  MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1', MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data'
};
const principal = {
  userId: '123e4567-e89b-42d3-a456-426614174010', deviceId: '123e4567-e89b-42d3-a456-426614174011',
  role: 'rep', permissionCodes: ['file.upload']
};

async function call(handler, { method, url, body, contentType = 'application/json', offset, authenticated = true }) {
  const bytes = body === undefined ? Buffer.alloc(0) : (Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body)));
  const request = Readable.from(bytes.length ? [bytes] : []);
  request.method = method;
  request.url = url;
  request.headers = {
    ...(authenticated ? { authorization: 'Bearer synthetic-token' } : {}),
    ...(body === undefined ? {} : { 'content-type': contentType, 'content-length': String(bytes.length) }),
    ...(offset === undefined ? {} : { 'upload-offset': String(offset) })
  };
  const response = { writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; }, end(value) { this.body = value; } };
  await handler(request, response);
  const json = response.headers?.['content-type']?.startsWith('application/json')
    ? JSON.parse(response.body?.toString('utf8') ?? 'null') : null;
  return { ...response, json };
}

test('file transfer API validates sessions, JSON metadata, binary chunks and resume offsets', async () => {
  const calls = [];
  const handler = createApiHandler(env, {
    resolvePrincipal: async (request) => request.headers.authorization ? principal : null,
    createFileUploadTransfer: async (actor, input) => { calls.push(['create', actor, input]); return { transferId: '123e4567-e89b-42d3-a456-426614174020', state: 'pending', completedBytes: 0 }; },
    getFileUploadTransfer: async (actor, id) => ({ transferId: id, completedBytes: 0, state: 'pending' }),
    appendFileUploadChunk: async (actor, id, offset, bytes) => ({ transferId: id, completedBytes: offset + bytes.length, state: 'transferring' }),
    completeFileUploadTransfer: async (actor, id) => ({ transferId: id, state: 'verified' }),
    createFileDownloadTransfer: async (actor, input) => ({ transferId: '123e4567-e89b-42d3-a456-426614174022', direction: 'download', state: 'pending', ...input }),
    getFileDownloadTransfer: async (actor, id, entityType, entityId) => ({ transferId: id, entityType, entityId, completedBytes: 0 }),
    readFileDownloadChunk: async (actor, id, entityType, entityId, offset, size) => ({
      bytes: Buffer.from('safe'), offset, transfer: { completedBytes: offset + 4, state: 'transferring' }
    }),
    attachFileLink: async (actor, input) => ({ linkId: '123e4567-e89b-42d3-a456-426614174023', fileId: input.fileId }),
    listFileLinks: async (actor, entityType, entityId) => [{ entityType, entityId }]
  });
  const transferId = '123e4567-e89b-42d3-a456-426614174020';
  const started = await call(handler, { method: 'POST', url: '/api/v3/files/transfers', body: { operationId: '123e4567-e89b-42d3-a456-426614174021' } });
  assert.equal(started.statusCode, 201);
  assert.equal(calls[0][0], 'create');
  assert.equal(calls[0][1], principal);
  assert.deepEqual(calls[0][2], { operationId: '123e4567-e89b-42d3-a456-426614174021' });

  const status = await call(handler, { method: 'GET', url: `/api/v3/files/transfers/${transferId}` });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json.completedBytes, 0);
  assert.equal((await call(handler, { method: 'GET', url: `/api/v3/files/transfers/${transferId}?extra=true` })).statusCode, 400);
  const chunk = await call(handler, { method: 'PUT', url: `/api/v3/files/transfers/${transferId}/chunks`, body: Buffer.from('chunk'), contentType: 'application/octet-stream', offset: 0 });
  assert.equal(chunk.statusCode, 200);
  assert.equal(chunk.json.completedBytes, 5);
  assert.equal((await call(handler, { method: 'POST', url: `/api/v3/files/transfers/${transferId}/complete` })).json.state, 'verified');
  assert.equal((await call(handler, { method: 'PUT', url: `/api/v3/files/transfers/${transferId}/chunks`, body: Buffer.from('x'), contentType: 'text/plain', offset: 5 })).statusCode, 415);
  assert.equal((await call(handler, { method: 'PUT', url: `/api/v3/files/transfers/${transferId}/chunks`, body: Buffer.from('x'), contentType: 'application/octet-stream' })).statusCode, 400);
  assert.equal((await call(handler, { method: 'GET', url: `/api/v3/files/transfers/${transferId}`, authenticated: false })).statusCode, 401);

  const download = await call(handler, {
    method: 'POST', url: '/api/v3/files/downloads',
    body: { operationId: '123e4567-e89b-42d3-a456-426614174024', fileId: '123e4567-e89b-42d3-a456-426614174025', entityType: 'visit', entityId: '123e4567-e89b-42d3-a456-426614174026' }
  });
  assert.equal(download.statusCode, 201);
  const downloadId = '123e4567-e89b-42d3-a456-426614174022';
  const downloadState = await call(handler, { method: 'GET', url: `/api/v3/files/downloads/${downloadId}?entityType=visit&entityId=123e4567-e89b-42d3-a456-426614174026` });
  assert.equal(downloadState.statusCode, 200);
  const downloaded = await call(handler, {
    method: 'GET', url: `/api/v3/files/downloads/${downloadId}/chunks?entityType=visit&entityId=123e4567-e89b-42d3-a456-426614174026&offset=0&size=4`
  });
  assert.equal(downloaded.statusCode, 200);
  assert.equal(downloaded.headers['content-type'], 'application/octet-stream');
  assert.equal(downloaded.body.toString('utf8'), 'safe');
  assert.match(downloaded.headers['content-disposition'], /attachment/);

  const fileId = '123e4567-e89b-42d3-a456-426614174027';
  const linked = await call(handler, {
    method: 'POST', url: `/api/v3/files/${fileId}/links`,
    body: { operationId: '123e4567-e89b-42d3-a456-426614174028', entityType: 'visit', entityId: '123e4567-e89b-42d3-a456-426614174026', role: 'after' }
  });
  assert.equal(linked.statusCode, 201);
  const links = await call(handler, { method: 'GET', url: '/api/v3/files/links?entityType=visit&entityId=123e4567-e89b-42d3-a456-426614174026' });
  assert.equal(links.statusCode, 200);
  assert.equal(links.json.links[0].entityType, 'visit');
  assert.equal((await call(handler, { method: 'GET', url: '/api/v3/files/links?entityType=visit&entityId=123e4567-e89b-42d3-a456-426614174026&includeDeleted=true' })).statusCode, 400);
  assert.equal((await call(createApiHandler(env, { resolvePrincipal: async () => principal }), { method: 'GET', url: '/api/v3/admin/files/integrity' })).statusCode, 503);
});

test('admin unlinked-file preview route accepts only a bounded limit and returns a read-only preview', async () => {
  const admin = { ...principal, role: 'admin', permissionCodes: ['maintenance.manage'] };
  const received = [];
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => admin,
    previewUnlinkedFileRecords: async (actor, limit) => {
      received.push({ actor, limit });
      return [{ fileId: '123e4567-e89b-42d3-a456-426614174029', deletionEligible: false }];
    }
  });
  const result = await call(handler, { method: 'GET', url: '/api/v3/admin/files/unlinked?limit=12' });
  assert.equal(result.statusCode, 200);
  assert.equal(result.json.files[0].deletionEligible, false);
  assert.deepEqual(received, [{ actor: admin, limit: 12 }]);
  assert.equal((await call(handler, { method: 'GET', url: '/api/v3/admin/files/unlinked?limit=101' })).statusCode, 400);
  assert.equal((await call(handler, { method: 'GET', url: '/api/v3/admin/files/unlinked?unexpected=1' })).statusCode, 400);
});

test('admin file-content review routes page pending files and reject unapproved review inputs', async () => {
  const admin = { ...principal, role: 'admin', permissionCodes: ['maintenance.manage'] };
  const fileId = '123e4567-e89b-42d3-a456-426614174030';
  const calls = [];
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => admin,
    listPendingFileContentReviews: async (actor, limit) => {
      calls.push(['list', actor, limit]);
      return [{ fileId, scanState: 'pending', downloadable: false }];
    },
    reviewPendingFileContent: async (actor, id) => {
      calls.push(['scan', actor, id]);
      return { fileId: id, scanState: 'accepted', downloadable: true, engine: 'Microsoft Defender AMSI' };
    }
  });
  const pending = await call(handler, { method: 'GET', url: '/api/v3/admin/files/pending-scan?limit=7' });
  assert.equal(pending.statusCode, 200);
  assert.equal(pending.json.files[0].downloadable, false);
  assert.equal((await call(handler, { method: 'GET', url: '/api/v3/admin/files/pending-scan?limit=101' })).statusCode, 400);
  const scan = await call(handler, { method: 'POST', url: `/api/v3/admin/files/${fileId}/scan`, body: {} });
  assert.equal(scan.statusCode, 200);
  assert.equal(scan.json.scanState, 'accepted');
  assert.equal((await call(handler, { method: 'POST', url: `/api/v3/admin/files/${fileId}/scan`, body: { force: true } })).statusCode, 400);
  assert.deepEqual(calls, [['list', admin, 7], ['scan', admin, fileId]]);
  const unavailable = createApiHandler(env, {
    resolvePrincipal: async () => admin,
    listPendingFileContentReviews: async () => []
  });
  assert.equal((await call(unavailable, { method: 'POST', url: `/api/v3/admin/files/${fileId}/scan`, body: {} })).statusCode, 503);
});
