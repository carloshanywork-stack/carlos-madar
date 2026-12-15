import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createApiHandler } from '../../apps/api/server.mjs';
import { proposeWorkshopCutPlan } from '../../src/workshop/cut-plan-service.mjs';

const env = { MADAR_V3_MODE: 'local-test', MADAR_V3_HOST: '127.0.0.1', MADAR_V3_API_PORT: '4174', MADAR_V3_WEB_PORT: '4173', MADAR_V3_DATA_ROOT: './.local-data' };
const admin = { userId: '123e4567-e89b-42d3-a456-426614174001', deviceId: '123e4567-e89b-42d3-a456-426614174002', role: 'admin', appCode: 'web', permissionCodes: ['workshop.production'] };
const input = {
  sheets: [{ materialId: '123e4567-e89b-42d3-a456-426614174003', widthMm: 1000, lengthMm: 2000, quantity: 1 }], offcuts: [],
  parts: [{ partId: 'side-panel', materialId: '123e4567-e89b-42d3-a456-426614174003', widthMm: 800, lengthMm: 700, quantity: 2, allowRotation: true }],
  marginMm: 10, kerfMm: 4, gapMm: 2
};

function testDb(offcuts = []) {
  const tx = {
    async query(sql, values) {
      if (sql.includes('FROM materials')) return { rows: [{ id: values[0][0] }] };
      if (sql.includes('FROM offcuts')) return { rows: offcuts };
      throw new Error('Unexpected test query');
    }
  };
  return { transaction: (callback) => callback(tx) };
}

async function request(handler, url, body, authenticated = true) {
  const inputStream = Readable.from([Buffer.from(JSON.stringify(body))]);
  inputStream.method = 'POST'; inputStream.url = url;
  inputStream.headers = { 'content-type': 'application/json', ...(authenticated ? { authorization: 'Bearer synthetic-token' } : {}) };
  const output = { writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; }, end(value) { this.body = value; } };
  await handler(inputStream, output);
  return output;
}

test('cut plan API returns an authenticated review-only rectangle proposal and SVG', async () => {
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => admin,
    proposeWorkshopCutPlan: (principal, body) => proposeWorkshopCutPlan(testDb(), principal, body)
  });
  const response = await request(handler, '/api/v3/workshop/cut-plans/propose', input);
  assert.equal(response.statusCode, 200);
  const plan = JSON.parse(response.body);
  assert.equal(plan.status, 'complete');
  assert.equal(plan.previewOnly, true);
  assert.equal(plan.reservationCreated, false);
  assert.equal(plan.machineExportReady, false);
  assert.equal(plan.offcutAvailabilityChecked, true);
  assert.equal(plan.sheetStockVerified, false);
  assert.match(plan.previews[0], /<svg /);
  assert.equal((await request(handler, '/api/v3/workshop/cut-plans/propose?reserve=true', input)).statusCode, 400);

  const offcutId = '123e4567-e89b-42d3-a456-426614174004';
  const availableDb = testDb([{ id: offcutId, material_id: input.parts[0].materialId, width_mm: '500', length_mm: '500', thickness_mm: null, geometry: 'rectangle', status: 'available', quality: 'usable' }]);
  const offcutHandler = createApiHandler(env, {
    resolvePrincipal: async () => admin,
    proposeWorkshopCutPlan: (principal, body) => proposeWorkshopCutPlan(availableDb, principal, body)
  });
  const offcutPlan = await request(offcutHandler, '/api/v3/workshop/cut-plans/propose', {
    ...input, sheets: [], offcuts: [{ id: offcutId, materialId: input.parts[0].materialId, widthMm: 500, lengthMm: 500, status: 'available' }],
    parts: [{ partId: 'offcut-only', materialId: input.parts[0].materialId, widthMm: 200, lengthMm: 200, quantity: 1 }]
  });
  assert.equal(offcutPlan.statusCode, 200);
  assert.equal(JSON.parse(offcutPlan.body).previewMayBeStale, true);
  assert.equal(JSON.parse(offcutPlan.body).reservationCreated, false);
});

test('cut plan API requires a V3 admin session and workshop permission', async () => {
  const unauthorized = createApiHandler(env, { resolvePrincipal: async () => null, proposeWorkshopCutPlan: (principal, body) => proposeWorkshopCutPlan(testDb(), principal, body) });
  assert.equal((await request(unauthorized, '/api/v3/workshop/cut-plans/propose', input)).statusCode, 401);
  const forbidden = createApiHandler(env, { resolvePrincipal: async () => ({ ...admin, role: 'rep' }), proposeWorkshopCutPlan: (principal, body) => proposeWorkshopCutPlan(testDb(), principal, body) });
  assert.equal((await request(forbidden, '/api/v3/workshop/cut-plans/propose', input)).statusCode, 403);
  const stale = createApiHandler(env, { resolvePrincipal: async () => admin, proposeWorkshopCutPlan: (principal, body) => proposeWorkshopCutPlan(testDb(), principal, body) });
  const result = await request(stale, '/api/v3/workshop/cut-plans/propose', {
    ...input, offcuts: [{ id: '123e4567-e89b-42d3-a456-426614174004', materialId: input.parts[0].materialId, widthMm: 500, lengthMm: 500, status: 'available' }]
  });
  assert.equal(result.statusCode, 409);
});
