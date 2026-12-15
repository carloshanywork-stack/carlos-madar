import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import {
  escapeHtml, formatArabicDate, formatArabicDateTime, loadArabicFont, renderArabicHtmlToPdf, wrapArabicDocumentHtml
} from '../core/document-pdf-service.mjs';
import { buildXlsxWorkbook } from '../core/excel-export-service.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const ADJUSTMENT_KINDS = new Set(['overtime', 'deduction', 'bonus', 'absence']);
const KIND_LABELS = Object.freeze({
  overtime: 'ساعات إضافية', deduction: 'خصم نقدي', bonus: 'مكافأة', absence: 'غياب', correction: 'تصحيح يدوي'
});
const STATUS_LABELS = Object.freeze({
  draft: 'مسودة', prepared: 'جاهز للاعتماد', approved: 'معتمد', partially_paid: 'مدفوع جزئيًا', paid: 'مدفوع',
  reversed: 'معكوس', planned: 'مخطط', cancelled: 'ملغي'
});

function invalid(code, field, message) {
  return new DomainError(code, 400, message, field ? { fieldNames: [field] } : undefined);
}

function requirePayrollActor(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'payroll.manage'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.operationId ?? '')
      || !UUID_RE.test(actor.entityId ?? '')) {
    throw new DomainError('PAYROLL_FORBIDDEN', 403, 'الإجراءات المالية متاحة للأدمن المعتمد فقط.');
  }
}

function requirePayrollPrincipal(principal) {
  if (!principal?.userId) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
  if (principal.role !== 'admin') throw new DomainError('PAYROLL_FORBIDDEN', 403, 'بيانات الرواتب متاحة للإدارة فقط.');
  const perms = new Set(principal.permissionCodes ?? principal.permissions ?? []);
  if (!perms.has('payroll.manage') && !perms.has('users.manage')) {
    throw new DomainError('PAYROLL_FORBIDDEN', 403, 'بيانات الرواتب متاحة للإدارة فقط.');
  }
}

function requireAdapter(db) {
  if (!db || typeof db.query !== 'function') throw new TypeError('payroll database adapter requires query support');
}

function withTransaction(db, callback) {
  requireAdapter(db);
  return typeof db.transaction === 'function' ? db.transaction(callback) : Promise.resolve(callback(db));
}

function assertKeys(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !allowed.includes(key))) {
    throw invalid('PAYROLL_INPUT_INVALID', null, 'بيانات الرواتب محتاجة مراجعة.');
  }
}

function validMonth(value, field = 'month') {
  if (typeof value !== 'string' || !MONTH_RE.test(value)) throw invalid('PAYROLL_MONTH_INVALID', field, 'الشهر لازم يكون بصيغة YYYY-MM.');
  return value;
}

function validDate(value, field) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) throw invalid('PAYROLL_DATE_INVALID', field, 'التاريخ لازم يكون بصيغة YYYY-MM-DD.');
  return value;
}

function safeInt(value, field, { min = 0 } = {}) {
  if (!Number.isSafeInteger(value) || value < min) throw invalid('PAYROLL_INPUT_INVALID', field, 'قيمة الرواتب محتاجة مراجعة.');
  return value;
}

function text(value, field, { required = false, min = 0, max = 300 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw invalid('PAYROLL_INPUT_INVALID', field, 'البيانات الناقصة مطلوبة.');
    return null;
  }
  if (typeof value !== 'string') throw invalid('PAYROLL_INPUT_INVALID', field, 'نص غير صالح.');
  const trimmed = value.trim();
  if (trimmed.length < min || trimmed.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) {
    throw invalid('PAYROLL_INPUT_INVALID', field, 'نص غير صالح.');
  }
  return trimmed.length ? trimmed : (required ? (() => { throw invalid('PAYROLL_INPUT_INVALID', field, 'البيانات الناقصة مطلوبة.'); })() : null);
}

async function audit(tx, actor, action, entityType, afterData, entityId = actor.entityId) {
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1,$2,$3,$4,$5,$6,NOW(),$7::jsonb)
  `, [randomUUID(), actor.userId, actor.operationId, action, entityType, entityId, JSON.stringify(afterData)]);
}

export async function approveSalaryHistory(tx, actor, request) {
  requirePayrollActor(actor);
  if (!tx || typeof tx.query !== 'function') throw new TypeError('payroll salary requires a transaction query adapter');
  assertKeys(request, ['employeeId', 'effectiveMonth', 'basicPiasters', 'reason']);
  if (!UUID_RE.test(request.employeeId ?? '')) throw invalid('EMPLOYEE_ID_INVALID', 'employeeId', 'الموظف غير صالح.');
  const effectiveMonth = validMonth(request.effectiveMonth, 'effectiveMonth');
  const basicPiasters = safeInt(request.basicPiasters, 'basicPiasters', { min: 1 });
  const reason = text(request.reason, 'reason', { min: 0, max: 300 });

  const prior = await tx.query(`
    SELECT id, employee_id, effective_month, basic_piasters FROM salary_history WHERE id=$1
  `, [actor.entityId]);
  if (prior.rows[0]) {
    const row = prior.rows[0];
    if (row.employee_id === request.employeeId && row.effective_month === effectiveMonth && Number(row.basic_piasters) === basicPiasters) {
      const details = { duplicate: true, salaryHistoryId: row.id, employeeId: request.employeeId, effectiveMonth, basicPiasters };
      return Object.freeze({ status: 'applied', ...details, details, entityVersion: 1 });
    }
    throw new DomainError('SALARY_HISTORY_ID_REUSED', 409, 'معرّف سجل الأجر مستخدم بقيم مختلفة.');
  }
  const employee = await tx.query("SELECT id FROM employees WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE", [request.employeeId]);
  if (!employee.rows[0]) throw new DomainError('EMPLOYEE_INACTIVE', 409, 'الموظف مش نشط لتسجيل الأجر.');
  const existing = await tx.query('SELECT id, basic_piasters FROM salary_history WHERE employee_id=$1 AND effective_month=$2 FOR UPDATE', [request.employeeId, effectiveMonth]);
  if (existing.rows[0]) {
    if (Number(existing.rows[0].basic_piasters) === basicPiasters) {
      const details = { duplicate: true, salaryHistoryId: existing.rows[0].id, employeeId: request.employeeId, effectiveMonth, basicPiasters };
      return Object.freeze({ status: 'applied', ...details, details, entityVersion: 1 });
    }
    throw new DomainError('SALARY_HISTORY_EXISTS', 409, 'فيه سجل أجر معتمد لنفس الموظف والشهر بقيمة مختلفة.');
  }
  await tx.query(`
    INSERT INTO salary_history (id, employee_id, effective_month, basic_piasters, approved_by, created_at)
    VALUES ($1,$2,$3,$4,$5,NOW())
  `, [actor.entityId, request.employeeId, effectiveMonth, basicPiasters, actor.userId]);
  await audit(tx, actor, 'payroll.salary.approved', 'salary_history', {
    employeeId: request.employeeId, effectiveMonth, basicPiasters, reason
  });
  const details = { duplicate: false, salaryHistoryId: actor.entityId, employeeId: request.employeeId, effectiveMonth, basicPiasters };
  return Object.freeze({ status: 'applied', ...details, details, entityVersion: 1 });
}

function normalizeAdjustment(request) {
  assertKeys(request, ['employeeId', 'adjustmentDate', 'kind', 'amountPiasters', 'days', 'hours', 'reason']);
  if (!UUID_RE.test(request.employeeId ?? '')) throw invalid('EMPLOYEE_ID_INVALID', 'employeeId', 'الموظف غير صالح.');
  const adjustmentDate = validDate(request.adjustmentDate, 'adjustmentDate');
  if (request.kind === 'correction') {
    throw new DomainError('PAYROLL_CORRECTION_MANUAL_REVIEW', 400, 'التصحيحات القديمة تحتاج قرارًا يدويًا من الأدمن.');
  }
  if (!ADJUSTMENT_KINDS.has(request.kind)) {
    throw invalid('PAYROLL_ADJUSTMENT_KIND_INVALID', 'kind', 'نوع حركة الأجر لازم يكون إضافي/غياب/مكافأة/خصم.');
  }
  const reason = text(request.reason, 'reason', { required: true, min: 3, max: 300 });
  let amountPiasters = 0;
  let days = null;
  let hours = null;
  if (request.kind === 'bonus' || request.kind === 'deduction') {
    amountPiasters = safeInt(request.amountPiasters, 'amountPiasters', { min: 1 });
  } else if (request.kind === 'overtime') {
    const value = Number(request.hours);
    if (!Number.isSafeInteger(value) || value < 1 || value > 1000) throw invalid('PAYROLL_HOURS_INVALID', 'hours', 'الساعات الإضافية لازم تكون ساعات كاملة موجبّة.');
    hours = value;
    if (request.amountPiasters !== undefined) amountPiasters = safeInt(request.amountPiasters, 'amountPiasters');
  } else if (request.kind === 'absence') {
    const value = Number(request.days);
    if (!Number.isFinite(value) || value <= 0 || value > 30 || Math.abs(value * 2 - Math.round(value * 2)) > 0.0001) {
      throw invalid('PAYROLL_DAYS_INVALID', 'days', 'أيام الغياب لازم تكون يوم كامل أو نصف يوم.');
    }
    days = Math.round(value * 2) / 2;
    if (request.amountPiasters !== undefined) amountPiasters = safeInt(request.amountPiasters, 'amountPiasters');
  }
  return { employeeId: request.employeeId, adjustmentDate, kind: request.kind, amountPiasters, days, hours, reason };
}

export async function recordPayrollAdjustment(tx, actor, request) {
  requirePayrollActor(actor);
  if (!tx || typeof tx.query !== 'function') throw new TypeError('payroll adjustment requires a transaction query adapter');
  const adjustment = normalizeAdjustment(request);
  const prior = await tx.query(`
    SELECT id, employee_id, adjustment_date::text AS adjustment_date, kind, amount_piasters::text AS amount_piasters
    FROM payroll_adjustments WHERE operation_id=$1
  `, [actor.operationId]);
  if (prior.rows[0]) {
    const row = prior.rows[0];
    if (row.employee_id === adjustment.employeeId && row.kind === adjustment.kind
        && row.adjustment_date === adjustment.adjustmentDate && Number(row.amount_piasters) === adjustment.amountPiasters) {
      const details = { duplicate: true, adjustmentId: row.id, employeeId: row.employee_id, kind: row.kind,
        adjustmentDate: row.adjustment_date, amountPiasters: Number(row.amount_piasters) };
      return Object.freeze({ status: 'applied', ...details, details, entityVersion: 1 });
    }
    throw new DomainError('PAYROLL_OPERATION_ID_REUSED', 409, 'معرّف حركة الأجر مستخدم بقيم مختلفة.');
  }
  const employee = await tx.query("SELECT id FROM employees WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE", [adjustment.employeeId]);
  if (!employee.rows[0]) throw new DomainError('EMPLOYEE_INACTIVE', 409, 'الموظف مش نشط لتسجيل حركة أجر.');
  await tx.query(`
    INSERT INTO payroll_adjustments (id, employee_id, adjustment_date, kind, amount_piasters, days, hours, reason, operation_id, created_by, created_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
  `, [actor.entityId, adjustment.employeeId, adjustment.adjustmentDate, adjustment.kind,
    adjustment.amountPiasters, adjustment.days, adjustment.hours, adjustment.reason, actor.operationId, actor.userId]);
  await audit(tx, actor, 'payroll.adjustment.recorded', 'payroll_adjustment', {
    employeeId: adjustment.employeeId, adjustmentDate: adjustment.adjustmentDate, kind: adjustment.kind,
    amountPiasters: adjustment.amountPiasters, days: adjustment.days, hours: adjustment.hours, reason: adjustment.reason
  });
  const details = { duplicate: false, adjustmentId: actor.entityId, employeeId: adjustment.employeeId,
    adjustmentDate: adjustment.adjustmentDate, kind: adjustment.kind, amountPiasters: adjustment.amountPiasters,
    days: adjustment.days, hours: adjustment.hours };
  return Object.freeze({ status: 'applied', ...details, details, entityVersion: 1 });
}

async function openPeriod(tx, month) {
  const result = await tx.query("SELECT id FROM accounting_periods WHERE month=$1 AND status='open' FOR UPDATE", [month]);
  if (!result.rows[0]) throw new DomainError('ACCOUNTING_PERIOD_CLOSED', 409, 'الفترة المحاسبية مقفولة أو مش موجودة.');
  return result.rows[0].id;
}

async function mappedAccount(tx, key, type) {
  const result = await tx.query(`
    SELECT a.id, a.account_type FROM account_mappings m JOIN accounts a ON a.id=m.account_id
    WHERE m.mapping_key=$1 AND m.approved=TRUE AND a.active=TRUE FOR SHARE OF m, a
  `, [key]);
  if (!result.rows[0] || result.rows[0].account_type !== type) {
    throw new DomainError('FINANCE_ACCOUNT_MAPPING_REQUIRED', 409, 'تعيين حساب محاسبي معتمد مطلوب قبل الحركة.');
  }
  return result.rows[0].id;
}

async function treasuryBalance(tx) {
  const result = await tx.query(`
    SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END), 0)::bigint AS balance
    FROM treasury_entries WHERE status='posted'
  `);
  const balance = BigInt(result.rows[0].balance);
  if (balance < 0n) throw new DomainError('TREASURY_BALANCE_INVALID', 409, 'رصيد الخزنة محتاج مراجعة.');
  return balance;
}

async function postBalancedJournal(tx, { periodId, sourceType, sourceId, eventId, actorId, description, lines }) {
  const debit = lines.reduce((sum, line) => sum + BigInt(line.debitPiasters), 0n);
  const credit = lines.reduce((sum, line) => sum + BigInt(line.creditPiasters), 0n);
  if (debit <= 0n || debit !== credit) throw new DomainError('JOURNAL_NOT_BALANCED', 409, 'القيد المحاسبي مش متوازن؛ الحركة اتلغت.');
  const entryId = randomUUID();
  await tx.query(`
    INSERT INTO journal_entries (id, period_id, source_type, source_id, event_id, status, occurred_at, posted_at, posted_by, description)
    VALUES ($1,$2,$3,$4,$5,'posted',NOW(),NOW(),$6,$7)
  `, [entryId, periodId, sourceType, sourceId, eventId, actorId, description]);
  for (const line of lines) {
    await tx.query(`
      INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_piasters, credit_piasters, description)
      VALUES ($1,$2,$3,$4,$5,$6)
    `, [randomUUID(), entryId, line.accountId, line.debitPiasters, line.creditPiasters, description]);
  }
  return entryId;
}

export async function settlePayrollLine(db, actor, request) {
  requirePayrollActor(actor);
  requireAdapter(db);
  assertKeys(request, ['payrollLineId', 'amountPiasters', 'notes']);
  if (!UUID_RE.test(request.payrollLineId ?? '')) throw invalid('PAYROLL_LINE_INVALID', 'payrollLineId', 'سطر الأجر غير صالح.');
  const requested = request.amountPiasters === undefined ? undefined : safeInt(request.amountPiasters, 'amountPiasters', { min: 1 });
  const notes = text(request.notes, 'notes', { min: 0, max: 300 });

  return withTransaction(db, async (tx) => {
    const prior = await tx.query('SELECT id, payroll_line_id, settled_piasters FROM payroll_settlements WHERE operation_id=$1', [actor.operationId]);
    if (prior.rows[0]) {
      if (prior.rows[0].id !== actor.entityId || prior.rows[0].payroll_line_id !== request.payrollLineId) {
        throw new DomainError('PAYROLL_SETTLEMENT_ID_REUSED', 409, 'معرّف التسوية مستخدم بطلب مختلف.');
      }
      const details = { duplicate: true, settlementId: prior.rows[0].id, payrollLineId: prior.rows[0].payroll_line_id,
        settledPiasters: Number(prior.rows[0].settled_piasters) };
      return Object.freeze({ status: 'applied', ...details, details, entityVersion: 1 });
    }
    const lineResult = await tx.query(`
      SELECT l.id, l.payroll_run_id, l.employee_id, l.net_piasters, r.month, r.status AS run_status
      FROM payroll_lines l JOIN payroll_runs r ON r.id=l.payroll_run_id
      WHERE l.id=$1 FOR UPDATE OF l, r
    `, [request.payrollLineId]);
    const line = lineResult.rows[0];
    if (!line || !['approved', 'partially_paid'].includes(line.run_status)) {
      throw new DomainError('PAYROLL_RUN_NOT_APPROVED', 409, 'اعتمد كشف الأجر قبل التسوية النهائية.');
    }
    const existing = await tx.query('SELECT id FROM payroll_settlements WHERE payroll_line_id=$1', [line.id]);
    if (existing.rows[0]) throw new DomainError('PAYROLL_LINE_ALREADY_SETTLED', 409, 'سطر الأجر اتسوّى نهائيًا بالفعل.');
    const paidResult = await tx.query('SELECT COALESCE(SUM(paid_piasters), 0)::bigint AS paid FROM payroll_payments WHERE payroll_line_id=$1', [line.id]);
    const paid = BigInt(paidResult.rows[0].paid);
    const remaining = BigInt(line.net_piasters) - paid;
    if (remaining <= 0n) throw new DomainError('PAYROLL_LINE_ALREADY_PAID', 409, 'سطر الأجر مدفوع بالكامل.');
    const amount = requested === undefined ? remaining : BigInt(requested);
    if (amount > remaining) throw new DomainError('PAYROLL_PAYMENT_EXCEEDS_BALANCE', 409, 'التسوية أكبر من المتبقي في سطر الأجر.');
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['madar_v3_operating_treasury']);
    const available = await treasuryBalance(tx);
    if (amount > available) throw new DomainError('TREASURY_INSUFFICIENT', 409, 'رصيد الخزنة ما يغطيش التسوية.');
    const periodId = await openPeriod(tx, line.month);
    const payable = await mappedAccount(tx, 'payroll_payable', 'liability');
    const cash = await mappedAccount(tx, 'treasury_cash', 'asset');
    const amountNumber = Number(amount);
    await tx.query(`
      INSERT INTO payroll_settlements (id, payroll_line_id, settled_piasters, settled_at, settled_by, operation_id, notes)
      VALUES ($1,$2,$3,NOW(),$4,$5,$6)
    `, [actor.entityId, line.id, amountNumber, actor.userId, actor.operationId, notes]);
    await tx.query(`
      INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
      VALUES ($1,'out','payroll_final_settlement',$2,'payroll_settlement',$3,$4,NOW(),$5,'posted')
    `, [randomUUID(), amountNumber, actor.entityId, actor.operationId, actor.userId]);
    await postBalancedJournal(tx, {
      periodId, sourceType: 'payroll_final_settlement', sourceId: actor.entityId, eventId: actor.operationId,
      actorId: actor.userId, description: 'Payroll final settlement',
      lines: [
        { accountId: payable, debitPiasters: amountNumber, creditPiasters: 0 },
        { accountId: cash, debitPiasters: 0, creditPiasters: amountNumber }
      ]
    });
    const completion = await tx.query(`
      SELECT NOT EXISTS (
        SELECT 1 FROM payroll_lines l
        WHERE l.payroll_run_id=$1
          AND l.net_piasters > COALESCE((SELECT SUM(p.paid_piasters) FROM payroll_payments p WHERE p.payroll_line_id=l.id),0)
            + COALESCE((SELECT SUM(s.settled_piasters) FROM payroll_settlements s WHERE s.payroll_line_id=l.id),0)
      ) AS complete
    `, [line.payroll_run_id]);
    const nextStatus = completion.rows[0].complete ? 'paid' : 'partially_paid';
    const updated = await tx.query('UPDATE payroll_runs SET status=$2, version=version+1 WHERE id=$1 RETURNING version', [line.payroll_run_id, nextStatus]);
    await audit(tx, actor, 'payroll.line.settled', 'payroll_settlement', {
      payrollLineId: line.id, employeeId: line.employee_id, month: line.month,
      settledPiasters: amountNumber, notes, runStatus: nextStatus
    });
    const details = {
      duplicate: false, settlementId: actor.entityId, payrollLineId: line.id,
      settledPiasters: amountNumber, remainingPiasters: Number(remaining - amount), runStatus: nextStatus
    };
    return Object.freeze({ status: 'applied', ...details, details, entityVersion: updated.rows[0].version });
  });
}

function money(piasters) {
  return `${(Number(piasters ?? 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ج.م`;
}

function mapRunRow(row) {
  return {
    id: row.id, month: row.month, status: row.status, statusLabel: STATUS_LABELS[row.status] ?? row.status,
    preparedAt: row.prepared_at, approvedAt: row.approved_at,
    lineCount: Number(row.line_count ?? 0),
    totalBasicPiasters: Number(row.total_basic ?? 0), totalAdditionsPiasters: Number(row.total_additions ?? 0),
    totalDeductionsPiasters: Number(row.total_deductions ?? 0), totalAdvancePiasters: Number(row.total_advance ?? 0),
    totalNetPiasters: Number(row.total_net ?? 0), totalPaidPiasters: Number(row.total_paid ?? 0),
    totalSettledPiasters: Number(row.total_settled ?? 0)
  };
}

export async function getPayrollRunReport(db, principal, runId) {
  requirePayrollPrincipal(principal);
  if (!UUID_RE.test(runId ?? '')) throw invalid('PAYROLL_RUN_INVALID', 'runId', 'كشف الأجر غير صالح.');
  const runResult = await db.query(`
    SELECT r.id, r.month, r.status, r.prepared_at, r.approved_at,
      COUNT(l.id)::int AS line_count,
      COALESCE(SUM(l.basic_piasters),0)::bigint AS total_basic,
      COALESCE(SUM(l.additions_piasters),0)::bigint AS total_additions,
      COALESCE(SUM(l.deductions_piasters),0)::bigint AS total_deductions,
      COALESCE(SUM(l.advance_piasters),0)::bigint AS total_advance,
      COALESCE(SUM(l.net_piasters),0)::bigint AS total_net,
      COALESCE((SELECT SUM(p.paid_piasters) FROM payroll_payments p JOIN payroll_lines pl ON pl.id=p.payroll_line_id WHERE pl.payroll_run_id=r.id),0)::bigint AS total_paid,
      COALESCE((SELECT SUM(s.settled_piasters) FROM payroll_settlements s JOIN payroll_lines pl ON pl.id=s.payroll_line_id WHERE pl.payroll_run_id=r.id),0)::bigint AS total_settled
    FROM payroll_runs r LEFT JOIN payroll_lines l ON l.payroll_run_id=r.id
    WHERE r.id=$1 GROUP BY r.id
  `, [runId]);
  if (!runResult.rows[0]) throw new DomainError('PAYROLL_RUN_NOT_FOUND', 404, 'كشف الأجر مش موجود.');
  const linesResult = await db.query(`
    SELECT l.id, l.employee_id, e.employee_code, e.full_name, d.name AS department_name,
      cc.code AS cost_center_code, cc.name AS cost_center_name,
      l.basic_piasters, l.additions_piasters, l.deductions_piasters, l.advance_piasters, l.net_piasters, l.snapshot,
      COALESCE((SELECT SUM(p.paid_piasters) FROM payroll_payments p WHERE p.payroll_line_id=l.id),0)::bigint AS paid_piasters,
      COALESCE((SELECT SUM(s.settled_piasters) FROM payroll_settlements s WHERE s.payroll_line_id=l.id),0)::bigint AS settled_piasters
    FROM payroll_lines l
    JOIN employees e ON e.id=l.employee_id
    LEFT JOIN departments d ON d.id=e.department_id
    LEFT JOIN LATERAL (SELECT code, name FROM cost_centers WHERE department_id=e.department_id AND active=TRUE ORDER BY code LIMIT 1) cc ON TRUE
    WHERE l.payroll_run_id=$1
    ORDER BY e.full_name, e.employee_code
  `, [runId]);
  const lines = linesResult.rows.map((row) => {
    const net = Number(row.net_piasters);
    const paid = Number(row.paid_piasters);
    const settled = Number(row.settled_piasters);
    const snapshot = row.snapshot && typeof row.snapshot === 'object' ? row.snapshot : {};
    return Object.freeze({
      id: row.id, employeeId: row.employee_id, employeeCode: row.employee_code, employeeName: row.full_name,
      departmentName: row.department_name ?? '—', costCenterCode: row.cost_center_code ?? '—',
      costCenterName: row.cost_center_name ?? 'غير موزع',
      basicPiasters: Number(row.basic_piasters), additionsPiasters: Number(row.additions_piasters),
      deductionsPiasters: Number(row.deductions_piasters), advancePiasters: Number(row.advance_piasters),
      netPiasters: net, paidPiasters: paid, settledPiasters: settled,
      remainingPiasters: Math.max(0, net - paid - settled),
      breakdown: Object.freeze({
        entitlementHalfDays: snapshot.entitlementHalfDays ?? null,
        absenceHalfDays: snapshot.absenceHalfDays ?? null,
        entitlementPiasters: Number(snapshot.entitlementPiasters ?? row.basic_piasters),
        absenceDeductionPiasters: Number(snapshot.absenceDeductionPiasters ?? 0),
        overtimeHours: snapshot.overtimeHours ?? 0,
        overtimePiasters: Number(snapshot.overtimePiasters ?? 0),
        bonusPiasters: Number(snapshot.bonusPiasters ?? 0),
        cashDeductionsPiasters: Number(snapshot.cashDeductionsPiasters ?? 0),
        netBeforeAdvancePiasters: Number(snapshot.netBeforeAdvancePiasters ?? net),
        advanceAppliedPiasters: Number(snapshot.advanceAppliedPiasters ?? row.advance_piasters)
      })
    });
  });
  return Object.freeze({ run: mapRunRow(runResult.rows[0]), lines: Object.freeze(lines) });
}

export async function getPayrollPayslip(db, principal, employeeId, month) {
  requirePayrollPrincipal(principal);
  if (!UUID_RE.test(employeeId ?? '')) throw invalid('EMPLOYEE_ID_INVALID', 'employeeId', 'الموظف غير صالح.');
  const safeMonth = validMonth(month);
  const lineResult = await db.query(`
    SELECT l.id AS payroll_line_id, r.id AS run_id, r.month, r.status AS run_status,
      e.id AS employee_id, e.employee_code, e.full_name, d.name AS department_name,
      cc.code AS cost_center_code, cc.name AS cost_center_name,
      l.basic_piasters, l.additions_piasters, l.deductions_piasters, l.advance_piasters, l.net_piasters, l.snapshot
    FROM payroll_lines l JOIN payroll_runs r ON r.id=l.payroll_run_id
    JOIN employees e ON e.id=l.employee_id
    LEFT JOIN departments d ON d.id=e.department_id
    LEFT JOIN LATERAL (SELECT code, name FROM cost_centers WHERE department_id=e.department_id AND active=TRUE ORDER BY code LIMIT 1) cc ON TRUE
    WHERE l.employee_id=$1 AND r.month=$2
  `, [employeeId, safeMonth]);
  if (!lineResult.rows[0]) throw new DomainError('PAYSLIP_NOT_FOUND', 404, 'كشف راتب الموظف للشهر ده مش موجود.');
  const row = lineResult.rows[0];
  const paymentsResult = await db.query(`
    SELECT p.id, p.paid_piasters::text AS paid_piasters, p.paid_at, p.operation_id
    FROM payroll_payments p WHERE p.payroll_line_id=$1 ORDER BY p.paid_at, p.id
  `, [row.payroll_line_id]);
  const settlementResult = await db.query(`
    SELECT id, settled_piasters::text AS settled_piasters, settled_at, notes
    FROM payroll_settlements WHERE payroll_line_id=$1
  `, [row.payroll_line_id]);
  const snapshot = row.snapshot && typeof row.snapshot === 'object' ? row.snapshot : {};
  const payments = paymentsResult.rows.map((payment) => ({
    id: payment.id, paidPiasters: Number(payment.paid_piasters), paidAt: payment.paid_at
  }));
  const settledPiasters = settlementResult.rows.reduce((sum, item) => sum + Number(item.settled_piasters), 0);
  const paidPiasters = payments.reduce((sum, item) => sum + item.paidPiasters, 0);
  return Object.freeze({
    month: row.month, runId: row.run_id, runStatus: row.run_status,
    statusLabel: STATUS_LABELS[row.run_status] ?? row.run_status,
    employee: Object.freeze({
      id: row.employee_id, code: row.employee_code, name: row.full_name,
      departmentName: row.department_name ?? '—', costCenterCode: row.cost_center_code ?? '—',
      costCenterName: row.cost_center_name ?? 'غير موزع'
    }),
    basicPiasters: Number(row.basic_piasters), additionsPiasters: Number(row.additions_piasters),
    deductionsPiasters: Number(row.deductions_piasters), advancePiasters: Number(row.advance_piasters),
    netPiasters: Number(row.net_piasters), paidPiasters, settledPiasters,
    remainingPiasters: Math.max(0, Number(row.net_piasters) - paidPiasters - settledPiasters),
    breakdown: Object.freeze({
      entitlementHalfDays: snapshot.entitlementHalfDays ?? null,
      absenceHalfDays: snapshot.absenceHalfDays ?? null,
      entitlementPiasters: Number(snapshot.entitlementPiasters ?? row.basic_piasters),
      absenceDeductionPiasters: Number(snapshot.absenceDeductionPiasters ?? 0),
      overtimeHours: snapshot.overtimeHours ?? 0,
      overtimePiasters: Number(snapshot.overtimePiasters ?? 0),
      bonusPiasters: Number(snapshot.bonusPiasters ?? 0),
      cashDeductionsPiasters: Number(snapshot.cashDeductionsPiasters ?? 0),
      netBeforeAdvancePiasters: Number(snapshot.netBeforeAdvancePiasters ?? row.net_piasters),
      advanceAppliedPiasters: Number(snapshot.advanceAppliedPiasters ?? row.advance_piasters)
    }),
    payments: Object.freeze(payments),
    settlement: settlementResult.rows[0] ? Object.freeze({
      id: settlementResult.rows[0].id, settledPiasters: Number(settlementResult.rows[0].settled_piasters),
      settledAt: settlementResult.rows[0].settled_at, notes: settlementResult.rows[0].notes
    }) : null
  });
}

export async function getPayrollEmployeeFile(db, principal, employeeId) {
  requirePayrollPrincipal(principal);
  if (!UUID_RE.test(employeeId ?? '')) throw invalid('EMPLOYEE_ID_INVALID', 'employeeId', 'الموظف غير صالح.');
  const employeeResult = await db.query(`
    SELECT e.id, e.employee_code, e.full_name, e.status, e.start_date::text AS start_date,
      e.department_id, d.name AS department_name, cc.id AS cost_center_id, cc.code AS cost_center_code, cc.name AS cost_center_name
    FROM employees e
    LEFT JOIN departments d ON d.id=e.department_id
    LEFT JOIN LATERAL (SELECT id, code, name FROM cost_centers WHERE department_id=e.department_id AND active=TRUE ORDER BY code LIMIT 1) cc ON TRUE
    WHERE e.id=$1 AND e.deleted_at IS NULL
  `, [employeeId]);
  if (!employeeResult.rows[0]) throw new DomainError('EMPLOYEE_NOT_FOUND', 404, 'الموظف مش موجود.');
  const salaries = await db.query(`
    SELECT s.id, s.effective_month, s.basic_piasters::text AS basic_piasters, s.created_at, u.login AS approved_by_login
    FROM salary_history s LEFT JOIN users u ON u.id=s.approved_by
    WHERE s.employee_id=$1 ORDER BY s.effective_month DESC, s.created_at DESC
  `, [employeeId]);
  const adjustments = await db.query(`
    SELECT id, adjustment_date::text AS adjustment_date, kind, amount_piasters::text AS amount_piasters,
      days::text AS days, hours::text AS hours, reason, created_at
    FROM payroll_adjustments WHERE employee_id=$1
    ORDER BY adjustment_date DESC, created_at DESC LIMIT 100
  `, [employeeId]);
  const advances = await db.query(`
    SELECT a.id, a.issued_piasters::text AS issued_piasters, a.issued_at, a.reason,
      COALESCE((SELECT SUM(ai.amount_piasters) FROM advance_installments ai WHERE ai.advance_id=a.id AND ai.status<>'cancelled'),0)::bigint AS scheduled_piasters,
      COALESCE((SELECT SUM(ae.amount_piasters) FROM advance_events ae WHERE ae.advance_id=a.id AND ae.event_type IN ('repaid','payroll_applied')),0)::bigint AS applied_piasters
    FROM advances a WHERE a.employee_id=$1 ORDER BY a.issued_at DESC
  `, [employeeId]);
  const advanceIds = advances.rows.map((row) => row.id);
  const installments = advanceIds.length ? await db.query(`
    SELECT advance_id, due_month, amount_piasters::text AS amount_piasters, status
    FROM advance_installments WHERE advance_id=ANY($1::uuid[]) ORDER BY due_month, created_at
  `, [advanceIds]) : { rows: [] };
  const installmentsByAdvance = new Map();
  for (const item of installments.rows) {
    const list = installmentsByAdvance.get(item.advance_id) ?? [];
    list.push({ dueMonth: item.due_month, amountPiasters: Number(item.amount_piasters), status: item.status });
    installmentsByAdvance.set(item.advance_id, list);
  }
  const lines = await db.query(`
    SELECT l.id, r.month, r.status AS run_status, l.basic_piasters, l.additions_piasters, l.deductions_piasters,
      l.advance_piasters, l.net_piasters,
      COALESCE((SELECT SUM(p.paid_piasters) FROM payroll_payments p WHERE p.payroll_line_id=l.id),0)::bigint AS paid_piasters,
      COALESCE((SELECT SUM(s.settled_piasters) FROM payroll_settlements s WHERE s.payroll_line_id=l.id),0)::bigint AS settled_piasters
    FROM payroll_lines l JOIN payroll_runs r ON r.id=l.payroll_run_id
    WHERE l.employee_id=$1 ORDER BY r.month DESC LIMIT 36
  `, [employeeId]);
  const settlements = await db.query(`
    SELECT s.id, s.payroll_line_id, r.month, s.settled_piasters::text AS settled_piasters, s.settled_at, s.notes
    FROM payroll_settlements s JOIN payroll_lines l ON l.id=s.payroll_line_id
    JOIN payroll_runs r ON r.id=l.payroll_run_id
    WHERE l.employee_id=$1 ORDER BY s.settled_at DESC
  `, [employeeId]);
  const employeeRow = employeeResult.rows[0];
  const employee = Object.freeze({
    id: employeeRow.id, code: employeeRow.employee_code, fullName: employeeRow.full_name,
    status: employeeRow.status, startDate: employeeRow.start_date, departmentId: employeeRow.department_id,
    departmentName: employeeRow.department_name ?? '—', costCenterId: employeeRow.cost_center_id ?? null,
    costCenterCode: employeeRow.cost_center_code ?? '—', costCenterName: employeeRow.cost_center_name ?? 'غير موزع'
  });
  return Object.freeze({
    employee,
    salaryHistory: Object.freeze(salaries.rows.map((row) => ({
      id: row.id, effectiveMonth: row.effective_month, basicPiasters: Number(row.basic_piasters),
      approvedByLogin: row.approved_by_login, createdAt: row.created_at
    }))),
    adjustments: Object.freeze(adjustments.rows.map((row) => ({
      id: row.id, adjustmentDate: row.adjustment_date, kind: row.kind, kindLabel: KIND_LABELS[row.kind] ?? row.kind,
      amountPiasters: Number(row.amount_piasters), days: row.days === null ? null : Number(row.days),
      hours: row.hours === null ? null : Number(row.hours), reason: row.reason, createdAt: row.created_at
    }))),
    advances: Object.freeze(advances.rows.map((row) => {
      const applied = Number(row.applied_piasters);
      const issued = Number(row.issued_piasters);
      return Object.freeze({
        id: row.id, issuedPiasters: issued, issuedAt: row.issued_at, reason: row.reason,
        scheduledPiasters: Number(row.scheduled_piasters), appliedPiasters: applied,
        remainingPiasters: Math.max(0, Math.min(issued, Number(row.scheduled_piasters)) - applied),
        installments: Object.freeze(installmentsByAdvance.get(row.id) ?? [])
      });
    })),
    payrollLines: Object.freeze(lines.rows.map((row) => ({
      id: row.id, month: row.month, runStatus: row.run_status, basicPiasters: Number(row.basic_piasters),
      additionsPiasters: Number(row.additions_piasters), deductionsPiasters: Number(row.deductions_piasters),
      advancePiasters: Number(row.advance_piasters), netPiasters: Number(row.net_piasters),
      paidPiasters: Number(row.paid_piasters), settledPiasters: Number(row.settled_piasters),
      remainingPiasters: Math.max(0, Number(row.net_piasters) - Number(row.paid_piasters) - Number(row.settled_piasters))
    }))),
    settlements: Object.freeze(settlements.rows.map((row) => ({
      id: row.id, payrollLineId: row.payroll_line_id, month: row.month,
      settledPiasters: Number(row.settled_piasters), settledAt: row.settled_at, notes: row.notes
    })))
  });
}

export async function getPayrollCostCenterReport(db, principal, filters = {}) {
  requirePayrollPrincipal(principal);
  const month = filters.month ? validMonth(filters.month) : null;
  const result = await db.query(`
    SELECT COALESCE(cc.id::text, 'unassigned') AS cost_center_id,
      COALESCE(cc.code, '—') AS cost_center_code, COALESCE(cc.name, 'غير موزع') AS cost_center_name,
      COUNT(DISTINCT l.employee_id)::int AS employee_count,
      COALESCE(SUM(l.basic_piasters),0)::bigint AS basic_piasters,
      COALESCE(SUM(l.additions_piasters),0)::bigint AS additions_piasters,
      COALESCE(SUM(l.deductions_piasters),0)::bigint AS deductions_piasters,
      COALESCE(SUM(l.advance_piasters),0)::bigint AS advance_piasters,
      COALESCE(SUM(l.net_piasters),0)::bigint AS net_piasters
    FROM payroll_lines l
    JOIN payroll_runs r ON r.id=l.payroll_run_id
    JOIN employees e ON e.id=l.employee_id
    LEFT JOIN LATERAL (SELECT id, code, name FROM cost_centers WHERE department_id=e.department_id AND active=TRUE ORDER BY code LIMIT 1) cc ON TRUE
    WHERE ($1::text IS NULL OR r.month=$1)
    GROUP BY cc.id, cc.code, cc.name
    ORDER BY cc.code NULLS LAST
  `, [month]);
  const costCenters = result.rows.map((row) => Object.freeze({
    costCenterId: row.cost_center_id === 'unassigned' ? null : row.cost_center_id,
    costCenterCode: row.cost_center_code, costCenterName: row.cost_center_name,
    employeeCount: Number(row.employee_count), basicPiasters: Number(row.basic_piasters),
    additionsPiasters: Number(row.additions_piasters), deductionsPiasters: Number(row.deductions_piasters),
    advancePiasters: Number(row.advance_piasters), netPiasters: Number(row.net_piasters)
  }));
  const totals = costCenters.reduce((sum, row) => ({
    employeeCount: sum.employeeCount + row.employeeCount,
    basicPiasters: sum.basicPiasters + row.basicPiasters,
    additionsPiasters: sum.additionsPiasters + row.additionsPiasters,
    deductionsPiasters: sum.deductionsPiasters + row.deductionsPiasters,
    advancePiasters: sum.advancePiasters + row.advancePiasters,
    netPiasters: sum.netPiasters + row.netPiasters
  }), { employeeCount: 0, basicPiasters: 0, additionsPiasters: 0, deductionsPiasters: 0, advancePiasters: 0, netPiasters: 0 });
  return Object.freeze({ month, costCenters: Object.freeze(costCenters), totals: Object.freeze(totals) });
}

async function runReportHtml(report, fontBase64) {
  const rows = report.lines.map((line, index) => `<tr>
    <td class="num">${index + 1}</td>
    <td>${escapeHtml(line.employeeCode)} — ${escapeHtml(line.employeeName)}</td>
    <td>${escapeHtml(line.departmentName)} / ${escapeHtml(line.costCenterName)}</td>
    <td class="num">${escapeHtml(money(line.basicPiasters))}</td>
    <td class="num">${escapeHtml(money(line.additionsPiasters))}</td>
    <td class="num">${escapeHtml(money(line.deductionsPiasters))}</td>
    <td class="num">${escapeHtml(money(line.advancePiasters))}</td>
    <td class="num">${escapeHtml(money(line.netPiasters))}</td>
    <td class="num">${escapeHtml(money(line.paidPiasters + line.settledPiasters))}</td>
  </tr>`).join('');
  const run = report.run;
  const body = `
    <header class="doc-header">
      <div><div class="brand">MADAR V3 · مدار</div><h1>مسير الرواتب الشهري</h1>
        <p class="muted">الشهر: <span class="ltr">${escapeHtml(run.month)}</span></p>
        <p><span class="badge">${escapeHtml(run.statusLabel)}</span></p></div>
      <div style="text-align:left"><p class="muted">إجمالي الصافي</p>
        <p class="doc-total ltr">${escapeHtml(money(run.totalNetPiasters))}</p>
        <p class="muted">المدفوع والتسويات: <span class="ltr">${escapeHtml(money(run.totalPaidPiasters + run.totalSettledPiasters))}</span></p></div>
    </header>
    <table><thead><tr><th class="num">#</th><th>الموظف</th><th>القسم / مركز التكلفة</th><th class="num">الأساسي</th>
      <th class="num">الإضافي</th><th class="num">الخصومات</th><th class="num">السلف</th><th class="num">الصافي</th><th class="num">المدفوع</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="9">لا توجد سطور.</td></tr>'}</tbody></table>
    <section class="summary">
      <div><span>إجمالي الأساسي</span><span class="ltr">${escapeHtml(money(run.totalBasicPiasters))}</span></div>
      <div><span>إجمالي الإضافي</span><span class="ltr">${escapeHtml(money(run.totalAdditionsPiasters))}</span></div>
      <div><span>إجمالي الخصومات</span><span class="ltr">${escapeHtml(money(run.totalDeductionsPiasters))}</span></div>
      <div><span>إجمالي السلف المخصومة</span><span class="ltr">${escapeHtml(money(run.totalAdvancePiasters))}</span></div>
      <div class="grand"><span>إجمالي الصافي</span><span class="ltr">${escapeHtml(money(run.totalNetPiasters))}</span></div>
    </section>
    <p class="footer">مستند صادر محليًا من MADAR V3 · ${escapeHtml(formatArabicDateTime(new Date().toISOString()))}</p>`;
  return wrapArabicDocumentHtml({ title: `مسير رواتب ${run.month}`, fontBase64, body });
}

async function payslipHtml(payslip, fontBase64) {
  const b = payslip.breakdown;
  const body = `
    <header class="doc-header">
      <div><div class="brand">MADAR V3 · مدار</div><h1>كشف راتب موظف</h1>
        <p class="muted">الشهر: <span class="ltr">${escapeHtml(payslip.month)}</span></p>
        <p><span class="badge">${escapeHtml(payslip.statusLabel)}</span></p></div>
      <div style="text-align:left"><p class="muted">صافي المستحق</p>
        <p class="doc-total ltr">${escapeHtml(money(payslip.netPiasters))}</p>
        <p class="muted">المتبقي: <span class="ltr">${escapeHtml(money(payslip.remainingPiasters))}</span></p></div>
    </header>
    <section class="summary">
      <div><span>الموظف</span><strong>${escapeHtml(payslip.employee.name)}</strong></div>
      <div><span>كود الموظف</span><span class="ltr">${escapeHtml(payslip.employee.code)}</span></div>
      <div><span>القسم</span><span>${escapeHtml(payslip.employee.departmentName)}</span></div>
      <div><span>مركز التكلفة</span><span>${escapeHtml(payslip.employee.costCenterName)} (${escapeHtml(payslip.employee.costCenterCode)})</span></div>
    </section>
    <h2>تفاصيل الحساب</h2>
    <section class="summary">
      <div><span>الأجر الأساسي الشهري</span><span class="ltr">${escapeHtml(money(payslip.basicPiasters))}</span></div>
      <div><span>أيام الاستحقاق (نصف يوم)</span><span class="ltr">${escapeHtml(String(b.entitlementHalfDays ?? '—'))}</span></div>
      <div><span>المستحق الأساسي</span><span class="ltr">${escapeHtml(money(b.entitlementPiasters))}</span></div>
      <div><span>غياب (نصف يوم)</span><span class="ltr">${escapeHtml(String(b.absenceHalfDays ?? 0))}</span></div>
      <div><span>خصم الغياب</span><span class="ltr">${escapeHtml(money(b.absenceDeductionPiasters))}</span></div>
      <div><span>ساعات إضافية</span><span class="ltr">${escapeHtml(String(b.overtimeHours))}</span></div>
      <div><span>قيمة الإضافي</span><span class="ltr">${escapeHtml(money(b.overtimePiasters))}</span></div>
      <div><span>مكافآت</span><span class="ltr">${escapeHtml(money(b.bonusPiasters))}</span></div>
      <div><span>خصومات نقدية</span><span class="ltr">${escapeHtml(money(b.cashDeductionsPiasters))}</span></div>
      <div><span>الصافي قبل السلف</span><span class="ltr">${escapeHtml(money(b.netBeforeAdvancePiasters))}</span></div>
      <div><span>خصم السلف</span><span class="ltr">${escapeHtml(money(b.advanceAppliedPiasters))}</span></div>
      <div class="grand"><span>الصافي المستحق</span><span class="ltr">${escapeHtml(money(payslip.netPiasters))}</span></div>
    </section>
    <h2>المدفوعات</h2>
    <table><thead><tr><th>التاريخ</th><th class="num">المبلغ</th></tr></thead>
      <tbody>${payslip.payments.length ? payslip.payments.map((payment) => `<tr><td>${escapeHtml(formatArabicDate(payment.paidAt))}</td><td class="num">${escapeHtml(money(payment.paidPiasters))}</td></tr>`).join('') : '<tr><td colspan="2">لا توجد دفعات مسجلة.</td></tr>'}</tbody></table>
    <p class="footer">مستند صادر محليًا من MADAR V3 · ${escapeHtml(formatArabicDateTime(new Date().toISOString()))}</p>`;
  return wrapArabicDocumentHtml({ title: `كشف راتب ${payslip.employee.name} ${payslip.month}`, fontBase64, body });
}

export async function renderPayrollRunPdf(db, principal, runId) {
  const report = await getPayrollRunReport(db, principal, runId);
  const font = await loadArabicFont();
  const html = await runReportHtml(report, font.toString('base64'));
  const bytes = await renderArabicHtmlToPdf(html, { errorCode: 'PAYROLL_PDF_FAILED' });
  return Object.freeze({ bytes, runId: report.run.id, month: report.run.month, filename: `payroll-${report.run.month}.pdf` });
}

export async function exportPayrollRunExcel(db, principal, runId) {
  const report = await getPayrollRunReport(db, principal, runId);
  const bytes = await buildXlsxWorkbook([{
    name: `رواتب ${report.run.month}`,
    columns: [
      { title: 'الموظف', width: 26 }, { title: 'الكود', width: 12 }, { title: 'القسم', width: 18 },
      { title: 'مركز التكلفة', width: 18 }, { title: 'الأساسي', width: 14 }, { title: 'الإضافي', width: 14 },
      { title: 'الخصومات', width: 14 }, { title: 'السلف', width: 14 }, { title: 'الصافي', width: 14 },
      { title: 'المدفوع', width: 14 }, { title: 'المتبقي', width: 14 }
    ],
    rows: report.lines.map((line) => [
      line.employeeName, line.employeeCode, line.departmentName, line.costCenterName,
      line.basicPiasters / 100, line.additionsPiasters / 100, line.deductionsPiasters / 100,
      line.advancePiasters / 100, line.netPiasters / 100, (line.paidPiasters + line.settledPiasters) / 100,
      line.remainingPiasters / 100
    ])
  }]);
  return Object.freeze({ bytes, runId: report.run.id, month: report.run.month, filename: `payroll-${report.run.month}.xlsx` });
}

export async function renderPayrollPayslipPdf(db, principal, employeeId, month) {
  const payslip = await getPayrollPayslip(db, principal, employeeId, month);
  const font = await loadArabicFont();
  const html = await payslipHtml(payslip, font.toString('base64'));
  const bytes = await renderArabicHtmlToPdf(html, { errorCode: 'PAYROLL_PDF_FAILED' });
  return Object.freeze({ bytes, employeeId, month: payslip.month, filename: `payslip-${payslip.employee.code}-${payslip.month}.pdf` });
}

export async function exportPayrollPayslipExcel(db, principal, employeeId, month) {
  const payslip = await getPayrollPayslip(db, principal, employeeId, month);
  const b = payslip.breakdown;
  const bytes = await buildXlsxWorkbook([{
    name: `كشف راتب ${payslip.month}`,
    columns: [{ title: 'البند', width: 28 }, { title: 'القيمة', width: 18 }],
    rows: [
      ['الموظف', payslip.employee.name], ['الكود', payslip.employee.code], ['الشهر', payslip.month],
      ['الأساسي', payslip.basicPiasters / 100], ['المستحق الأساسي', b.entitlementPiasters / 100],
      ['خصم الغياب', b.absenceDeductionPiasters / 100], ['قيمة الإضافي', b.overtimePiasters / 100],
      ['المكافآت', b.bonusPiasters / 100], ['خصومات نقدية', b.cashDeductionsPiasters / 100],
      ['الصافي قبل السلف', b.netBeforeAdvancePiasters / 100], ['خصم السلف', b.advanceAppliedPiasters / 100],
      ['الصافي المستحق', payslip.netPiasters / 100], ['المدفوع', payslip.paidPiasters / 100],
      ['التسوية النهائية', payslip.settledPiasters / 100], ['المتبقي', payslip.remainingPiasters / 100]
    ]
  }]);
  return Object.freeze({ bytes, employeeId, month: payslip.month, filename: `payslip-${payslip.employee.code}-${payslip.month}.xlsx` });
}

export async function exportPayrollCostCenterExcel(db, principal, filters = {}) {
  const report = await getPayrollCostCenterReport(db, principal, filters);
  const bytes = await buildXlsxWorkbook([{
    name: report.month ? `مراكز ${report.month}` : 'مراكز التكلفة',
    columns: [
      { title: 'كود مركز التكلفة', width: 18 }, { title: 'مركز التكلفة', width: 24 },
      { title: 'عدد الموظفين', width: 14 }, { title: 'الأساسي', width: 14 }, { title: 'الإضافي', width: 14 },
      { title: 'الخصومات', width: 14 }, { title: 'السلف', width: 14 }, { title: 'الصافي', width: 14 }
    ],
    rows: [
      ...report.costCenters.map((row) => [
        row.costCenterCode, row.costCenterName, row.employeeCount, row.basicPiasters / 100,
        row.additionsPiasters / 100, row.deductionsPiasters / 100, row.advancePiasters / 100, row.netPiasters / 100
      ]),
      ['', 'الإجمالي', report.totals.employeeCount, report.totals.basicPiasters / 100,
        report.totals.additionsPiasters / 100, report.totals.deductionsPiasters / 100,
        report.totals.advancePiasters / 100, report.totals.netPiasters / 100]
    ]
  }]);
  return Object.freeze({ bytes, month: report.month, filename: `payroll-cost-centers${report.month ? '-' + report.month : ''}.xlsx` });
}

export async function renderPayrollCostCenterPdf(db, principal, filters = {}) {
  const report = await getPayrollCostCenterReport(db, principal, filters);
  const font = await loadArabicFont();
  const rows = report.costCenters.map((row, index) => `<tr>
    <td class="num">${index + 1}</td>
    <td>${escapeHtml(row.costCenterCode)} — ${escapeHtml(row.costCenterName)}</td>
    <td class="num">${escapeHtml(String(row.employeeCount))}</td>
    <td class="num">${escapeHtml(money(row.basicPiasters))}</td>
    <td class="num">${escapeHtml(money(row.additionsPiasters))}</td>
    <td class="num">${escapeHtml(money(row.deductionsPiasters))}</td>
    <td class="num">${escapeHtml(money(row.advancePiasters))}</td>
    <td class="num">${escapeHtml(money(row.netPiasters))}</td>
  </tr>`).join('');
  const t = report.totals;
  const body = `
    <header class="doc-header">
      <div><div class="brand">MADAR V3 · مدار</div><h1>تقرير الرواتب حسب مراكز التكلفة</h1>
        <p class="muted">${report.month ? `الشهر: <span class="ltr">${escapeHtml(report.month)}</span>` : 'كل الفترات'}</p></div>
      <div style="text-align:left"><p class="muted">إجمالي الصافي</p>
        <p class="doc-total ltr">${escapeHtml(money(t.netPiasters))}</p></div>
    </header>
    <table><thead><tr><th class="num">#</th><th>مركز التكلفة</th><th class="num">الموظفون</th>
      <th class="num">الأساسي</th><th class="num">الإضافي</th><th class="num">الخصومات</th>
      <th class="num">السلف</th><th class="num">الصافي</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="8">لا توجد بيانات رواتب محسوبة بعد.</td></tr>'}</tbody></table>
    <section class="summary">
      <div><span>عدد الموظفين</span><span class="ltr">${escapeHtml(String(t.employeeCount))}</span></div>
      <div><span>إجمالي الأساسي</span><span class="ltr">${escapeHtml(money(t.basicPiasters))}</span></div>
      <div><span>إجمالي الإضافي</span><span class="ltr">${escapeHtml(money(t.additionsPiasters))}</span></div>
      <div><span>إجمالي الخصومات</span><span class="ltr">${escapeHtml(money(t.deductionsPiasters))}</span></div>
      <div class="grand"><span>إجمالي الصافي</span><span class="ltr">${escapeHtml(money(t.netPiasters))}</span></div>
    </section>
    <p class="footer">مستند صادر محليًا من MADAR V3 · ${escapeHtml(formatArabicDateTime(new Date().toISOString()))}</p>`;
  const html = await wrapArabicDocumentHtml({ title: 'تقرير الرواتب حسب مراكز التكلفة', fontBase64: font.toString('base64'), body });
  const bytes = await renderArabicHtmlToPdf(html, { errorCode: 'PAYROLL_PDF_FAILED' });
  return Object.freeze({ bytes, month: report.month, filename: `payroll-cost-centers${report.month ? '-' + report.month : ''}.pdf` });
}
