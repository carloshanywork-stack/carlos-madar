import test from 'node:test';
import assert from 'node:assert/strict';
import { getDashboardOverview, getTreasuryOverview, listSalesInvoicesOverview, listWorkshopOrdersAdmin } from '../../src/dashboard/overview-query-service.mjs';
import { openLocalV3Database } from '../../src/db/local-runtime-database.mjs';

test('dashboard overview, invoices, treasury, and workshop queries read live demo dataset', async () => {
  const pool = await openLocalV3Database({ databaseName: 'madar_v3_demo' });
  try {
    const admin = { userId: 'demo-admin', permissions: ['users.manage', 'finance.manage', 'workshop.production'] };
    const overview = await getDashboardOverview(pool, admin);
    assert.equal(overview.operations.clients, 30);
    assert.equal(overview.operations.machines, 500);
    assert.equal(overview.finance.invoiceCount, 150);

    const worker = { userId: 'demo-worker', permissions: ['workshop.production'] };
    const workerOverview = await getDashboardOverview(pool, worker);
    assert.equal(workerOverview.finance, null);

    const inv = await listSalesInvoicesOverview(pool, admin, { limit: 10 });
    assert.equal(inv.invoices.length, 10);
    assert.ok(inv.invoices.every((row) => /^\d+$/.test(row.paid_piasters) && /^\d+$/.test(row.remaining_piasters)));

    const tr = await getTreasuryOverview(pool, admin, { limit: 10 });
    assert.equal(tr.totals.totalEntries, 500);
    assert.equal(tr.entries.length, 10);

    const wo = await listWorkshopOrdersAdmin(pool, admin, { limit: 10 });
    assert.equal(wo.orders.length, 10);
  } finally {
    await pool.end();
  }
});
