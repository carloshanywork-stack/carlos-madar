import test from 'node:test';
import assert from 'node:assert/strict';
import { pullOperationOutcomes } from '../../src/sync/change-feed-service.mjs';

const userId = '10000000-0000-4000-8000-000000000001';
const deviceId = '10000000-0000-4000-8000-000000000002';
const principal = { userId, deviceId, permissionCodes: ['sync.pull'] };
const rows = [
  {
    cursor: '4', operation_id: '10000000-0000-4000-8000-000000000003', actor_id: userId, device_id: deviceId,
    entity_type: 'maintenance_cycle', entity_id: '10000000-0000-4000-8000-000000000004',
    result_state: 'applied', entity_version: 1, occurred_at: '2026-12-13T08:00:00.000Z', recorded_at: '2026-12-13T08:00:01.000Z'
  },
  {
    cursor: '7', operation_id: '10000000-0000-4000-8000-000000000005', actor_id: userId, device_id: deviceId,
    entity_type: 'maintenance_visit', entity_id: '10000000-0000-4000-8000-000000000006',
    result_state: 'pending_admin', entity_version: null, occurred_at: '2026-12-13T08:01:00.000Z', recorded_at: '2026-12-13T08:01:01.000Z'
  }
];

function createDb() {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push({ sql, params });
      const after = BigInt(params[1]);
      return { rows: rows.filter((row) => BigInt(row.cursor) > after).slice(0, params[2]) };
    }
  };
}

test('pull returns only safe actor-scoped operation outcomes with a resumable server cursor', async () => {
  const db = createDb();
  const first = await pullOperationOutcomes(db, principal, { cursor: '0', limit: 1 });
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursor, '4');
  assert.deepEqual(first.changes[0], {
    cursor: '4',
    operationId: rows[0].operation_id,
    entityType: 'maintenance_cycle',
    entityId: rows[0].entity_id,
    resultState: 'applied',
    entityVersion: 1,
    occurredAt: '2026-12-13T08:00:00.000Z',
    recordedAt: '2026-12-13T08:00:01.000Z'
  });
  assert.doesNotMatch(JSON.stringify(first.changes[0]), /payload|password|secret/i);
  assert.match(db.queries[0].sql, /WHERE actor_id=\$1 AND cursor>\$2::bigint/);
  assert.doesNotMatch(db.queries[0].sql, /payload/i);
  assert.deepEqual(db.queries[0].params, [userId, '0', 2]);

  const second = await pullOperationOutcomes(db, principal, { cursor: first.nextCursor, limit: 10 });
  assert.equal(second.hasMore, false);
  assert.equal(second.nextCursor, '7');
  assert.equal(second.changes[0].resultState, 'pending_admin');
});

test('pull rejects missing permission, malformed cursors, and out-of-scope adapter rows', async () => {
  const db = createDb();
  await assert.rejects(() => pullOperationOutcomes(db, { ...principal, permissionCodes: [] }), (error) => error.code === 'FORBIDDEN');
  await assert.rejects(() => pullOperationOutcomes(db, principal, { cursor: '-1' }), (error) => error.code === 'INVALID_SYNC_PULL_FILTER');
  await assert.rejects(() => pullOperationOutcomes(db, principal, { cursor: '9223372036854775808' }), (error) => error.code === 'INVALID_SYNC_PULL_FILTER');

  const unsafeDb = { query: async () => ({ rows: [{ ...rows[0], actor_id: '10000000-0000-4000-8000-000000000099' }] }) };
  await assert.rejects(() => pullOperationOutcomes(unsafeDb, principal), (error) => error.code === 'SYNC_PULL_RECORD_INVALID');
});

test('pull limits page size and rejects unknown filters', async () => {
  const db = createDb();
  await assert.rejects(() => pullOperationOutcomes(db, principal, { limit: 101 }), (error) => error.code === 'INVALID_SYNC_PULL_FILTER');
  await assert.rejects(() => pullOperationOutcomes(db, principal, { cursor: '0', offset: '3' }), (error) => error.code === 'INVALID_SYNC_PULL_FILTER');
  assert.equal(db.queries.length, 0);
});
