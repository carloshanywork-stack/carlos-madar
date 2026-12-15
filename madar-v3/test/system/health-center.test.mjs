import test from 'node:test';
import assert from 'node:assert/strict';
import { getSystemHealthCenter } from '../../src/system/health-center-service.mjs';
import { openLocalV3Database } from '../../src/db/local-runtime-database.mjs';

test('health center rejects unauthorized principals', async () => {
  await assert.rejects(
    () => getSystemHealthCenter({ query: async () => ({ rows: [] }) }, { userId: 'u1', permissions: ['visit.create'] }),
    (err) => err.code === 'FORBIDDEN'
  );
});

test('health center inspects isolated madar_v3_demo database cleanly', async () => {
  const pool = await openLocalV3Database({ databaseName: 'madar_v3_demo' });
  try {
    const report = await getSystemHealthCenter(pool, { userId: 'demo-admin', permissions: ['users.manage'] });
    assert.equal(report.mode, 'isolated-local-v3');
    assert.equal(report.externalMonitoring, 'disabled');
    assert.equal(report.database.name, 'madar_v3_demo');
    assert.equal(report.counts.clients, 30);
    assert.equal(report.counts.machines, 500);
    assert.equal(report.counts.invoices, 150);
    assert.equal(report.counts.treasury_entries, 500);
    assert.equal(report.counts.workshop_orders, 100);
    assert.equal(report.integrity.unbalanced_journals, 0);
    assert.equal(report.integrity.orphan_cards, 0);
  } finally {
    await pool.end();
  }
});
