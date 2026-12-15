import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createApiServer } from '../../apps/api/server.mjs';
import { createV3ApiIntegrations } from '../../apps/api/integrations.mjs';
import { openLocalV3Database } from '../../src/db/local-runtime-database.mjs';
import { createPostgresTransactionAdapter } from '../../src/db/postgres-transaction-adapter.mjs';

test('live API serves dashboard, invoices, treasury, workshop, and health center from madar_v3_demo', async () => {
  const pool = await openLocalV3Database({ databaseName: 'madar_v3_demo' });
  const adapter = createPostgresTransactionAdapter(pool);
  const integrations = createV3ApiIntegrations(adapter);
  const server = createApiServer({
    MADAR_V3_MODE: 'local-test',
    MADAR_V3_HOST: '127.0.0.1',
    MADAR_V3_API_PORT: '4174',
    MADAR_V3_WEB_PORT: '4173',
    MADAR_V3_DATA_ROOT: './.local-data'
  }, integrations);

  let sessionId = null;
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // Unauthenticated health center must return 401
    const unauth = await fetch(`${base}/api/v3/admin/health-center`);
    assert.equal(unauth.status, 401);

    // Create temporary session for demo.admin1
    const userRes = await pool.query(`SELECT id FROM users WHERE login = 'demo.admin1' LIMIT 1`);
    assert.equal(userRes.rows.length, 1);
    const devRes = await pool.query(`SELECT id FROM devices WHERE owner_user_id = $1 AND status = 'approved' LIMIT 1`, [userRes.rows[0].id]);
    assert.equal(devRes.rows.length, 1);

    const rawToken = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(rawToken).digest('hex');
    sessionId = randomUUID();
    await pool.query(
      `INSERT INTO sessions (id, user_id, device_id, token_hash, issued_at, expires_at)
       VALUES ($1,$2,$3,$4,NOW(),NOW() + interval '10 minutes')`,
      [sessionId, userRes.rows[0].id, devRes.rows[0].id, tokenHash]
    );
    const headers = { authorization: `Bearer ${rawToken}` };

    const overviewRes = await fetch(`${base}/api/v3/dashboard/overview`, { headers });
    assert.equal(overviewRes.status, 200);
    const overview = await overviewRes.json();
    assert.equal(overview.operations.clients, 30);
    assert.equal(overview.operations.machines, 500);
    assert.equal(overview.finance.invoiceCount, 150);

    const invRes = await fetch(`${base}/api/v3/sales/invoices?limit=5`, { headers });
    assert.equal(invRes.status, 200);
    const inv = await invRes.json();
    assert.equal(inv.invoices.length, 5);

    const trRes = await fetch(`${base}/api/v3/treasury/overview?limit=5`, { headers });
    assert.equal(trRes.status, 200);
    const tr = await trRes.json();
    assert.equal(tr.totals.totalEntries, 500);

    const wkRes = await fetch(`${base}/api/v3/workshop/orders/admin?limit=5`, { headers });
    assert.equal(wkRes.status, 200);
    const wk = await wkRes.json();
    assert.equal(wk.orders.length, 5);

    const hcRes = await fetch(`${base}/api/v3/admin/health-center`, { headers });
    assert.equal(hcRes.status, 200);
    const hc = await hcRes.json();
    assert.equal(hc.database.name, 'madar_v3_demo');
    assert.equal(hc.integrity.unbalanced_journals, 0);
  } finally {
    if (sessionId) await pool.query('DELETE FROM sessions WHERE id = $1', [sessionId]).catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  }
});
