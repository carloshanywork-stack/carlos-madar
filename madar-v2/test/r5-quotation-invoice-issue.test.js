import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';

// R5 acceptance: approval issues one sales invoice and one workshop order in a
// single transaction, with optional 14% tax stored to the smallest unit, unique
// links, idempotent retries/concurrency, no partial documents on failure, the
// legacy conversion contract preserved, and an explicit legacy billing mode so
// old documents are never invoiced twice.

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'madar-v2-r5-'));
process.env.MADAR_V2_DATABASE_PATH = join(temporaryDirectory, 'data', 'r5.sqlite');
process.env.MADAR_V2_STORAGE_ROOT = join(temporaryDirectory, 'storage');
process.env.NODE_ENV = 'test';
process.env.MADAR_REP_MIN_SUPPORTED_VERSION_CODE = '0';

const [{ app }, { db }, init] = await Promise.all([
  import('../server/app.js'),
  import('../server/database/connection.js'),
  import('../server/database/init.js'),
]);

const adminPassword = 'r5-test-admin-password';
init.initializeDatabase({ initialAdminPassword: adminPassword });

const clientId = Number(db.prepare(`INSERT INTO clients (code, name) VALUES ('R5-CLIENT', 'عميل فوترة R5')`)
  .run().lastInsertRowid);
const employeeId = Number(db.prepare(`INSERT INTO employees (name, department, active) VALUES ('فني R5', 'Workshop', 1)`)
  .run().lastInsertRowid);

function setIssueFlag(value) {
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('quotation_issue_documents', ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`).run(value);
}

function provisionTaxMapping() {
  db.prepare(`INSERT OR IGNORE INTO accounts (code, name, account_type, system_key)
    VALUES ('2100', 'ضريبة القيمة المضافة المستحقة', 'liability', 'tax_payable')`).run();
  db.prepare(`INSERT OR REPLACE INTO account_mappings (mapping_key, account_id, approved)
    SELECT 'tax_payable', id, 1 FROM accounts WHERE code = '2100'`).run();
}

function removeTaxMapping() {
  db.prepare("DELETE FROM account_mappings WHERE mapping_key = 'tax_payable'").run();
}

let server;
let baseUrl;
let adminCookie;

function request(path, { method = 'GET', body } = {}) {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie: adminCookie },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test.before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: adminPassword }),
  });
  assert.equal(login.status, 200);
  adminCookie = (login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie'))?.split(';', 1)[0];
});

async function createQuote({ netCents = 100000, taxRateBps = 1400, title = 'عرض فوترة R5' } = {}) {
  const response = await request('/api/workshop/quotations', {
    method: 'POST',
    body: {
      clientId,
      title,
      productType: 'custom_signage',
      specifications: {},
      targetMargin: 0.25,
      manualNetSalePriceCents: netCents,
      salesTaxRateBps: taxRateBps,
    },
  });
  const body = await response.json();
  assert.equal(response.status, 201, JSON.stringify(body));
  return body;
}

function journalFor(invoiceId) {
  const entry = db.prepare('SELECT * FROM journal_entries WHERE source_key = ?').get(`sales_invoice:${invoiceId}`);
  if (!entry) return null;
  const lines = db.prepare(`SELECT a.system_key, l.debit_cents, l.credit_cents
    FROM journal_lines l JOIN accounts a ON a.id = l.account_id
    WHERE l.journal_entry_id = ? ORDER BY l.line_number`).all(entry.id);
  return { entry, lines };
}

test('tax scenario: approval issues one invoice and one order, stores net/tax/total and posts a balanced VAT journal', async () => {
  provisionTaxMapping();
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'quotation_issue_documents'").get().value, '1');
  const quote = await createQuote();
  const beforeApproval = await (await request(`/api/workshop/quotations/${quote.id}`)).json();
  assert.equal(beforeApproval.status, 'draft');
  assert.equal(beforeApproval.documents, null, 'saving a quote alone does not issue an invoice or workshop order');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM invoices WHERE quotation_id = ?').get(quote.id).count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM workshop_orders WHERE quotation_id = ?').get(quote.id).count, 0);

  const response = await request(`/api/workshop/quotations/${quote.id}/approve`, { method: 'POST', body: {} });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.status, 'converted_to_order');
  assert.ok(body.documents?.order, 'order was issued');
  assert.ok(body.documents?.invoice, 'invoice was issued');

  const order = body.documents.order;
  const invoice = body.documents.invoice;
  assert.equal(order.billing_mode, 'approval_issue');
  assert.equal(order.sales_invoice_id, invoice.id);
  assert.equal(invoice.subtotal_cents, 100000);
  assert.equal(invoice.tax_cents, 14000, '14% of the net, rounded half-up to cents');
  assert.equal(invoice.total_cents, 114000);
  assert.equal(invoice.remaining_cents, 114000);
  assert.equal(invoice.payment_status, 'unpaid');
  assert.deepEqual(invoice.salesLines.map((line) => ({
    description: line.description,
    quantity: line.quantity,
    unit: line.unit,
    unit_price_cents: line.unit_price_cents,
    line_total_cents: line.line_total_cents,
  })), [{
    description: quote.title,
    quantity: 1,
    unit: 'مشروع',
    unit_price_cents: 100000,
    line_total_cents: 100000,
  }]);
  assert.equal(db.prepare('SELECT quotation_id FROM invoices WHERE id = ?').get(invoice.id).quotation_id, quote.id);

  const stored = db.prepare('SELECT sales_tax_rate_bps, tax_cents, gross_total_cents, status FROM product_quotations WHERE id = ?').get(quote.id);
  assert.deepEqual(stored, { sales_tax_rate_bps: 1400, tax_cents: 14000, gross_total_cents: 114000, status: 'converted_to_order' });

  const journal = journalFor(invoice.id);
  assert.ok(journal, 'journal entry posted in the same transaction');
  assert.equal(journal.entry.total_debit_cents, 114000);
  assert.equal(journal.entry.total_credit_cents, 114000);
  assert.deepEqual(journal.lines, [
    { system_key: 'accounts_receivable', debit_cents: 114000, credit_cents: 0 },
    { system_key: 'sales_revenue', debit_cents: 0, credit_cents: 100000 },
    { system_key: 'tax_payable', debit_cents: 0, credit_cents: 14000 },
  ]);

  // The screen copy matches the stored document and the journal.
  const shown = await (await request(`/api/workshop/quotations/${quote.id}`)).json();
  assert.equal(shown.documents.invoice.total_cents, journal.entry.total_debit_cents);
  assert.equal(shown.documents.invoice.tax_cents, 14000);
  assert.equal(shown.documents.invoice.salesLines[0].line_total_cents, 100000);
  const list = await (await request('/api/finance/invoices?kind=sales')).json();
  const listed = (Array.isArray(list) ? list : list.invoices ?? []).find((item) => item.id === invoice.id);
  assert.ok(listed, 'finance list returns the issued invoice');
  assert.equal(listed.total_cents, 114000);
});

test('quotation screen list returns rows after joining clients with soft-delete columns', async () => {
  const quote = await createQuote({ taxRateBps: 0, title: 'عرض قائمة المرحلة الثانية' });
  const response = await request('/api/workshop/quotations');
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.ok(body.some((row) => row.id === quote.id));
});

test('without tax: the invoice carries no VAT and the journal stays two lines', async () => {
  const quote = await createQuote({ netCents: 100000, taxRateBps: 0, title: 'عرض بدون ضريبة' });
  const response = await request(`/api/workshop/quotations/${quote.id}/approve`, { method: 'POST', body: {} });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  const invoice = body.documents.invoice;
  assert.equal(invoice.subtotal_cents, 100000);
  assert.equal(invoice.tax_cents, 0);
  assert.equal(invoice.total_cents, 100000);
  const journal = journalFor(invoice.id);
  assert.equal(journal.lines.length, 2);
  assert.deepEqual(journal.lines.map((line) => line.system_key), ['accounts_receivable', 'sales_revenue']);
  assert.equal(journal.entry.total_debit_cents, 100000);
});

test('S2 exact 100.00 quote totals and tax rounding match screen, printable invoice line, and journal', async () => {
  const sameLineTitle = 'لوحة مطبوعة معيارية S2';
  const scenarios = [
    { title: sameLineTitle, taxRateBps: 0, taxCents: 0, totalCents: 10000 },
    { title: sameLineTitle, taxRateBps: 1400, taxCents: 1400, totalCents: 11400 },
    { title: 'تقريب الضريبة لأعلى', taxRateBps: 1400, netCents: 10004, taxCents: 1401, totalCents: 11405 },
  ];
  for (const scenario of scenarios) {
    const quote = await createQuote({
      netCents: scenario.netCents ?? 10000,
      taxRateBps: scenario.taxRateBps,
      title: scenario.title,
    });
    const approval = await request(`/api/workshop/quotations/${quote.id}/approve`, { method: 'POST', body: {} });
    const approved = await approval.json();
    assert.equal(approval.status, 200, JSON.stringify(approved));
    const invoice = approved.documents.invoice;
    assert.equal(invoice.subtotal_cents, scenario.netCents ?? 10000);
    assert.equal(invoice.tax_cents, scenario.taxCents);
    assert.equal(invoice.total_cents, scenario.totalCents);
    assert.equal(invoice.salesLines[0].line_total_cents, scenario.netCents ?? 10000);
    assert.equal(invoice.salesLines.some((line) => 'unit_cost_cents' in line), false,
      'the customer-facing invoice line carries no internal cost field');
    const journal = journalFor(invoice.id);
    assert.equal(journal.entry.total_debit_cents, scenario.totalCents);
    assert.equal(journal.entry.total_credit_cents, scenario.totalCents);
    const screen = await (await request(`/api/workshop/quotations/${quote.id}`)).json();
    assert.equal(screen.documents.invoice.subtotal_cents, invoice.subtotal_cents);
    assert.equal(screen.documents.invoice.tax_cents, invoice.tax_cents);
    assert.equal(screen.documents.invoice.total_cents, invoice.total_cents);
    assert.equal(screen.documents.invoice.salesLines[0].description, scenario.title);
    if (scenario.taxRateBps === 0) {
      const invoiceCount = db.prepare('SELECT COUNT(*) AS count FROM invoices WHERE quotation_id = ?').get(quote.id).count;
      const { transitionWorkshopToReady, transitionWorkshopToDelivered } = await import('../server/modules/workshop/service.js');
      db.prepare(`UPDATE workshop_orders SET production_gate_version = 'p4-production-system', production_started_at = CURRENT_TIMESTAMP
        WHERE quotation_id = ?`).run(quote.id);
      const orderId = approved.documents.order.id;
      transitionWorkshopToReady(orderId, {}, 1);
      const delivered = transitionWorkshopToDelivered(orderId, {}, 1);
      assert.equal(delivered.invoice.id, invoice.id);
      assert.equal(db.prepare('SELECT COUNT(*) AS count FROM invoices WHERE quotation_id = ?').get(quote.id).count, invoiceCount,
        'client pickup after production reuses the quotation invoice');
    }
  }
});

test('concurrent approval and a retry after a lost response return the same two documents', async () => {
  const quote = await createQuote({ title: 'اعتماد متزامن R5' });
  const [first, second] = await Promise.all([
    request(`/api/workshop/quotations/${quote.id}/approve`, { method: 'POST', body: {} }),
    request(`/api/workshop/quotations/${quote.id}/approve`, { method: 'POST', body: {} }),
  ]);
  const firstBody = await first.json();
  const secondBody = await second.json();
  assert.equal(first.status, 200, JSON.stringify(firstBody));
  assert.equal(second.status, 200, JSON.stringify(secondBody));
  assert.equal(firstBody.documents.order.id, secondBody.documents.order.id);
  assert.equal(firstBody.documents.invoice.id, secondBody.documents.invoice.id);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM workshop_orders WHERE quotation_id = ?').get(quote.id).c, 1);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM invoices WHERE quotation_id = ?').get(quote.id).c, 1);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM journal_entries WHERE source_key = ?")
    .get(`sales_invoice:${firstBody.documents.invoice.id}`).c, 1);

  const retry = await request(`/api/workshop/quotations/${quote.id}/approve`, { method: 'POST', body: {} });
  const retryBody = await retry.json();
  assert.equal(retryBody.documents.order.id, firstBody.documents.order.id);
  assert.equal(retryBody.documents.invoice.id, firstBody.documents.invoice.id);
});

test('a failure while issuing the invoice rolls the order back and leaves the quotation approvable', async () => {
  const quote = await createQuote({ title: 'فشل جزئي R5' });
  // Approve without issuing (old journey), then switch the flag on.
  setIssueFlag('0');
  const approved = await request(`/api/workshop/quotations/${quote.id}/approve`, { method: 'POST', body: {} });
  assert.equal(approved.status, 200, (await approved.json()).status ?? 'ok');
  setIssueFlag('1');
  removeTaxMapping();

  const response = await request(`/api/workshop/quotations/${quote.id}/convert-to-order`, {
    method: 'POST',
    body: { taxRateBps: 1400 },
  });
  const body = await response.json();
  assert.equal(response.status, 409, JSON.stringify(body));
  assert.equal(body.code, 'VAT_MAPPING_NOT_APPROVED');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM workshop_orders WHERE quotation_id = ?').get(quote.id).c, 0,
    'the order was rolled back with the failed invoice');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM invoices WHERE quotation_id = ?').get(quote.id).c, 0);
  assert.equal(db.prepare('SELECT status FROM product_quotations WHERE id = ?').get(quote.id).status, 'approved',
    'the quotation is unchanged so finance can fix the mapping and retry');

  provisionTaxMapping();
  const retry = await request(`/api/workshop/quotations/${quote.id}/convert-to-order`, {
    method: 'POST',
    body: { taxRateBps: 1400 },
  });
  const retryBody = await retry.json();
  assert.equal(retry.status, 201, JSON.stringify(retryBody));
  assert.equal(retryBody.invoice.tax_cents, 14000);
  assert.equal(retryBody.documents.order.billing_mode, 'approval_issue');
});

test('the legacy journey still converts and invoices at delivery, and the invoice is never duplicated', async () => {
  setIssueFlag('0');
  const quote = await createQuote({ title: 'رحلة قديمة R5', taxRateBps: 0 });
  const approved = await request(`/api/workshop/quotations/${quote.id}/approve`, { method: 'POST', body: {} });
  const approvedBody = await approved.json();
  assert.equal(approvedBody.status, 'approved');
  assert.equal(approvedBody.documents, null, 'old journey issues no documents at approval');

  const converted = await request(`/api/workshop/quotations/${quote.id}/convert-to-order`, {
    method: 'POST',
    body: { technicianIds: [employeeId] },
  });
  const convertedBody = await converted.json();
  assert.equal(converted.status, 201, JSON.stringify(convertedBody));
  const orderId = convertedBody.orderId;
  assert.equal(db.prepare('SELECT billing_mode FROM workshop_orders WHERE id = ?').get(orderId).billing_mode, 'legacy_delivery');

  const { startWorkshopProduction, transitionWorkshopToReady, transitionWorkshopToDelivered } = await import('../server/modules/workshop/service.js');
  db.prepare(`UPDATE workshop_orders SET production_gate_version = 'p4-production-system', production_started_at = CURRENT_TIMESTAMP WHERE id = ?`).run(orderId);
  transitionWorkshopToReady(orderId, {}, 1);
  const delivered = transitionWorkshopToDelivered(orderId, {}, 1);
  assert.equal(delivered.invoice.tax_cents, 0);
  assert.equal(delivered.invoice.total_cents, delivered.invoice.subtotal_cents);

  const { insertSalesInvoiceForWorkshopOrder } = await import('../server/modules/finance/invoices.service.js');
  const reused = insertSalesInvoiceForWorkshopOrder(orderId, 1);
  assert.equal(reused.id, delivered.invoice.id, 'delivery/invoice path returns the existing invoice');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM invoices WHERE workshop_order_id = ? AND kind = ?').get(orderId, 'sales').c, 1);
});

test('rejecting a quotation leaves no financial trace and an approved quotation cannot be rejected', async () => {
  const quote = await createQuote({ title: 'رفض عرض R5' });
  const before = {
    invoices: db.prepare('SELECT COUNT(*) c FROM invoices').get().c,
    orders: db.prepare('SELECT COUNT(*) c FROM workshop_orders').get().c,
    journals: db.prepare('SELECT COUNT(*) c FROM journal_entries').get().c,
  };
  const rejected = await request(`/api/workshop/quotations/${quote.id}/reject`, {
    method: 'POST',
    body: { reason: 'العميل فضّل موردًا آخر' },
  });
  const rejectedBody = await rejected.json();
  assert.equal(rejected.status, 200, JSON.stringify(rejectedBody));
  assert.equal(rejectedBody.status, 'rejected');
  assert.deepEqual({
    invoices: db.prepare('SELECT COUNT(*) c FROM invoices').get().c,
    orders: db.prepare('SELECT COUNT(*) c FROM workshop_orders').get().c,
    journals: db.prepare('SELECT COUNT(*) c FROM journal_entries').get().c,
  }, before);
  const audit = db.prepare(`SELECT new_values_json FROM audit_log WHERE action = 'reject_quotation' AND entity_id = ?`).get(quote.id);
  assert.match(audit.new_values_json, /مورد/);

  const approveRejected = await request(`/api/workshop/quotations/${quote.id}/approve`, { method: 'POST', body: {} });
  assert.equal(approveRejected.status, 409);

  const approvedQuote = await createQuote({ title: 'رفض عرض معتمد' });
  setIssueFlag('0');
  await request(`/api/workshop/quotations/${approvedQuote.id}/approve`, { method: 'POST', body: {} });
  const forbidden = await request(`/api/workshop/quotations/${approvedQuote.id}/reject`, { method: 'POST', body: {} });
  assert.equal(forbidden.status, 409);
  setIssueFlag('1');
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try {
    if (db.open) db.close();
  } finally {
    rmSync(temporaryDirectory, { recursive: true, force: true });
  }
});
