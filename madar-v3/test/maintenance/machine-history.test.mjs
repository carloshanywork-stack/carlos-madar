import test from 'node:test';
import assert from 'node:assert/strict';
import { listMachineIdentityHistory } from '../../src/maintenance/machine-history-service.mjs';

const machineId = '123e4567-e89b-42d3-a456-426614174012';
const principal = { userId: '123e4567-e89b-42d3-a456-426614174010', deviceId: '123e4567-e89b-42d3-a456-426614174011', role: 'admin', appCode: 'web', permissionCodes: ['directory.manage'] };
const ids = [
  '123e4567-e89b-42d3-a456-426614174013',
  '123e4567-e89b-42d3-a456-426614174014',
  '123e4567-e89b-42d3-a456-426614174015'
];

function historyRow(id, field, occurredAt, oldValue, newValue) {
  return { id, field_name: field, old_value: oldValue, new_value: newValue,
    effective_at: occurredAt, reason: 'تصحيح صناعي', actor_login: 'synthetic-admin' };
}

test('machine history is admin-only, allowlists identity fields, and pages by event time', async () => {
  const calls = [];
  const rows = [
    historyRow(ids[0], 'code', '2026-12-14T10:00:00.000Z', 'M-01', 'M-02'),
    historyRow(ids[1], 'site_id', '2026-12-14T09:00:00.000Z', null, '223e4567-e89b-42d3-a456-426614174099'),
    historyRow(ids[2], 'code', '2026-12-14T08:00:00.000Z', 'M-00', 'M-01')
  ];
  const db = { async query(sql, params) {
    calls.push({ sql, params });
    if (sql.startsWith('SELECT id FROM machines')) return { rows: [{ id: machineId }] };
    assert.match(sql, /field_name IN \('code', 'site_id'\)/);
    return { rows };
  } };
  const page = await listMachineIdentityHistory(db, principal, machineId, { limit: 2 });
  assert.equal(page.events.length, 2);
  assert.equal(page.events[0].fieldLabel, 'كود الماكينة');
  assert.equal(page.events[1].oldValue, null);
  assert.equal(page.events[1].newValue, '223e4567-e89b-42d3-a456-426614174099');
  assert.ok(page.nextCursor);
  const decoded = JSON.parse(Buffer.from(page.nextCursor, 'base64url').toString('utf8'));
  assert.deepEqual(decoded, ['2026-12-14T09:00:00.000Z', ids[1]]);
  await listMachineIdentityHistory(db, principal, machineId, { limit: 2, cursor: page.nextCursor });
  assert.equal(calls.at(-1).params[1], '2026-12-14T09:00:00.000Z');
  assert.equal(calls.at(-1).params[2], ids[1]);
});

test('machine history rejects unauthorized actors, missing machines, and invalid filters', async () => {
  let queried = false;
  const db = { async query() { queried = true; return { rows: [] }; } };
  await assert.rejects(() => listMachineIdentityHistory(db, { ...principal, role: 'rep' }, machineId), (error) => error.code === 'FORBIDDEN');
  assert.equal(queried, false);
  await assert.rejects(() => listMachineIdentityHistory(db, principal, 'not-a-uuid'), (error) => error.code === 'INVALID_MACHINE_HISTORY_FILTER');
  await assert.rejects(() => listMachineIdentityHistory({ async query() { return { rows: [] }; } }, principal, machineId), (error) => error.code === 'MACHINE_NOT_FOUND');
  await assert.rejects(() => listMachineIdentityHistory(db, principal, machineId, { unknown: 'x' }), (error) => error.code === 'INVALID_MACHINE_HISTORY_FILTER');
});
