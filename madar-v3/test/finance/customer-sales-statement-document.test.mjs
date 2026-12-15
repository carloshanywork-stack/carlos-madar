import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCustomerSalesStatementHtml } from '../../src/finance/invoice-document-service.mjs';

test('customer statement PDF HTML is Arabic, RTL, includes balances and payment allocation, and escapes user content', async () => {
  const html = await buildCustomerSalesStatementHtml({
    client: { name_ar: '<شركة & عميل>' },
    balancePiasters: 60000,
    invoices: [{
      documentNumber: 'INV-2026-0001', status: 'partially_paid',
      issuedAt: '2026-12-01T10:00:00Z', dueDate: '2026-12-10',
      totalPiasters: 100000, paidPiasters: 40000, remainingPiasters: 60000
    }],
    payments: [{
      receiptNumber: 'REC-001', receivedAt: '2026-12-05T10:00:00Z',
      status: 'posted', amountPiasters: 40000,
      allocations: [{ invoiceId: 'invoice-1', amountPiasters: '40000' }]
    }],
    files: [{
      invoiceId: 'invoice-1', fileId: 'file-1', displayName: '<proof & receipt>.pdf',
      byteSize: 1024, sha256: 'b'.repeat(64), scanState: 'accepted', downloadable: true
    }]
  }, { fontBase64: 'Zm9udA==' });
  assert.match(html, /dir="rtl"/);
  assert.match(html, /كشف حساب عميل/);
  assert.match(html, /INV-2026-0001/);
  assert.match(html, /REC-001/);
  assert.match(html, /proof &amp; receipt/);
  assert.match(html, /SHA-256/);
  assert.match(html, /accepted/);
  assert.match(html, /600\.00 ج\.م/);
  assert.match(html, /&lt;شركة &amp; عميل&gt;/);
  assert.doesNotMatch(html, /<شركة & عميل>/);
  assert.match(html, /لا ينشئ حركة مالية ولا يرسل المستند تلقائيًا/);
});
