import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateEntitlementHalfDays, calculatePayroll, applyPayrollPayment } from '../../src/payroll/calculator.mjs';
import { buildAdvanceInstallmentPlan } from '../../src/payroll/advance-plan.mjs';
import { DomainError } from '../../src/core/api-errors.mjs';

const base = Object.freeze({
  monthlySalaryPiasters: 600000,
  salaryVersion: 3,
  startDay: 1,
  entitlementHalfDays: 60,
  absenceHalfDays: 0,
  overtimeHours: 0,
  bonusPiasters: 0,
  cashDeductionsPiasters: 0,
  advanceBalancePiasters: 0
});

test('payroll calculator matches the approved piaster examples and halts ambiguous cases', () => {
  const exactExample = calculatePayroll({
    ...base,
    absenceHalfDays: 3,
    overtimeHours: 9,
    bonusPiasters: 30000,
    cashDeductionsPiasters: 10000
  });
  assert.equal(exactExample.status, 'ready');
  assert.equal(exactExample.entitlementPiasters, 600000);
  assert.equal(exactExample.absenceDeductionPiasters, 30000);
  assert.equal(exactExample.overtimePiasters, 20000);
  assert.equal(exactExample.netBeforeAdvancePiasters, 610000);

  const startedOnFifteenth = calculatePayroll({ ...base, startDay: 15, entitlementHalfDays: 32 });
  assert.equal(startedOnFifteenth.entitlementPiasters, 320000);
  assert.equal(startedOnFifteenth.cashDuePiasters, 320000);

  const coveredByAdvance = calculatePayroll({
    ...base,
    absenceHalfDays: 3,
    overtimeHours: 9,
    bonusPiasters: 30000,
    cashDeductionsPiasters: 10000,
    advanceBalancePiasters: 700000
  });
  assert.equal(coveredByAdvance.netBeforeAdvancePiasters, 610000);
  assert.equal(coveredByAdvance.advanceAppliedPiasters, 610000);
  assert.equal(coveredByAdvance.carryForwardAdvancePiasters, 90000);
  assert.equal(coveredByAdvance.cashDuePiasters, 0);

  assert.equal(calculatePayroll({ ...base, startDay: 31 }).reviewCode, 'DAY_31_REQUIRES_MANUAL_ENTITLEMENT');
  assert.equal(calculatePayroll({ ...base, entitlementHalfDays: 2, absenceHalfDays: 4 }).reviewCode, 'ABSENCE_EXCEEDS_ENTITLEMENT');
  assert.equal(calculatePayroll({ ...base, cashDeductionsPiasters: 600001 }).reviewCode, 'DEDUCTIONS_EXCEED_EARNED_BASE');
  assert.equal(calculatePayroll({ ...base, startDay: 31, manualEntitlementHalfDays: 2 }).entitlementPiasters, 20000);
  assert.throws(() => calculatePayroll({ ...base, monthlySalaryPiasters: -1 }), (error) => error instanceof DomainError && error.code === 'PAYROLL_INPUT_INVALID');
});

test('payroll payments stay within the cash due and treasury and replay once per operation id', () => {
  const payroll = calculatePayroll(base);
  let payments = [];
  let result = applyPayrollPayment(payroll, payments, { operationId: '50000000-0000-4000-8000-000000000001', amountPiasters: 200000, treasuryAvailablePiasters: 250000 });
  assert.equal(result.status, 'partial');
  payments = result.payments;
  const duplicate = applyPayrollPayment(payroll, payments, { operationId: '50000000-0000-4000-8000-000000000001', amountPiasters: 200000, treasuryAvailablePiasters: 0 });
  assert.equal(duplicate.duplicate, true);
  assert.throws(() => applyPayrollPayment(payroll, payments, {
    operationId: '50000000-0000-4000-8000-000000000001', amountPiasters: 210000, treasuryAvailablePiasters: 250000
  }), (error) => error instanceof DomainError && error.code === 'PAYROLL_PAYMENT_ID_REUSED');

  result = applyPayrollPayment(payroll, payments, { operationId: '50000000-0000-4000-8000-000000000002', amountPiasters: 150000, treasuryAvailablePiasters: 150000 });
  payments = result.payments;
  result = applyPayrollPayment(payroll, payments, { operationId: '50000000-0000-4000-8000-000000000003', amountPiasters: 250000, treasuryAvailablePiasters: 250000 });
  assert.equal(result.status, 'paid');
  assert.equal(result.payments.reduce((sum, payment) => sum + payment.amountPiasters, 0), 600000);

  assert.throws(() => applyPayrollPayment(payroll, [], {
    operationId: '50000000-0000-4000-8000-000000000004', amountPiasters: 260000, treasuryAvailablePiasters: 250000
  }), (error) => error instanceof DomainError && error.code === 'TREASURY_INSUFFICIENT');
  assert.throws(() => applyPayrollPayment(payroll, [], {
    operationId: '50000000-0000-4000-8000-000000000005', amountPiasters: 610001, treasuryAvailablePiasters: 700000
  }), (error) => error instanceof DomainError && error.code === 'PAYROLL_PAYMENT_EXCEEDS_BALANCE');
});

test('payroll entitlement uses the 30-day month and stops for a day-31 start', () => {
  assert.deepEqual(calculateEntitlementHalfDays({ startDay: 1, endDay: 31 }), {
    status: 'ready', entitlementHalfDays: 60, source: '30_day_proration'
  });
  assert.deepEqual(calculateEntitlementHalfDays({ startDay: 15 }), {
    status: 'ready', entitlementHalfDays: 32, source: '30_day_proration'
  });
  assert.deepEqual(calculateEntitlementHalfDays({ startDay: 1, endDay: 10 }), {
    status: 'ready', entitlementHalfDays: 20, source: '30_day_proration'
  });
  assert.equal(calculateEntitlementHalfDays({ startDay: 31 }).reviewCode, 'DAY_31_REQUIRES_MANUAL_ENTITLEMENT');
  assert.equal(calculateEntitlementHalfDays({ startDay: 31, manualEntitlementHalfDays: 1 }).entitlementHalfDays, 1);
  assert.throws(() => calculateEntitlementHalfDays({ startDay: 15, endDay: 10 }), (error) => error instanceof DomainError && error.code === 'PAYROLL_DATE_RANGE_INVALID');
});

test('advance plans cover a single first salary, count, and fixed amount without piaster loss', () => {
  const single = buildAdvanceInstallmentPlan({
    amountPiasters: 300000, firstDueMonth: '2027-01', mode: 'first_available_salary'
  });
  assert.equal(single.treasuryMovement.direction, 'out');
  assert.equal(single.treasuryMovement.amountPiasters, 300000);
  assert.deepEqual(single.installments.map(({ dueMonth, amountPiasters }) => ({ dueMonth, amountPiasters })), [
    { dueMonth: '2027-01', amountPiasters: 300000 }
  ]);

  const byCount = buildAdvanceInstallmentPlan({
    amountPiasters: 301, firstDueMonth: '2026-12', mode: 'fixed_installment_count', installmentCount: 3
  });
  assert.deepEqual(byCount.installments.map(({ dueMonth, amountPiasters }) => ({ dueMonth, amountPiasters })), [
    { dueMonth: '2026-12', amountPiasters: 101 },
    { dueMonth: '2027-01', amountPiasters: 100 },
    { dueMonth: '2027-02', amountPiasters: 100 }
  ]);

  const byAmount = buildAdvanceInstallmentPlan({
    amountPiasters: 310000, firstDueMonth: '2026-12', mode: 'fixed_installment_amount', installmentPiasters: 100000
  });
  assert.deepEqual(byAmount.installments.map(({ dueMonth, amountPiasters }) => ({ dueMonth, amountPiasters })), [
    { dueMonth: '2026-12', amountPiasters: 100000 },
    { dueMonth: '2027-01', amountPiasters: 100000 },
    { dueMonth: '2027-02', amountPiasters: 100000 },
    { dueMonth: '2027-03', amountPiasters: 10000 }
  ]);
  for (const plan of [single, byCount, byAmount]) {
    assert.equal(plan.installments.reduce((sum, line) => sum + line.amountPiasters, 0), plan.amountPiasters);
  }
  assert.throws(() => buildAdvanceInstallmentPlan({
    amountPiasters: 0, firstDueMonth: '2026-12', mode: 'first_available_salary'
  }), (error) => error instanceof DomainError && error.code === 'ADVANCE_INPUT_INVALID');
  assert.throws(() => buildAdvanceInstallmentPlan({
    amountPiasters: 300000, firstDueMonth: '2026-12', mode: 'fixed_installment_count', installmentCount: 0
  }), (error) => error instanceof DomainError && error.code === 'ADVANCE_INSTALLMENTS_INVALID');
});
