import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import { HttpError, allowOnlyKeys, nonNegativeInteger, optionalText, requireObject } from '../http.js';

function validateMonth(value) {
  const month = String(value ?? '').trim();
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) {
    throw new HttpError(400, 'month must use YYYY-MM with a valid month.');
  }
  return month;
}

export function getBusinessTargets(monthValue, database = db) {
  const month = validateMonth(monthValue);
  const sales = database.prepare(`SELECT effective_month, sales_target_cents
    FROM monthly_business_targets WHERE effective_month <= ? AND sales_target_cents IS NOT NULL
    ORDER BY effective_month DESC, id DESC LIMIT 1`).get(month);
  const fixed = database.prepare(`SELECT effective_month, fixed_expense_budget_cents
    FROM monthly_business_targets WHERE effective_month <= ? AND fixed_expense_budget_cents IS NOT NULL
    ORDER BY effective_month DESC, id DESC LIMIT 1`).get(month);
  return {
    month,
    salesTargetCents: sales ? Number(sales.sales_target_cents) : null,
    salesTargetEffectiveMonth: sales?.effective_month ?? null,
    fixedExpenseBudgetCents: fixed ? Number(fixed.fixed_expense_budget_cents) : null,
    fixedExpenseEffectiveMonth: fixed?.effective_month ?? null,
    missing: [!sales && 'sales_target', !fixed && 'fixed_expense_budget'].filter(Boolean),
  };
}

export function listBusinessTargetHistory(database = db) {
  return database.prepare(`SELECT id, effective_month, sales_target_cents, fixed_expense_budget_cents,
      notes, created_by, created_at
    FROM monthly_business_targets ORDER BY effective_month DESC, id DESC LIMIT 200`).all();
}

export function recordBusinessTargets(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['month', 'salesTargetCents', 'fixedExpenseBudgetCents', 'notes']);
  const month = validateMonth(body.month);
  const salesTargetCents = body.salesTargetCents === undefined || body.salesTargetCents === null || body.salesTargetCents === ''
    ? null : nonNegativeInteger(body.salesTargetCents, 'salesTargetCents');
  const fixedExpenseBudgetCents = body.fixedExpenseBudgetCents === undefined || body.fixedExpenseBudgetCents === null || body.fixedExpenseBudgetCents === ''
    ? null : nonNegativeInteger(body.fixedExpenseBudgetCents, 'fixedExpenseBudgetCents');
  if (salesTargetCents === null && fixedExpenseBudgetCents === null) {
    throw new HttpError(400, 'Set a sales target, fixed expense budget, or both.');
  }
  const notes = optionalText(body.notes, 'notes', { maxLength: 1000 });
  const id = database.transaction(() => {
    const result = database.prepare(`INSERT INTO monthly_business_targets
      (effective_month, sales_target_cents, fixed_expense_budget_cents, notes, created_by)
      VALUES (?, ?, ?, ?, ?)`).run(month, salesTargetCents, fixedExpenseBudgetCents, notes, actorId);
    const targetId = Number(result.lastInsertRowid);
    recordAudit({ database, actorId, action: 'set_monthly_business_targets', entityType: 'monthly_business_targets', entityId: targetId,
      newValues: { month, sales_target_cents: salesTargetCents, fixed_expense_budget_cents: fixedExpenseBudgetCents, notes } });
    return targetId;
  }).immediate();
  return { id, ...getBusinessTargets(month, database) };
}
