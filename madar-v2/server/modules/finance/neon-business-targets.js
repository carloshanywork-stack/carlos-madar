import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, allowOnlyKeys, nonNegativeInteger, optionalText, requireObject } from '../http.js';

function validateMonth(value) {
  const month = String(value ?? '').trim();
  const match = /^(\d{4})-(\d{2})$/.exec(month);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) {
    throw new HttpError(400, 'month must use YYYY-MM with a valid month.');
  }
  return month;
}

export async function getBusinessTargetsNeon(monthValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const month = validateMonth(monthValue);
  const [sales, fixed] = await Promise.all([
    executor.queryOne(
      `SELECT effective_month, sales_target_cents
       FROM monthly_business_targets WHERE effective_month <= $1 AND sales_target_cents IS NOT NULL
       ORDER BY effective_month DESC, id DESC LIMIT 1`,
      [month],
    ),
    executor.queryOne(
      `SELECT effective_month, fixed_expense_budget_cents
       FROM monthly_business_targets WHERE effective_month <= $1 AND fixed_expense_budget_cents IS NOT NULL
       ORDER BY effective_month DESC, id DESC LIMIT 1`,
      [month],
    ),
  ]);
  return {
    month,
    salesTargetCents: sales ? Number(sales.sales_target_cents) : null,
    salesTargetEffectiveMonth: sales?.effective_month ?? null,
    fixedExpenseBudgetCents: fixed ? Number(fixed.fixed_expense_budget_cents) : null,
    fixedExpenseEffectiveMonth: fixed?.effective_month ?? null,
    missing: [!sales && 'sales_target', !fixed && 'fixed_expense_budget'].filter(Boolean),
  };
}

export async function listBusinessTargetHistoryNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(
    `SELECT id, effective_month, sales_target_cents, fixed_expense_budget_cents,
       notes, created_by, created_at
     FROM monthly_business_targets ORDER BY effective_month DESC, id DESC LIMIT 200`,
  );
  return rows.map((row) => ({
    ...row,
    id: Number(row.id),
    sales_target_cents: row.sales_target_cents === null ? null : Number(row.sales_target_cents),
    fixed_expense_budget_cents: row.fixed_expense_budget_cents === null ? null : Number(row.fixed_expense_budget_cents),
    created_by: row.created_by === null ? null : Number(row.created_by),
    created_at: toIsoString(row.created_at),
  }));
}

export async function recordBusinessTargetsNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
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
  const id = await withTransaction(executor, async (tx) => {
    const row = await tx.queryOne(
      `INSERT INTO monthly_business_targets
        (effective_month, sales_target_cents, fixed_expense_budget_cents, notes, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [month, salesTargetCents, fixedExpenseBudgetCents, notes, actorId],
    );
    const targetId = Number(row.id);
    await recordAuditAsync({
      tx,
      actorId,
      action: 'set_monthly_business_targets',
      entityType: 'monthly_business_targets',
      entityId: String(targetId),
      newValues: { month, sales_target_cents: salesTargetCents, fixed_expense_budget_cents: fixedExpenseBudgetCents, notes },
    });
    return targetId;
  });
  return { id, ...(await getBusinessTargetsNeon(month, executor)) };
}
