import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';
import { calculateWorkshopPriceForAdmin, estimatePackagingForAdmin } from '../../src/workshop/pricing-service.mjs';

const env = {
  MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1', MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data'
};
const admin = {
  userId: '123e4567-e89b-42d3-a456-426614174001', deviceId: '123e4567-e89b-42d3-a456-426614174002',
  role: 'admin', appCode: 'web', permissionCodes: ['finance.manage']
};
const request = async (handler, url, body = null, authenticated = true) => {
  const encoded = body === null ? '' : JSON.stringify(body);
  const input = Readable.from(encoded ? [Buffer.from(encoded)] : []);
  input.method = body === null ? 'GET' : 'POST'; input.url = url;
  input.headers = { ...(authenticated ? { authorization: 'Bearer synthetic-token' } : {}), ...(body === null ? {} : { 'content-type': 'application/json' }) };
  const output = { writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; }, end(value) { this.body = value; } };
  await handler(input, output); return output;
};

test('pricing calculation endpoint authenticates the admin and returns exact piaster snapshots', async () => {
  let resolvedRequest;
  const handler = createApiHandler(env, {
    resolvePrincipal: async (input) => { resolvedRequest = input; return admin; },
    calculateWorkshopPrice: calculateWorkshopPriceForAdmin
  });
  const body = {
    complexity: 'standard',
    materials: [{ quantity: '1', actualUnitCostPiasters: '100000', referenceUnitPricePiasters: '120000', physicalPercent: '50', billingRule: 'sheet-5-percent', reusableRemainder: true }],
    pricingCosts: { suppliesPiasters: '0', packagingPiasters: '1000', transportPiasters: '2000', directPiasters: '0' }
  };
  const response = await request(handler, '/api/v3/pricing/calculate', body);
  assert.equal(response.statusCode, 200);
  assert.equal(resolvedRequest.headers.authorization, 'Bearer synthetic-token');
  const result = JSON.parse(response.body);
  assert.equal(result.materials[0].actualCostPiasters, '50000');
  assert.equal(result.materials[0].referenceCostPiasters, '60000');
  assert.equal(result.materials[0].usableRemainderPercent, '50');
  assert.equal(result.proposedPricePiasters, '189000');
  assert.equal(result.warningBelowPricingCost, false);
});

test('pricing calculation endpoint denies unauthenticated and non-admin callers and rejects route filters', async () => {
  const handler = createApiHandler(env, {
    resolvePrincipal: async (input) => input.headers.authorization ? { ...admin, role: 'rep' } : null,
    calculateWorkshopPrice: calculateWorkshopPriceForAdmin
  });
  const body = { complexity: 'standard', materials: [], pricingCosts: {} };
  assert.equal((await request(handler, '/api/v3/pricing/calculate', body, false)).statusCode, 401);
  assert.equal((await request(handler, '/api/v3/pricing/calculate', body)).statusCode, 403);
  assert.equal((await request(handler, '/api/v3/pricing/calculate?mode=other', body)).statusCode, 400);
});

test('packaging estimate endpoint authenticates an admin and rejects unknown paths and duplicate roll types', async () => {
  const handler = createApiHandler(env, {
    resolvePrincipal: async (input) => input.headers.authorization ? admin : null,
    estimatePackaging: (principal, input) => estimatePackagingForAdmin(principal, input)
  });
  const body = {
    rolls: [{ kind: 'bubble', rollPricePiasters: '10000', usableLengthMm: 100000, usableWidthMm: 500, overlapMm: 20, layers: 1 }],
    parcels: [{ lengthMm: 500, widthMm: 300, heightMm: 200, quantity: 1 }]
  };
  const response = await request(handler, '/api/v3/pricing/packaging-estimate', body);
  assert.equal(response.statusCode, 200);
  assert.equal(JSON.parse(response.body).formulaVersion, 'madar-v3-packaging-1');
  assert.equal((await request(handler, '/api/v3/pricing/packaging-estimate', body, false)).statusCode, 401);
  const duplicate = await request(handler, '/api/v3/pricing/packaging-estimate', { ...body, rolls: [...body.rolls, ...body.rolls] });
  assert.equal(duplicate.statusCode, 400);
  assert.equal((await request(handler, '/api/v3/pricing/packaging-estimate?mode=external', body)).statusCode, 400);
});

test('saved quote version route and reference preview use authenticated admin integrations', async () => {
  const quotationId = '123e4567-e89b-42d3-a456-426614174003';
  const calls = [];
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => admin,
    saveWorkshopQuotePricing: async (principal, input) => { calls.push(['save', principal, input]); return { version: 1 }; },
    previewQuoteReferenceChanges: async (principal, id) => { calls.push(['preview', principal, id]); return { impactPiasters: '0' }; }
  });
  const body = { operationId: '123e4567-e89b-42d3-a456-426614174004', displayNumber: 'Q-TEST', description: 'Draft', pricingInput: {} };
  assert.equal((await request(handler, '/api/v3/pricing/quotes', body)).statusCode, 201);
  assert.equal((await request(handler, `/api/v3/pricing/quotes/${quotationId}/reference-changes`, null)).statusCode, 200);
  assert.equal(calls[0][0], 'save');
  assert.equal(calls[1][0], 'preview');
  assert.equal(calls[1][2], quotationId);
  assert.equal((await request(handler, `/api/v3/pricing/quotes/${quotationId}/other`, null)).statusCode, 400);
});
