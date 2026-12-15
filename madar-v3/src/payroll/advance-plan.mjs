import { DomainError } from '../core/api-errors.mjs';

const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

function assertAmount(value, field) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new DomainError('ADVANCE_INPUT_INVALID', 400, 'قيمة السلفة أو القسط محتاجة مراجعة.', { fieldNames: [field] });
  }
}

function nextMonth(month, offset) {
  const match = MONTH_PATTERN.exec(month);
  if (!match) throw new DomainError('ADVANCE_MONTH_INVALID', 400, 'شهر أول استحقاق السلفة مش بصيغة YYYY-MM.', { fieldNames: ['firstDueMonth'] });
  const absoluteMonth = Number(match[1]) * 12 + Number(match[2]) - 1 + offset;
  const year = Math.floor(absoluteMonth / 12);
  if (year < 1 || year > 9999) {
    throw new DomainError('ADVANCE_SCHEDULE_RANGE', 422, 'جدول السلفة عدى نطاق التقويم المدعوم.');
  }
  return String(year).padStart(4, '0') + '-' + String((absoluteMonth % 12) + 1).padStart(2, '0');
}

export function buildAdvanceInstallmentPlan({
  amountPiasters,
  firstDueMonth,
  mode,
  installmentCount,
  installmentPiasters
} = {}) {
  assertAmount(amountPiasters, 'amountPiasters');
  if (typeof firstDueMonth !== 'string' || !MONTH_PATTERN.test(firstDueMonth)) {
    throw new DomainError('ADVANCE_MONTH_INVALID', 400, 'شهر أول استحقاق السلفة مش بصيغة YYYY-MM.', { fieldNames: ['firstDueMonth'] });
  }

  let amounts;
  if (mode === 'first_available_salary') {
    amounts = [amountPiasters];
  } else if (mode === 'fixed_installment_count') {
    if (!Number.isSafeInteger(installmentCount) || installmentCount < 1 || installmentCount > 120) {
      throw new DomainError('ADVANCE_INSTALLMENTS_INVALID', 400, 'عدد أقساط السلفة لازم يكون من 1 إلى 120.', { fieldNames: ['installmentCount'] });
    }
    if (installmentCount > amountPiasters) {
      throw new DomainError('ADVANCE_INSTALLMENTS_INVALID', 400, 'عدد الأقساط أكبر من عدد القروش المتاحة لتقسيم السلفة.', { fieldNames: ['installmentCount'] });
    }
    const base = Math.floor(amountPiasters / installmentCount);
    const remainder = amountPiasters % installmentCount;
    amounts = Array.from({ length: installmentCount }, (_, index) => base + (index < remainder ? 1 : 0));
  } else if (mode === 'fixed_installment_amount') {
    assertAmount(installmentPiasters, 'installmentPiasters');
    const count = Math.ceil(amountPiasters / installmentPiasters);
    if (count > 120) {
      throw new DomainError('ADVANCE_INSTALLMENTS_INVALID', 400, 'جدول السلفة أطول من 120 شهرًا.', { fieldNames: ['installmentPiasters'] });
    }
    let remaining = amountPiasters;
    amounts = Array.from({ length: count }, () => {
      const installment = Math.min(remaining, installmentPiasters);
      remaining -= installment;
      return installment;
    });
  } else {
    throw new DomainError('ADVANCE_MODE_INVALID', 400, 'اختار خصم السلفة من أول راتب متاح أو عدد أقساط أو قيمة قسط.', { fieldNames: ['mode'] });
  }

  const installments = amounts.map((amount, index) => Object.freeze({
    dueMonth: nextMonth(firstDueMonth, index),
    amountPiasters: amount,
    status: 'planned',
    version: 1
  }));
  return Object.freeze({
    status: 'draft',
    amountPiasters,
    treasuryMovement: Object.freeze({ direction: 'out', amountPiasters }),
    installments: Object.freeze(installments)
  });
}
