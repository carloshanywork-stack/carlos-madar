import { DomainError } from '../core/api-errors.mjs';

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireFinanceAdmin(principal) {
  if (!principal?.userId) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
  const permissions = new Set(principal.permissionCodes ?? principal.permissions ?? []);
  if (principal.role !== 'admin' || !permissions.has('finance.manage')) {
    throw new DomainError('FINANCE_REPORT_FORBIDDEN', 403, 'تقارير الربحية متاحة للإدارة المالية فقط.');
  }
}

function validateFilters(filters = {}) {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)
      || Object.keys(filters).some((key) => !['fromMonth', 'toMonth', 'workshopOrderId'].includes(key))) {
    throw new DomainError('FINANCE_REPORT_FILTER_INVALID', 400, 'فلاتر التقرير المالي غير صالحة.');
  }
  const { fromMonth, toMonth, workshopOrderId } = filters;
  for (const [name, value] of [['fromMonth', fromMonth], ['toMonth', toMonth]]) {
    if (value !== undefined && (typeof value !== 'string' || !MONTH_RE.test(value))) {
      throw new DomainError('FINANCE_REPORT_MONTH_INVALID', 400, 'الشهر لازم يكون بصيغة YYYY-MM.', { fieldNames: [name] });
    }
  }
  if (fromMonth && toMonth && fromMonth > toMonth) {
    throw new DomainError('FINANCE_REPORT_RANGE_INVALID', 400, 'بداية الفترة يجب ألا تتجاوز نهايتها.');
  }
  if (workshopOrderId !== undefined && !UUID_RE.test(workshopOrderId)) {
    throw new DomainError('FINANCE_REPORT_ORDER_INVALID', 400, 'أمر الورشة غير صالح.', { fieldNames: ['workshopOrderId'] });
  }
  return { fromMonth, toMonth, workshopOrderId };
}

function monthBounds(fromMonth, toMonth) {
  return {
    from: fromMonth ? `${fromMonth}-01` : '0001-01-01',
    to: toMonth ? `${toMonth}-01` : '9999-12-31'
  };
}

function integer(value) {
  const result = Number(value ?? 0);
  if (!Number.isSafeInteger(result)) throw new DomainError('FINANCE_REPORT_AMOUNT_RANGE', 422, 'قيمة التقرير تجاوزت النطاق الآمن.');
  return result;
}

function ratio(numerator, denominator) {
  return denominator === 0 ? null : Number((numerator / denominator * 100).toFixed(2));
}

/**
 * Reports posted accounting activity independently from actual treasury movement.
 * Unallocated purchases and pending/rejected business operations are deliberately excluded.
 */
export async function getFinanceProfitabilityReport(db, principal, filters = {}) {
  requireFinanceAdmin(principal);
  const { fromMonth, toMonth, workshopOrderId } = validateFilters(filters);
  const bounds = monthBounds(fromMonth, toMonth);
  const range = [bounds.from, bounds.to];
  const pAndL = await db.query(`
    SELECT a.account_type,
           COALESCE(SUM(jl.credit_piasters - jl.debit_piasters),0)::text AS net_piasters
    FROM journal_entries je
    JOIN accounting_periods ap ON ap.id=je.period_id
    JOIN journal_lines jl ON jl.journal_entry_id=je.id
    JOIN accounts a ON a.id=jl.account_id
    WHERE je.status='posted' AND ap.status IN ('open','closed')
      AND je.occurred_at::date >= $1::date
      AND je.occurred_at::date < ($2::date + INTERVAL '1 month')
      AND a.account_type IN ('revenue','expense')
    GROUP BY a.account_type
  `, range);
  const revenue = integer(pAndL.rows.find((row) => row.account_type === 'revenue')?.net_piasters);
  const expense = -integer(pAndL.rows.find((row) => row.account_type === 'expense')?.net_piasters);
  const receivables = await db.query(`
    WITH collected AS (
      SELECT pa.invoice_id,SUM(pa.amount_piasters)::bigint AS paid
      FROM payment_allocations pa JOIN payments p ON p.id=pa.payment_id AND p.status='posted'
      GROUP BY pa.invoice_id
    ), balances AS (
      SELECT i.total_piasters::bigint AS total,COALESCE(c.paid,0)::bigint AS paid
      FROM invoices i LEFT JOIN collected c ON c.invoice_id=i.id
      WHERE i.kind='sales' AND i.deleted_at IS NULL AND i.status NOT IN ('cancelled','reversed','draft','pending_approval')
        AND i.issued_at::date >= $1::date AND i.issued_at::date < ($2::date + INTERVAL '1 month')
    )
    SELECT COALESCE(SUM(total),0)::text AS invoiced,
      COALESCE(SUM(paid),0)::text AS allocated,
      COALESCE(SUM(GREATEST(total-paid,0)),0)::text AS outstanding,
      COALESCE(SUM(GREATEST(paid-total,0)),0)::text AS customer_credit
    FROM balances
  `, range);
  const treasury = await db.query(`
    SELECT direction, COALESCE(SUM(amount_piasters),0)::text AS amount
    FROM treasury_entries
    WHERE status='posted' AND occurred_at::date >= $1::date
      AND occurred_at::date < ($2::date + INTERVAL '1 month')
    GROUP BY direction
  `, range);
  const cashIn = integer(treasury.rows.find((row) => row.direction === 'in')?.amount);
  const cashOut = integer(treasury.rows.find((row) => row.direction === 'out')?.amount);
  const centers = await db.query(`
    SELECT cc.id, cc.code, cc.name,
      COALESCE(SUM(CASE WHEN a.account_type='revenue' THEN jl.credit_piasters-jl.debit_piasters ELSE 0 END),0)::text AS revenue,
      COALESCE(SUM(CASE WHEN a.account_type='expense' THEN jl.debit_piasters-jl.credit_piasters ELSE 0 END),0)::text AS expense,
      COALESCE(SUM(CASE WHEN a.account_type='expense' AND (a.system_key='payroll_expense' OR a.code='payroll_expense') THEN jl.debit_piasters-jl.credit_piasters ELSE 0 END),0)::text AS payroll
    FROM cost_centers cc
    LEFT JOIN journal_lines jl ON jl.cost_center_id=cc.id
    LEFT JOIN journal_entries je ON je.id=jl.journal_entry_id AND je.status='posted'
    LEFT JOIN accounting_periods ap ON ap.id=je.period_id
    LEFT JOIN accounts a ON a.id=jl.account_id AND a.account_type IN ('revenue','expense')
    WHERE cc.active=TRUE AND (jl.id IS NULL OR (je.id IS NOT NULL AND a.id IS NOT NULL
      AND je.occurred_at::date >= $1::date AND je.occurred_at::date < ($2::date + INTERVAL '1 month')))
    GROUP BY cc.id, cc.code, cc.name ORDER BY cc.code
  `, range);
  const payrollByCenter = await db.query(`
    SELECT cc.id AS cost_center_id,
      COALESCE(SUM(l.basic_piasters + l.additions_piasters - l.deductions_piasters),0)::text AS payroll_cost
    FROM payroll_lines l
    JOIN payroll_runs r ON r.id=l.payroll_run_id AND r.status <> 'reversed'
    JOIN employees e ON e.id=l.employee_id
    JOIN LATERAL (SELECT id FROM cost_centers WHERE department_id=e.department_id AND active=TRUE ORDER BY code LIMIT 1) cc ON TRUE
    WHERE r.month >= $1::date::text AND r.month <= to_char($2::date, 'YYYY-MM')
    GROUP BY cc.id
  `, range);
  const overheadByCenter = await db.query(`
    SELECT cost_center_id, COALESCE(SUM(amount_piasters),0)::text AS amount
    FROM overhead_allocations
    WHERE calculated_at::date >= $1::date AND calculated_at::date < ($2::date + INTERVAL '1 month')
    GROUP BY cost_center_id
  `, range);
  const payrollCosts = new Map(payrollByCenter.rows.map((row) => [row.cost_center_id, integer(row.payroll_cost)]));
  const overheadCosts = new Map(overheadByCenter.rows.map((row) => [row.cost_center_id, integer(row.amount)]));
  const costCenters = centers.rows.map((row) => {
    const centerRevenue = integer(row.revenue);
    const directExpense = integer(row.expense);
    const payroll = payrollCosts.get(row.id) ?? 0;
    const centerExpense = directExpense + payroll;
    const allocatedAdmin = overheadCosts.get(row.id) ?? 0;
    const beforeAdmin = centerRevenue - centerExpense;
    const afterAdmin = beforeAdmin - allocatedAdmin;
    return {
      id: row.id, code: row.code, name: row.name,
      revenuePiasters: centerRevenue, expensePiasters: centerExpense, payrollPiasters: payroll,
      allocatedAdminPiasters: allocatedAdmin,
      profitBeforeAdminPiasters: beforeAdmin, profitAfterAdminPiasters: afterAdmin,
      profitMarginPercent: ratio(beforeAdmin, centerRevenue),
      profitMarginAfterAdminPercent: ratio(afterAdmin, centerRevenue),
      markupOnCostPercent: ratio(beforeAdmin, centerExpense)
    };
  });
  const orderParams = [bounds.from, bounds.to];
  let orderWhere = '';
  if (workshopOrderId) {
    orderParams.push(workshopOrderId);
    orderWhere = ' AND wo.id=$3';
  }
  const orders = await db.query(`
    WITH costs AS (
      SELECT workshop_order_id, SUM(amount_piasters)::bigint AS cost
      FROM workshop_material_cost_allocations WHERE status='posted' GROUP BY workshop_order_id
      UNION ALL
      SELECT workshop_order_id, SUM(amount_piasters)::bigint AS cost
      FROM order_extra_costs WHERE approved_by IS NOT NULL GROUP BY workshop_order_id
    ), order_costs AS (
      SELECT workshop_order_id, SUM(cost)::bigint AS cost FROM costs GROUP BY workshop_order_id
    ), sales AS (
      SELECT COALESCE(v.snapshot->'linkage'->>'workOrderId', v.snapshot->>'workOrderId') AS order_id,
        SUM(CASE WHEN i.status='cancelled'
          THEN COALESCE((v.snapshot->'cancellation'->>'retainedPiasters')::bigint,0)
          ELSE i.total_piasters END)::bigint AS revenue
      FROM invoices i
      JOIN LATERAL (
        SELECT snapshot FROM invoice_versions
        WHERE invoice_id=i.id ORDER BY version DESC LIMIT 1
      ) v ON TRUE
      WHERE i.kind='sales' AND i.deleted_at IS NULL AND i.status NOT IN ('reversed','draft','pending_approval')
        AND i.issued_at::date >= $1::date AND i.issued_at::date < ($2::date + INTERVAL '1 month')
      GROUP BY 1
    )
    SELECT wo.id, wo.display_number, wo.status,
      COALESCE(s.revenue,0)::text AS revenue, COALESCE(c.cost,0)::text AS direct_cost
    FROM workshop_orders wo
    LEFT JOIN sales s ON s.order_id=wo.id::text
    LEFT JOIN order_costs c ON c.workshop_order_id=wo.id
    WHERE wo.status <> 'cancelled' ${orderWhere}
      AND (s.order_id IS NOT NULL OR c.workshop_order_id IS NOT NULL)
    ORDER BY wo.display_number
  `, orderParams);
  const orderProfitability = orders.rows.map((row) => {
    const sales = integer(row.revenue);
    const directCost = integer(row.direct_cost);
    const profit = sales - directCost;
    return {
      workshopOrderId: row.id, displayNumber: row.display_number, status: row.status,
      revenuePiasters: sales, directCostPiasters: directCost, directProfitPiasters: profit,
      profitMarginPercent: ratio(profit, sales), markupOnCostPercent: ratio(profit, directCost)
    };
  });
  const receivableRow = receivables.rows[0] ?? {};
  const invoiced = integer(receivableRow.invoiced);
  const allocated = integer(receivableRow.allocated);
  return Object.freeze({
    period: { fromMonth: fromMonth ?? null, toMonth: toMonth ?? null },
    profitAndLoss: {
      revenuePiasters: revenue, expensePiasters: expense, netProfitPiasters: revenue - expense,
      profitMarginPercent: ratio(revenue - expense, revenue),
      markupOnCostPercent: ratio(revenue - expense, expense)
    },
    treasury: { inflowPiasters: cashIn, outflowPiasters: cashOut, netMovementPiasters: cashIn - cashOut },
    receivables: {
      invoicedPiasters: invoiced, allocatedPiasters: allocated,
      remainingPiasters: integer(receivableRow.outstanding),
      customerCreditPiasters: integer(receivableRow.customer_credit)
    },
    costCenters,
    orderProfitability
  });
}
