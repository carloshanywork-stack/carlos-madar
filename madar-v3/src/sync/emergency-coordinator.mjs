import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

export const EMERGENCY_MODES = Object.freeze([
  'normal_connected',
  'internet_outage_local_up',
  'primary_down_cloud_up',
  'lan_coordinator_only',
  'fully_isolated'
]);

const LAN_CIPHER_ALGO = 'aes-256-gcm';
const LAN_IV_BYTES = 12;

export function evaluateEmergencyMode({
  internetReachable = false,
  cloudApiReachable = false,
  localServerReachable = false,
  lanPeersReachable = false
} = {}) {
  if (internetReachable && cloudApiReachable && localServerReachable) {
    return Object.freeze({ mode: 'normal_connected', writesAllowed: true, requiresCoordinator: false, syncTarget: 'cloud_and_local' });
  }
  if (!internetReachable && localServerReachable) {
    return Object.freeze({ mode: 'internet_outage_local_up', writesAllowed: true, requiresCoordinator: false, syncTarget: 'local_server' });
  }
  if (!localServerReachable && internetReachable && cloudApiReachable) {
    return Object.freeze({ mode: 'primary_down_cloud_up', writesAllowed: true, requiresCoordinator: false, syncTarget: 'cloud_api' });
  }
  if (!internetReachable && !localServerReachable && lanPeersReachable) {
    return Object.freeze({ mode: 'lan_coordinator_only', writesAllowed: true, requiresCoordinator: true, syncTarget: 'lan_coordinator' });
  }
  return Object.freeze({ mode: 'fully_isolated', writesAllowed: true, requiresCoordinator: false, syncTarget: 'local_encrypted_queue' });
}

export function electTemporaryCoordinator(peers, { nowMs = Date.now(), leaseMs = 30_000 } = {}) {
  if (!Array.isArray(peers)) throw new TypeError('peers must be an array');
  const eligible = peers.filter((p) =>
    p &&
    p.platform === 'windows' &&
    p.approved === true &&
    typeof p.deviceId === 'string' && p.deviceId.trim().length > 0 &&
    Number.isFinite(p.lastHeartbeatMs) &&
    (nowMs - p.lastHeartbeatMs) <= leaseMs
  );
  if (eligible.length === 0) return null;
  eligible.sort((a, b) => {
    const prioDiff = (Number(b.priority) || 0) - (Number(a.priority) || 0);
    if (prioDiff !== 0) return prioDiff;
    const roleDiff = (b.role === 'admin' ? 1 : 0) - (a.role === 'admin' ? 1 : 0);
    if (roleDiff !== 0) return roleDiff;
    return a.deviceId.localeCompare(b.deviceId);
  });
  const winner = eligible[0];
  return Object.freeze({
    coordinatorDeviceId: winner.deviceId,
    electedAtMs: nowMs,
    leaseExpiresAtMs: nowMs + leaseMs,
    epoch: (Number(winner.currentEpoch) || 0) + 1,
    activePeerCount: eligible.length
  });
}

export function resolveSplitBrain(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const valid = candidates.filter((c) => c && typeof c.coordinatorDeviceId === 'string' && Number.isFinite(c.epoch));
  if (valid.length === 0) return null;
  valid.sort((a, b) => {
    if (b.epoch !== a.epoch) return b.epoch - a.epoch;
    const prioDiff = (Number(b.priority) || 0) - (Number(a.priority) || 0);
    if (prioDiff !== 0) return prioDiff;
    const roleDiff = (b.role === 'admin' ? 1 : 0) - (a.role === 'admin' ? 1 : 0);
    if (roleDiff !== 0) return roleDiff;
    return a.coordinatorDeviceId.localeCompare(b.coordinatorDeviceId);
  });
  const winner = valid[0];
  const demoted = valid.slice(1).map((c) => c.coordinatorDeviceId);
  return Object.freeze({
    winnerDeviceId: winner.coordinatorDeviceId,
    winningEpoch: winner.epoch,
    demotedDeviceIds: Object.freeze(demoted),
    splitBrainDetected: demoted.length > 0
  });
}

export function encryptLanEnvelope(keyBuffer, payload, { senderDeviceId, epoch = 1 } = {}) {
  if (!Buffer.isBuffer(keyBuffer) || keyBuffer.length !== 32) {
    throw new TypeError('LAN encryption requires a 32-byte key buffer');
  }
  if (typeof senderDeviceId !== 'string' || !senderDeviceId.trim()) {
    throw new TypeError('senderDeviceId is required for LAN envelope authentication');
  }
  const iv = randomBytes(LAN_IV_BYTES);
  const aad = Buffer.from(`MADAR-V3-LAN:${senderDeviceId}:${epoch}`, 'utf8');
  const cipher = createCipheriv(LAN_CIPHER_ALGO, keyBuffer, iv);
  cipher.setAAD(aad);
  const plaintext = Buffer.from(JSON.stringify(payload ?? {}), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Object.freeze({
    version: 1,
    senderDeviceId,
    epoch: Number(epoch),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64')
  });
}

export function decryptLanEnvelope(keyBuffer, envelope, { minEpoch = 1 } = {}) {
  if (!Buffer.isBuffer(keyBuffer) || keyBuffer.length !== 32) {
    throw new TypeError('LAN decryption requires a 32-byte key buffer');
  }
  if (!envelope || envelope.version !== 1 || typeof envelope.senderDeviceId !== 'string'
      || typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.ciphertext !== 'string') {
    throw new DomainError('LAN_ENVELOPE_INVALID', 400, 'رسالة الشبكة المحلية غير صالحة.');
  }
  const epoch = Number(envelope.epoch);
  if (!Number.isFinite(epoch) || epoch < minEpoch) {
    throw new DomainError('LAN_EPOCH_STALE', 409, 'رسالة المنسق قديمة (split-brain protection).');
  }
  const aad = Buffer.from(`MADAR-V3-LAN:${envelope.senderDeviceId}:${epoch}`, 'utf8');
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64');
  try {
    const decipher = createDecipheriv(LAN_CIPHER_ALGO, keyBuffer, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return Object.freeze({
      senderDeviceId: envelope.senderDeviceId,
      epoch,
      payload: JSON.parse(plaintext.toString('utf8'))
    });
  } catch {
    throw new DomainError('LAN_ENVELOPE_AUTH_FAILED', 403, 'فشل التحقق من تشفير أو سلامة رسالة الشبكة المحلية.');
  }
}

export function guardOfflineInvoiceCounter({
  currentNumber,
  rangeStart = 1,
  rangeEnd,
  lastPersistedHighWaterMark = 0
} = {}) {
  const num = Number(currentNumber);
  const start = Number(rangeStart);
  const end = Number(rangeEnd);
  const hwm = Number(lastPersistedHighWaterMark);
  if (!Number.isSafeInteger(num) || !Number.isSafeInteger(end) || num < start) {
    return Object.freeze({ allowed: false, code: 'COUNTER_INVALID', nextHighWaterMark: hwm });
  }
  if (num <= hwm) {
    return Object.freeze({ allowed: false, code: 'COUNTER_ROLLBACK_DETECTED', nextHighWaterMark: hwm });
  }
  if (num > end) {
    return Object.freeze({ allowed: false, code: 'RANGE_EXHAUSTED', nextHighWaterMark: hwm });
  }
  return Object.freeze({ allowed: true, code: 'OK', allocatedNumber: num, nextHighWaterMark: num });
}

export function evaluateQuotaFallback({
  cloudQuotaExhausted = false,
  storageFreePercent = 100,
  apiErrorsLast5m = 0
} = {}) {
  const free = Number(storageFreePercent);
  if (Number.isFinite(free) && free <= 5) {
    return Object.freeze({
      mode: 'storage_critical_readonly',
      allowNewWrites: false,
      allowNewAttachments: false,
      warningCode: 'LOW_STORAGE_CRITICAL'
    });
  }
  if (cloudQuotaExhausted || Number(apiErrorsLast5m) >= 5) {
    return Object.freeze({
      mode: 'local_first_fallback',
      allowNewWrites: true,
      allowNewAttachments: free > 10,
      warningCode: cloudQuotaExhausted ? 'CLOUD_QUOTA_EXHAUSTED' : 'CLOUD_UNSTABLE_FALLBACK'
    });
  }
  if (Number.isFinite(free) && free <= 10) {
    return Object.freeze({
      mode: 'normal_low_space_warning',
      allowNewWrites: true,
      allowNewAttachments: true,
      warningCode: 'LOW_STORAGE_WARNING'
    });
  }
  return Object.freeze({
    mode: 'normal',
    allowNewWrites: true,
    allowNewAttachments: true,
    warningCode: null
  });
}

export function planReconciliation(localOperations, knownServerOperationIds, serverEntityVersions = new Map()) {
  const seenLocal = new Set();
  const known = knownServerOperationIds instanceof Set ? knownServerOperationIds : new Set(knownServerOperationIds ?? []);
  const toApply = [];
  const duplicates = [];
  const conflicts = [];

  for (const op of localOperations ?? []) {
    if (!op || typeof op.operationId !== 'string') continue;
    if (seenLocal.has(op.operationId) || known.has(op.operationId)) {
      duplicates.push(op.operationId);
      continue;
    }
    seenLocal.add(op.operationId);
    const key = `${op.entityType}:${op.entityId}`;
    const serverVer = serverEntityVersions instanceof Map ? serverEntityVersions.get(key) : serverEntityVersions?.[key];
    if (serverVer !== undefined && op.baseVersion !== undefined && Number(serverVer) > Number(op.baseVersion)) {
      conflicts.push({
        operationId: op.operationId,
        entityType: op.entityType,
        entityId: op.entityId,
        localBaseVersion: Number(op.baseVersion),
        serverVersion: Number(serverVer)
      });
      continue;
    }
    toApply.push(op);
  }

  return Object.freeze({ toApply, duplicates, conflicts });
}

export function createEmergencyCoordinatorRuntime({ leaseMs = 30_000 } = {}) {
  const peers = new Map();
  let currentElection = null;
  let lastNetworkState = {
    internetReachable: false,
    cloudApiReachable: false,
    localServerReachable: true,
    lanPeersReachable: false
  };
  let lastQuotaState = { cloudQuotaExhausted: false, storageFreePercent: 100, apiErrorsLast5m: 0 };

  function registerHeartbeat(peer, nowMs = Date.now()) {
    if (!peer || typeof peer.deviceId !== 'string' || !peer.deviceId.trim()) {
      throw new DomainError('INVALID_PEER', 400, 'بيانات الجهاز غير صالحة.');
    }
    const existing = peers.get(peer.deviceId);
    const entry = Object.freeze({
      deviceId: peer.deviceId.trim(),
      platform: peer.platform === 'windows' ? 'windows' : 'android',
      role: peer.role ?? 'rep',
      approved: peer.approved === true,
      priority: Number(peer.priority) || 0,
      host: typeof peer.host === 'string' ? peer.host : null,
      port: Number.isFinite(Number(peer.port)) ? Number(peer.port) : null,
      currentEpoch: Math.max(Number(existing?.currentEpoch) || 0, Number(peer.currentEpoch) || 0),
      lastHeartbeatMs: nowMs
    });
    peers.set(entry.deviceId, entry);
    currentElection = electTemporaryCoordinator(Array.from(peers.values()), { nowMs, leaseMs });
    return getStatus(nowMs);
  }

  function pruneExpiredPeers(nowMs = Date.now()) {
    for (const [id, peer] of peers.entries()) {
      if ((nowMs - peer.lastHeartbeatMs) > leaseMs * 2) {
        peers.delete(id);
      }
    }
    currentElection = electTemporaryCoordinator(Array.from(peers.values()), { nowMs, leaseMs });
    return currentElection;
  }

  function updateNetworkState(state = {}, nowMs = Date.now()) {
    lastNetworkState = { ...lastNetworkState, ...state, lanPeersReachable: peers.size > 0 };
    return getStatus(nowMs);
  }

  function updateQuotaState(state = {}, nowMs = Date.now()) {
    lastQuotaState = { ...lastQuotaState, ...state };
    return getStatus(nowMs);
  }

  function getStatus(nowMs = Date.now()) {
    const activePeers = Array.from(peers.values()).filter((p) => (nowMs - p.lastHeartbeatMs) <= leaseMs);
    const emergency = evaluateEmergencyMode({
      ...lastNetworkState,
      lanPeersReachable: activePeers.some((p) => p.platform === 'windows' && p.approved)
    });
    const quota = evaluateQuotaFallback(lastQuotaState);
    if (!currentElection || currentElection.leaseExpiresAtMs <= nowMs) {
      currentElection = electTemporaryCoordinator(Array.from(peers.values()), { nowMs, leaseMs });
    }
    return Object.freeze({
      mode: emergency.mode,
      writesAllowed: emergency.writesAllowed && quota.allowNewWrites,
      requiresCoordinator: emergency.requiresCoordinator,
      syncTarget: emergency.syncTarget,
      coordinator: currentElection,
      quota,
      activePeerCount: activePeers.length,
      peers: activePeers,
      checkedAt: new Date(nowMs).toISOString()
    });
  }

  return Object.freeze({
    registerHeartbeat,
    pruneExpiredPeers,
    updateNetworkState,
    updateQuotaState,
    planReconciliation,
    resolveSplitBrain,
    getStatus
  });
}