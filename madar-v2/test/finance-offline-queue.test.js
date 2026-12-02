import assert from 'node:assert/strict';
import test from 'node:test';

// Set up mock window and localStorage for Node test environment
const storage = new Map();
let failWrites = false;
globalThis.window = {
  localStorage: {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, val) => {
      if (failWrites) throw new Error('QuotaExceededError');
      storage.set(key, String(val));
    },
    removeItem: (key) => storage.delete(key),
    clear: () => storage.clear(),
  },
  dispatchEvent: () => true,
  addEventListener: () => {},
  removeEventListener: () => {},
};

const {
  getFinanceQueue,
  enqueueFinanceOperation,
  removeFinanceQueueItem,
  clearFinanceQueue,
  syncFinanceQueue,
} = await import('../client/src/modules/finance/finance-offline-queue.js');

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('finance offline queue enqueues, reads, and removes items cleanly', () => {
  clearFinanceQueue();
  assert.equal(getFinanceQueue().length, 0);

  const item1 = enqueueFinanceOperation({
    type: 'treasury_entry',
    label: 'حركة خزينة (إيراد 500 ج.م)',
    endpoint: '/api/finance/treasury/entries',
    payload: { kind: 'income', category: 'مبيعات', amountCents: 50000 },
  });

  assert.ok(item1.id);
  assert.equal(item1.status, 'queued');
  assert.equal(getFinanceQueue().length, 1);
  assert.equal(getFinanceQueue()[0].label, 'حركة خزينة (إيراد 500 ج.م)');

  const item2 = enqueueFinanceOperation({
    type: 'purchase_invoice',
    label: 'فاتورة شراء: مورد الأمل',
    endpoint: '/api/finance/invoices/purchase',
    payload: { supplier: 'الأمل', items: [] },
  });

  assert.equal(getFinanceQueue().length, 2);

  removeFinanceQueueItem(item1.id);
  assert.equal(getFinanceQueue().length, 1);
  assert.equal(getFinanceQueue()[0].id, item2.id);

  clearFinanceQueue();
  assert.equal(getFinanceQueue().length, 0);
});

test('syncFinanceQueue processes queued items and handles network vs business errors', async () => {
  clearFinanceQueue();

  const { api, ApiError } = await import('../client/src/lib/api.js');
  const originalPost = api.post;

  try {
    enqueueFinanceOperation({
      type: 'treasury_entry',
      label: 'حركة ناجحة',
      endpoint: '/api/finance/treasury/entries',
      payload: { amountCents: 1000 },
    });

    enqueueFinanceOperation({
      type: 'purchase_invoice',
      label: 'حركة خطأ تحقق',
      endpoint: '/api/finance/invoices/purchase',
      payload: { supplier: '' },
    });

    api.post = async (path, body) => {
      if (path === '/api/finance/treasury/entries') {
        return { ok: true, id: 101 };
      }
      throw new ApiError('المورد مطلوب', 400, { error: 'SUPPLIER_REQUIRED' });
    };

    const res = await syncFinanceQueue();
    assert.equal(res.syncedCount, 1);
    assert.equal(res.failedCount, 1);
    assert.equal(res.remainingCount, 1);

    const remaining = getFinanceQueue();
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].status, 'failed');
    assert.match(remaining[0].lastError, /المورد مطلوب/);
  } finally {
    api.post = originalPost;
    clearFinanceQueue();
  }
});

test('a queued settlement is pinned to one operationId across offline retries', async () => {
  clearFinanceQueue();
  const { api, ApiError } = await import('../client/src/lib/api.js');
  const originalPost = api.post;
  const requests = [];
  try {
    const queued = enqueueFinanceOperation({
      type: 'sales_receipt',
      label: 'سند قبض 1500 ج.م',
      endpoint: '/api/finance/invoices/7/receipt',
      payload: { amountCents: 150000, notes: 'دفعة أولى' },
    });
    const pinnedId = queued.payload.operationId;
    assert.match(pinnedId, UUID_V4, 'Enqueuing a settlement must pin a retry identifier.');
    assert.equal(getFinanceQueue()[0].payload.operationId, pinnedId);

    api.post = async (path, body) => {
      requests.push({ path, body });
      throw new ApiError('الخادم غير متاح حالياً', 0, null);
    };
    const offlineAttempt = await syncFinanceQueue();
    assert.equal(offlineAttempt.syncedCount, 0);
    assert.equal(offlineAttempt.remainingCount, 1);
    const stored = getFinanceQueue()[0];
    assert.equal(stored.status, 'queued');
    assert.equal(stored.payload.operationId, pinnedId, 'A failed attempt must keep the same identifier.');

    api.post = async (path, body) => {
      requests.push({ path, body });
      return { invoice: { remaining_cents: 850000 }, treasuryEntry: { id: 41 } };
    };
    const recovered = await syncFinanceQueue();
    assert.equal(recovered.syncedCount, 1);
    assert.equal(getFinanceQueue().length, 0);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].body.operationId, pinnedId,
      'The retry must replay the original operation instead of paying twice.');
    assert.equal(requests[1].body.amountCents, 150000);
  } finally {
    api.post = originalPost;
    clearFinanceQueue();
  }
});

test('a legacy queued settlement without an identifier is pinned before its first send', async () => {
  clearFinanceQueue();
  const { api } = await import('../client/src/lib/api.js');
  const originalPost = api.post;
  const requests = [];
  try {
    storage.set('madar-finance-offline-queue', JSON.stringify([{
      id: 'legacy-settlement-1',
      type: 'purchase_payment',
      label: 'سند صرف مورد',
      endpoint: '/api/finance/invoices/9/payment',
      payload: { amountCents: 250000 },
      createdAt: new Date().toISOString(),
      status: 'queued',
      attempts: 3,
    }]));

    api.post = async (path, body) => {
      requests.push({ path, body });
      return { invoice: { remaining_cents: 0 }, treasuryEntry: { id: 42 } };
    };
    const result = await syncFinanceQueue();
    assert.equal(result.syncedCount, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].path, '/api/finance/invoices/9/payment');
    assert.match(requests[0].body.operationId, UUID_V4,
      'An item queued before the identifier existed must still be resent exactly once.');
  } finally {
    api.post = originalPost;
    clearFinanceQueue();
  }
});

test('treasury and invoice-entry queue items never receive a settlement identifier', () => {
  clearFinanceQueue();
  const treasury = enqueueFinanceOperation({
    type: 'treasury_entry',
    endpoint: '/api/finance/treasury/entries',
    payload: { kind: 'income', category: 'مبيعات', amountCents: 1000 },
  });
  const purchase = enqueueFinanceOperation({
    type: 'purchase_invoice',
    endpoint: '/api/finance/invoices/purchase',
    payload: { supplier: 'مورد', items: [] },
  });
  assert.equal(treasury.payload.operationId, undefined);
  assert.equal(purchase.payload.operationId, undefined);
  clearFinanceQueue();
});

test('a settlement is never sent when its identifier cannot be persisted first', async () => {
  clearFinanceQueue();
  const { api } = await import('../client/src/lib/api.js');
  const originalPost = api.post;
  const requests = [];
  api.post = async (path, body) => {
    requests.push({ path, body });
    return { invoice: { remaining_cents: 0 }, treasuryEntry: { id: 43 } };
  };
  try {
    // A legacy item has no identifier yet; the identifier is only created right
    // before dispatch, and that write is what storage refuses here.
    storage.set('madar-finance-offline-queue', JSON.stringify([{
      id: 'legacy-settlement-no-storage',
      type: 'sales_receipt',
      label: 'سند قبض بلا تخزين',
      endpoint: '/api/finance/invoices/11/receipt',
      payload: { amountCents: 90000 },
      createdAt: new Date().toISOString(),
      status: 'queued',
      attempts: 0,
    }]));

    failWrites = true;
    const blocked = await syncFinanceQueue();
    assert.equal(blocked.syncedCount, 0);
    assert.equal(blocked.failedCount, 1);
    assert.equal(requests.length, 0, 'No settlement may leave without a durable retry identifier.');
    assert.equal(blocked.remainingCount, 1);

    failWrites = false;
    const recovered = await syncFinanceQueue();
    assert.equal(recovered.syncedCount, 1, 'Once storage accepts the write the item is delivered.');
    assert.equal(requests.length, 1);
    assert.match(requests[0].body.operationId, UUID_V4);
    assert.equal(requests[0].body.amountCents, 90000);
  } finally {
    failWrites = false;
    api.post = originalPost;
    clearFinanceQueue();
  }
});
