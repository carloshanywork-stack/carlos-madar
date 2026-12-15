import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { getOperationReceipt } from '../../src/sync/operation-receipt-service.mjs';
import { createApiHandler } from '../../apps/api/server.mjs';

const actorId = '123e4567-e89b-42d3-a456-426614174000';
const deviceId = '123e4567-e89b-42d3-a456-426614174001';
const operationId = '123e4567-e89b-42d3-a456-426614174002';
const entityId = '123e4567-e89b-42d3-a456-426614174003';
const env = {
  MADAR_V3_MODE: 'local-test',
  MADAR_V3_HOST: '127.0.0.1',
  MADAR_V3_API_PORT: '4174',
  MADAR_V3_WEB_PORT: '4173',
  MADAR_V3_DATA_ROOT: './.local-data'
};

function makeCall(handler, url, authorization = 'Bearer synthetic-token') {
  const request = Readable.from([]);
  request.method = 'GET';
  request.url = url;
  request.headers = { authorization };
  const response = {
    writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; },
    end(body) { this.body = body; }
  };
  return handler(request, response).then(() => response);
}

test('operation receipt lookup is bound to both authenticated user and device', async () => {
  let sql;
  let params;
  const db = {
    async query(statement, values) {
      sql = statement;
      params = values;
      return { rows: [{
        operation_id: operationId,
        operation_state: 'applied',
        result_state: 'applied',
        received_at: '2026-12-13T10:00:00.000Z',
        response: {
          operationId, entityType: 'maintenance_card', entityId,
          status: 'applied', entityVersion: 7,
          sensitivePayload: { privateNote: 'must never escape' }
        }
      }] };
    }
  };

  const receipt = await getOperationReceipt(db, { userId: actorId, deviceId }, operationId);
  assert.deepEqual(params, [operationId, actorId, deviceId]);
  assert.match(sql, /o\.actor_id=\$2/);
  assert.match(sql, /o\.device_id=\$3/);
  assert.deepEqual(receipt, {
    operationId,
    receivedAt: '2026-12-13T10:00:00.000Z',
    status: 'applied',
    result: { operationId, entityType: 'maintenance_card', entityId, status: 'applied', entityVersion: 7 }
  });

  db.query = async () => ({ rows: [] });
  assert.equal(await getOperationReceipt(db, { userId: actorId, deviceId }, operationId), null);
  await assert.rejects(
    () => getOperationReceipt(db, { userId: actorId, deviceId }, 'bad-id'),
    (error) => error.code === 'INVALID_OPERATION_ID'
  );
});

test('operation receipt endpoint authenticates, validates the ID, and returns only the projected receipt', async () => {
  const principal = { userId: actorId, deviceId, sessionId: operationId };
  let calledWith;
  const handler = createApiHandler(env, {
    resolvePrincipal: async () => principal,
    getOperationReceipt: async (...args) => {
      calledWith = args;
      return { operationId, receivedAt: '2026-12-13T10:00:00.000Z', status: 'applied', result: { operationId, entityType: 'maintenance_card', entityId, status: 'applied', entityVersion: 7 } };
    }
  });

  const ok = await makeCall(handler, '/api/v3/sync/operations/' + operationId);
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(calledWith, [principal, operationId]);
  assert.equal(JSON.parse(ok.body).receipt.result.entityVersion, 7);
  assert.equal(JSON.parse(ok.body).receipt.result.payload, undefined);

  const malformed = await makeCall(handler, '/api/v3/sync/operations/not-a-uuid');
  assert.equal(malformed.statusCode, 400);

  const unavailable = await makeCall(createApiHandler(env), '/api/v3/sync/operations/' + operationId);
  assert.equal(unavailable.statusCode, 503);

  const unauthenticated = await makeCall(createApiHandler(env, {
    resolvePrincipal: async () => null,
    getOperationReceipt: async () => ({})
  }), '/api/v3/sync/operations/' + operationId);
  assert.equal(unauthenticated.statusCode, 401);

  const hidden = await makeCall(createApiHandler(env, {
    resolvePrincipal: async () => principal,
    getOperationReceipt: async () => null
  }), '/api/v3/sync/operations/' + operationId);
  assert.equal(hidden.statusCode, 404);
});
