import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  EMERGENCY_MODES,
  createEmergencyCoordinatorRuntime,
  decryptLanEnvelope,
  electTemporaryCoordinator,
  encryptLanEnvelope,
  evaluateEmergencyMode,
  evaluateQuotaFallback,
  guardOfflineInvoiceCounter,
  planReconciliation,
  resolveSplitBrain
} from '../../src/sync/emergency-coordinator.mjs';

test('evaluates all 5 emergency operating modes deterministically', () => {
  assert.equal(EMERGENCY_MODES.length, 5);
  assert.equal(evaluateEmergencyMode({ internetReachable: true, cloudApiReachable: true, localServerReachable: true }).mode, 'normal_connected');
  assert.equal(evaluateEmergencyMode({ internetReachable: false, cloudApiReachable: false, localServerReachable: true }).mode, 'internet_outage_local_up');
  assert.equal(evaluateEmergencyMode({ internetReachable: true, cloudApiReachable: true, localServerReachable: false }).mode, 'primary_down_cloud_up');
  assert.equal(evaluateEmergencyMode({ internetReachable: false, cloudApiReachable: false, localServerReachable: false, lanPeersReachable: true }).mode, 'lan_coordinator_only');
  assert.equal(evaluateEmergencyMode({ internetReachable: false, cloudApiReachable: false, localServerReachable: false, lanPeersReachable: false }).mode, 'fully_isolated');
});

test('elects approved Windows peer as temporary coordinator and fails over on missed heartbeat', () => {
  const now = 100_000;
  const peers = [
    { deviceId: 'android-1', platform: 'android', approved: true, priority: 100, lastHeartbeatMs: now, role: 'rep' },
    { deviceId: 'win-b', platform: 'windows', approved: true, priority: 5, lastHeartbeatMs: now - 1000, role: 'admin', currentEpoch: 2 },
    { deviceId: 'win-a', platform: 'windows', approved: true, priority: 5, lastHeartbeatMs: now - 2000, role: 'admin', currentEpoch: 2 },
    { deviceId: 'win-unapproved', platform: 'windows', approved: false, priority: 99, lastHeartbeatMs: now, role: 'admin' }
  ];
  const first = electTemporaryCoordinator(peers, { nowMs: now, leaseMs: 30_000 });
  assert.equal(first.coordinatorDeviceId, 'win-a');
  assert.equal(first.epoch, 3);

  peers[2].lastHeartbeatMs = now - 60_000;
  const failover = electTemporaryCoordinator(peers, { nowMs: now, leaseMs: 30_000 });
  assert.equal(failover.coordinatorDeviceId, 'win-b');
});

test('resolves split-brain deterministically by epoch then priority/role/deviceId', () => {
  const resolution = resolveSplitBrain([
    { coordinatorDeviceId: 'win-b', epoch: 4, priority: 10, role: 'admin' },
    { coordinatorDeviceId: 'win-a', epoch: 5, priority: 1, role: 'workshop' },
    { coordinatorDeviceId: 'win-c', epoch: 5, priority: 5, role: 'admin' }
  ]);
  assert.equal(resolution.splitBrainDetected, true);
  assert.equal(resolution.winnerDeviceId, 'win-c');
  assert.equal(resolution.winningEpoch, 5);
  assert.deepEqual(resolution.demotedDeviceIds, ['win-a', 'win-b']);
});

test('encrypts and authenticates LAN envelopes while rejecting tampering and stale epochs', () => {
  const key = randomBytes(32);
  const wrongKey = randomBytes(32);
  const env = encryptLanEnvelope(key, { op: 'sync', count: 3 }, { senderDeviceId: 'win-a', epoch: 4 });
  const dec = decryptLanEnvelope(key, env, { minEpoch: 4 });
  assert.equal(dec.senderDeviceId, 'win-a');
  assert.equal(dec.epoch, 4);
  assert.deepEqual(dec.payload, { op: 'sync', count: 3 });

  assert.throws(() => decryptLanEnvelope(key, env, { minEpoch: 5 }), { code: 'LAN_EPOCH_STALE' });
  assert.throws(() => decryptLanEnvelope(wrongKey, env, { minEpoch: 1 }), { code: 'LAN_ENVELOPE_AUTH_FAILED' });
  assert.throws(() => decryptLanEnvelope(key, { ...env, senderDeviceId: 'win-spoof' }, { minEpoch: 1 }), { code: 'LAN_ENVELOPE_AUTH_FAILED' });
});

test('guards offline invoice counter against rollback and exhaustion', () => {
  const ok = guardOfflineInvoiceCounter({ currentNumber: 105, rangeStart: 100, rangeEnd: 200, lastPersistedHighWaterMark: 104 });
  assert.equal(ok.allowed, true);
  assert.equal(ok.allocatedNumber, 105);
  assert.equal(ok.nextHighWaterMark, 105);

  const rollback = guardOfflineInvoiceCounter({ currentNumber: 104, rangeStart: 100, rangeEnd: 200, lastPersistedHighWaterMark: 104 });
  assert.equal(rollback.allowed, false);
  assert.equal(rollback.code, 'COUNTER_ROLLBACK_DETECTED');

  const exhausted = guardOfflineInvoiceCounter({ currentNumber: 201, rangeStart: 100, rangeEnd: 200, lastPersistedHighWaterMark: 200 });
  assert.equal(exhausted.allowed, false);
  assert.equal(exhausted.code, 'RANGE_EXHAUSTED');
});

test('evaluates quota exhaustion and low-storage fallback modes', () => {
  assert.equal(evaluateQuotaFallback({ storageFreePercent: 50 }).mode, 'normal');
  assert.equal(evaluateQuotaFallback({ storageFreePercent: 8 }).mode, 'normal_low_space_warning');
  const q = evaluateQuotaFallback({ cloudQuotaExhausted: true, storageFreePercent: 30 });
  assert.equal(q.mode, 'local_first_fallback');
  assert.equal(q.allowNewWrites, true);
  assert.equal(q.warningCode, 'CLOUD_QUOTA_EXHAUSTED');

  const crit = evaluateQuotaFallback({ storageFreePercent: 3 });
  assert.equal(crit.mode, 'storage_critical_readonly');
  assert.equal(crit.allowNewWrites, false);
});

test('coordinator runtime manages peer heartbeats, failover, network outage, and quota state', () => {
  const rt = createEmergencyCoordinatorRuntime({ leaseMs: 30_000 });
  rt.registerHeartbeat({ deviceId: 'win-1', platform: 'windows', role: 'admin', approved: true, priority: 10 }, 1000);
  rt.registerHeartbeat({ deviceId: 'win-2', platform: 'windows', role: 'admin', approved: true, priority: 5 }, 2000);
  rt.updateNetworkState({ internetReachable: false, cloudApiReachable: false, localServerReachable: false }, 2000);
  let status = rt.getStatus(2000);
  assert.equal(status.mode, 'lan_coordinator_only');
  assert.equal(status.coordinator.coordinatorDeviceId, 'win-1');
  assert.equal(status.activePeerCount, 2);

  // Advance past lease so win-1 expires while win-2 sends heartbeat
  rt.registerHeartbeat({ deviceId: 'win-2', platform: 'windows', role: 'admin', approved: true, priority: 5 }, 35_000);
  status = rt.getStatus(35_000);
  assert.equal(status.coordinator.coordinatorDeviceId, 'win-2');
  assert.equal(status.activePeerCount, 1);

  rt.updateQuotaState({ storageFreePercent: 2 }, 35_000);
  status = rt.getStatus(35_000);
  assert.equal(status.writesAllowed, false);
});

test('reconciliation planner deduplicates operations and isolates version conflicts', () => {
  const local = [
    { operationId: 'op-1', entityType: 'machine', entityId: 'm1', baseVersion: 1 },
    { operationId: 'op-1', entityType: 'machine', entityId: 'm1', baseVersion: 1 },
    { operationId: 'op-known', entityType: 'machine', entityId: 'm2', baseVersion: 1 },
    { operationId: 'op-conflict', entityType: 'machine', entityId: 'm3', baseVersion: 1 },
    { operationId: 'op-ok', entityType: 'machine', entityId: 'm4', baseVersion: 2 }
  ];
  const known = new Set(['op-known']);
  const versions = new Map([['machine:m3', 3], ['machine:m4', 2]]);
  const plan = planReconciliation(local, known, versions);
  assert.deepEqual(plan.toApply.map((o) => o.operationId), ['op-1', 'op-ok']);
  assert.deepEqual(plan.duplicates, ['op-1', 'op-known']);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].operationId, 'op-conflict');
});