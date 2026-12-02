import { api } from '../../lib/api.js';
import { createFinanceOperationId, isFinanceOperationId } from './finance-operation-id.js';

const STORAGE_KEY = 'madar-finance-offline-queue';
const SETTLEMENT_ENDPOINT_PATTERN = /^\/api\/finance\/invoices\/[1-9]\d*\/(?:receipt|payment)(?:\?.*)?$/;
let isSyncing = false;

function generateId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return 'fin-' + Date.now() + '-' + Math.random().toString(36).slice(2, 9);
}

export function getFinanceQueue() {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (err) {
    console.warn('Could not read finance offline queue:', err);
    return [];
  }
}

function persistQueue(queue) {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(queue));
    window.dispatchEvent(new CustomEvent('madar-finance-queue-updated', { detail: { queue } }));
    return true;
  } catch (err) {
    console.error('Could not persist finance offline queue:', err);
    return false;
  }
}

export function isSettlementEndpoint(endpoint) {
  return typeof endpoint === 'string' && SETTLEMENT_ENDPOINT_PATTERN.test(endpoint);
}

/**
 * Pin exactly one retry identifier on a queued settlement. This runs when the
 * item is enqueued and again immediately before dispatch, so items queued by
 * older clients still gain an identifier and every retry of the same item
 * sends the identical value. Returns true when the payload changed.
 */
export function pinSettlementOperationId(item) {
  if (!item || !isSettlementEndpoint(item.endpoint)) return false;
  if (!item.payload || typeof item.payload !== 'object' || Array.isArray(item.payload)) return false;
  if (isFinanceOperationId(item.payload.operationId)) return false;
  item.payload = { ...item.payload, operationId: createFinanceOperationId() };
  return true;
}

export function enqueueFinanceOperation({ type, label, endpoint, payload }) {
  const item = {
    id: generateId(),
    type,
    label: label || 'معاملة مالية',
    endpoint,
    payload,
    createdAt: new Date().toISOString(),
    status: 'queued',
    attempts: 0,
  };
  pinSettlementOperationId(item);
  const current = getFinanceQueue();
  const updated = [...current, item];
  persistQueue(updated);
  return item;
}

export function removeFinanceQueueItem(id) {
  const current = getFinanceQueue();
  const updated = current.filter((item) => item.id !== id);
  persistQueue(updated);
}

export function clearFinanceQueue() {
  persistQueue([]);
}

export async function syncFinanceQueue(onProgress) {
  if (isSyncing) return { status: 'already_syncing' };
  isSyncing = true;

  try {
    let queue = getFinanceQueue();
    if (queue.length === 0) return { syncedCount: 0, failedCount: 0, remainingCount: 0 };

    let syncedCount = 0;
    let failedCount = 0;

    for (const item of [...queue]) {
      if (item.status === 'syncing') continue;

      try {
        // A settlement must have its retry identifier on disk before the request
        // leaves, otherwise a lost response could be retried with a new one.
        if (pinSettlementOperationId(item) && !persistQueue(queue)) {
          failedCount += 1;
          item.status = 'failed';
          item.lastError = 'تعذر حفظ معرف العملية قبل الإرسال؛ لم تُرسل المعاملة.';
          continue;
        }
      } catch (err) {
        failedCount += 1;
        item.status = 'failed';
        item.lastError = err.message || 'تعذر إنشاء معرف إعادة آمن للعملية.';
        persistQueue(queue);
        continue;
      }

      item.status = 'syncing';
      item.attempts = (item.attempts || 0) + 1;
      persistQueue(queue);
      onProgress?.(item);

      try {
        await api.post(item.endpoint, item.payload);
        syncedCount += 1;
        queue = queue.filter((q) => q.id !== item.id);
        persistQueue(queue);
      } catch (err) {
        if (!err.status || err.status === 0 || err.status >= 500) {
          item.status = 'queued';
          item.lastError = 'الخادم غير متاح حالياً؛ ستتم إعادة المحاولة تلقائياً عند الاتصال.';
          persistQueue(queue);
          break;
        } else {
          failedCount += 1;
          item.status = 'failed';
          item.lastError = err.message || `خطأ (${err.status})`;
          persistQueue(queue);
        }
      }
    }

    const remaining = getFinanceQueue();
    return { syncedCount, failedCount, remainingCount: remaining.length };
  } finally {
    isSyncing = false;
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    void syncFinanceQueue();
  });
}
