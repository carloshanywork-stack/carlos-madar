import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';

const env = {
  MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1', MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data'
};
const clientId = '123e4567-e89b-42d3-a456-426614174001';

async function call(handler, url, authenticated = true) {
  const request = Readable.from([]);
  request.method = 'GET'; request.url = url;
  request.headers = authenticated ? { authorization: 'Bearer synthetic-token' } : {};
  const response = { writeHead(status, headers) { this.statusCode = status; this.headers = headers; }, end(body) { this.body = body; } };
  await handler(request, response);
  return response;
}

test('customer sales statement JSON/PDF routes authenticate callers and reject filters', async () => {
  let receivedClientId;
  let pdfClientId;
  const handler = createApiHandler(env, {
    resolvePrincipal: async (request) => request.headers.authorization ? { userId: 'synthetic-admin' } : null,
    listCustomerSalesStatement: async (_principal, id) => { receivedClientId = id; return { invoices: [], payments: [], balancePiasters: 0 }; },
    renderCustomerSalesStatementPdf: async (_principal, id) => { pdfClientId = id; return { bytes: Buffer.from('%PDF-' + '0'.repeat(160)) }; }
  });
  const ok = await call(handler, `/api/v3/sales/customers/${clientId}/statement`);
  assert.equal(ok.statusCode, 200);
  assert.equal(receivedClientId, clientId);
  assert.equal(JSON.parse(ok.body).balancePiasters, 0);
  assert.equal((await call(handler, `/api/v3/sales/customers/${clientId}/statement`, false)).statusCode, 401);
  assert.equal((await call(handler, `/api/v3/sales/customers/${clientId}/statement?all=true`)).statusCode, 400);
  const pdf = await call(handler, `/api/v3/sales/customers/${clientId}/statement/pdf`);
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.headers['content-type'], 'application/pdf');
  assert.equal(pdfClientId, clientId);
  assert.equal((await call(handler, `/api/v3/sales/customers/${clientId}/statement/pdf`, false)).statusCode, 401);
});

test('overdue invoice route authenticates and validates the bounded result filter', async () => {
  let filters;
  const handler = createApiHandler(env, {
    resolvePrincipal: async (request) => request.headers.authorization ? { userId: 'synthetic-admin' } : null,
    listOverdueSalesInvoices: async (_principal, value) => { filters = value; return { invoices: [], count: 0 }; }
  });
  const ok = await call(handler, '/api/v3/sales/overdue?limit=25');
  assert.equal(ok.statusCode, 200);
  assert.equal(filters.limit, '25');
  assert.equal((await call(handler, '/api/v3/sales/overdue?limit=25', false)).statusCode, 401);
  assert.equal((await call(handler, '/api/v3/sales/overdue?limit=25&x=1')).statusCode, 400);
  assert.equal((await call(handler, '/api/v3/sales/overdue?limit=25&limit=30')).statusCode, 400);
});

test('sales invoice document route can retrieve an immutable numbered version and rejects ambiguous version filters', async () => {
  let requestedVersion;
  const handler = createApiHandler(env, {
    resolvePrincipal: async (request) => request.headers.authorization ? { userId: 'synthetic-admin' } : null,
    getSalesInvoiceDocument: async (_principal, id, version) => {
      requestedVersion = version;
      return { id, documentNumber: 'INV-2026-0001', versionNumber: version ?? 2, items: [] };
    },
    listSalesInvoiceVersions: async (_principal, id) => ({ invoiceId: id, versions: [{ version: 2 }, { version: 1 }] })
  });
  const doc = await call(handler, `/api/v3/sales/invoices/${clientId}/document?version=1`);
  assert.equal(doc.statusCode, 200);
  assert.equal(JSON.parse(doc.body).versionNumber, 1);
  assert.equal(requestedVersion, 1);
  const versions = await call(handler, `/api/v3/sales/invoices/${clientId}/versions`);
  assert.deepEqual(JSON.parse(versions.body).versions.map((row) => row.version), [2, 1]);
  assert.equal((await call(handler, `/api/v3/sales/invoices/${clientId}/versions?version=1`)).statusCode, 400);
  assert.equal((await call(handler, `/api/v3/sales/invoices/${clientId}/document?version=1&version=2`)).statusCode, 400);
  assert.equal((await call(handler, `/api/v3/sales/invoices/${clientId}/document?version=0`)).statusCode, 400);
  assert.equal((await call(handler, `/api/v3/sales/invoices/${clientId}/document`, false)).statusCode, 401);
});
