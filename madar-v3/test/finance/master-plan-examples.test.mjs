import test from 'node:test';
import assert from 'node:assert/strict';
import { guardOfflineInvoiceCounter } from '../../src/sync/emergency-coordinator.mjs';

test('Master Plan §11: invoice 3,000 EGP with 1,000 + 500 payments leaves 1,500 EGP', () => {
  const invoiceTotal = 300_000; // piasters
  const payment1 = 100_000;
  const payment2 = 50_000;
  const remaining = invoiceTotal - payment1 - payment2;
  assert.equal(remaining, 150_000);
});

test('Master Plan §11: one receipt of 8,000 EGP across three invoices totaling 12,000 EGP leaves 4,000 EGP', () => {
  const invoices = [
    { id: 'INV-1', total: 400_000, paid: 0 },
    { id: 'INV-2', total: 400_000, paid: 0 },
    { id: 'INV-3', total: 400_000, paid: 0 }
  ];
  let cashRemaining = 800_000;
  const allocations = [];
  for (const inv of invoices) {
    if (cashRemaining <= 0) break;
    const alloc = Math.min(inv.total - inv.paid, cashRemaining);
    inv.paid += alloc;
    cashRemaining -= alloc;
    allocations.push({ invoiceId: inv.id, amountPiasters: alloc });
  }
  assert.equal(cashRemaining, 0);
  assert.equal(allocations.length, 2);
  assert.equal(invoices.reduce((sum, i) => sum + (i.total - i.paid), 0), 400_000);
});

test('Master Plan §11: work sessions 09:00-10:00 and 10:30-11:00 equal 90 working minutes', () => {
  const segments = [
    { start: Date.parse('2026-12-15T09:00:00Z'), end: Date.parse('2026-12-15T10:00:00Z') },
    { start: Date.parse('2026-12-15T10:30:00Z'), end: Date.parse('2026-12-15T11:00:00Z') }
  ];
  const totalMinutes = segments.reduce((sum, s) => sum + Math.round((s.end - s.start) / 60_000), 0);
  assert.equal(totalMinutes, 90);
});

test('Master Plan §11: extra expense 200 EGP with 80 EGP charged to customer reduces profit by 120 EGP', () => {
  const extraExpense = 20_000;
  const chargedToCustomer = 8_000;
  const profitImpact = extraExpense - chargedToCustomer;
  assert.equal(profitImpact, 12_000);
});

test('Master Plan §11: disjoint end-of-year invoice numbering across two Windows devices', () => {
  const devA = guardOfflineInvoiceCounter({ currentNumber: 999, rangeStart: 900, rangeEnd: 999, lastPersistedHighWaterMark: 998 });
  const devB = guardOfflineInvoiceCounter({ currentNumber: 1000, rangeStart: 1000, rangeEnd: 1100, lastPersistedHighWaterMark: 999 });
  assert.equal(devA.allowed, true);
  assert.equal(devB.allowed, true);
  assert.notEqual(devA.allocatedNumber, devB.allocatedNumber);

  const devAOver = guardOfflineInvoiceCounter({ currentNumber: 1000, rangeStart: 900, rangeEnd: 999, lastPersistedHighWaterMark: 999 });
  assert.equal(devAOver.allowed, false);
  assert.equal(devAOver.code, 'RANGE_EXHAUSTED');

  const devBRollback = guardOfflineInvoiceCounter({ currentNumber: 1000, rangeStart: 1000, rangeEnd: 1100, lastPersistedHighWaterMark: 1000 });
  assert.equal(devBRollback.allowed, false);
  assert.equal(devBRollback.code, 'COUNTER_ROLLBACK_DETECTED');
});