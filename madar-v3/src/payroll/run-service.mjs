import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { calculateEntitlementHalfDays, calculatePayroll } from './calculator.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

function requireFinanceAdmin(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'payroll.manage'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.operationId ?? '')
      || !UUID_RE.test(actor.entityId ?? '')) {
    throw new DomainError('PAYROLL_FORBIDDEN', 403, 'الإجراءات المالية متاحة للأدمن المعتمد فقط.');
  }
}

function requireAdapter(db) {
  if (!db || typeof db.query !== 'function') {
    throw new TypeError('payroll database adapter requires query support');
  }
}

function withTransaction(db, callback) {
  requireAdapter(db);
  return typeof db.transaction === 'function' ? db.transaction(callback) : Promise.resolve(callback(db));
}

function toSafePiasters(value, field) {
  let amount;
  try {
    amount = BigInt(value);
  } catch {
    throw new DomainError('PAYROLL_DATA_REVIEW_REQUIRED', 409, 'فيه قيمة مالية محتاجة مراجعة قبل تجهيز كشف الأجر.');
  }
  if (amount < 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DomainError('PAYROLL_DATA_REVIEW_REQUIRED', 409, 'فيه قيمة مالية محتاجة مراجعة قبل تجهيز كشف الأجر.', { fieldNames: [field] });
  }
  return Number(amount);
}

function toAmount(value, field) {
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount) || amount < 0) {
    throw new DomainError('PAYROLL_DATA_REVIEW_REQUIRED', 409, 'فيه حركة أجور محتاجة مراجعة.');
  }
  return amount;
}

function sumAdjustments(rows) {
  let absenceHalfDays = 0;
  let overtimeHours = 0;
  let bonusPiasters = 0;
  let cashDeductionsPiasters = 0;
  for (const row of rows) {
    if (row.kind === 'correction') {
      throw new DomainError('PAYROLL_CORRECTION_REVIEW_REQUIRED', 409, 'فيه تسوية قديمة محتاجة قرار يدوي قبل تجهيز كشف الأجر.');
    }
    if (row.kind === 'absence') {
      const halfDays = toAmount(row.days, 'absenceDays') * 2;
      if (!Number.isSafeInteger(halfDays)) {
        throw new DomainError('PAYROLL_ADJUSTMENT_REVIEW_REQUIRED', 409, 'أيام الغياب لازم تكون يوم كامل أو نصف يوم.');
      }
      absenceHalfDays += halfDays;
    } else if (row.kind === 'overtime') {
      const hours = toAmount(row.hours, 'overtimeHours');
      if (!Number.isSafeInteger(hours)) {
        throw new DomainError('PAYROLL_ADJUSTMENT_REVIEW_REQUIRED', 409, 'الساعات الإضافية لازم تكون ساعات كاملة.');
      }
      overtimeHours += hours;
    } else if (row.kind === 'bonus') {
      bonusPiasters += toSafePiasters(row.amount_piasters, 'bonusPiasters');
    } else if (row.kind === 'deduction') {
      cashDeductionsPiasters += toSafePiasters(row.amount_piasters, 'cashDeductionsPiasters');
    } else {
      throw new DomainError('PAYROLL_ADJUSTMENT_REVIEW_REQUIRED', 409, 'نوع حركة الأجر محتاج مراجعة.');
    }
  }
  for (const amount of [absenceHalfDays, overtimeHours, bonusPiasters, cashDeductionsPiasters]) {
    if (!Number.isSafeInteger(amount)) {
      throw new DomainError('PAYROLL_ADJUSTMENT_REVIEW_REQUIRED', 409, 'إجمالي حركات الأجر أكبر من النطاق المدعوم.');
    }
  }
  return { absenceHalfDays, overtimeHours, bonusPiasters, cashDeductionsPiasters };
}

function validateManualEntitlements(value) {
  if (value === undefined) return Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw new DomainError('PAYROLL_INPUT_INVALID', 400, 'قرارات استحقاق اليوم 31 مش بصيغة صالحة.');
  }
  const entries = Object.entries(value);
  for (const [employeeId, halfDays] of entries) {
    if (!UUID_RE.test(employeeId) || !Number.isSafeInteger(halfDays) || halfDays < 0 || halfDays > 60) {
      throw new DomainError('PAYROLL_INPUT_INVALID', 400, 'قرارات استحقاق اليوم 31 محتاجة مراجعة.');
    }
  }
  return value;
}

async function loadDueAdvances(tx, employeeId, month) {
  const locked = await tx.query(`
    SELECT a.id
    FROM advances a
    WHERE a.employee_id=$1
      AND to_char(a.issued_at AT TIME ZONE 'Africa/Cairo', 'YYYY-MM') <= $2
      AND EXISTS (
        SELECT 1 FROM advance_installments ai
        WHERE ai.advance_id=a.id AND ai.due_month <= $2 AND ai.status <> 'cancelled'
      )
    ORDER BY a.issued_at, a.id
    FOR UPDATE OF a
  `, [employeeId, month]);
  if (locked.rows.length === 0) return [];
  const result = await tx.query(`
    SELECT a.id, a.issued_at,
      COALESCE((SELECT SUM(ai.amount_piasters) FROM advance_installments ai
        WHERE ai.advance_id=a.id AND ai.due_month <= $2 AND ai.status <> 'cancelled'), 0)::bigint AS scheduled_piasters,
      COALESCE((SELECT SUM(ae.amount_piasters) FROM advance_events ae
        WHERE ae.advance_id=a.id AND ae.event_type IN ('repaid','payroll_applied')), 0)::bigint AS applied_piasters,
      EXISTS (SELECT 1 FROM advance_events ae
        WHERE ae.advance_id=a.id AND ae.event_type IN ('adjusted','reversed')) AS needs_review
    FROM advances a
    WHERE a.id = ANY($1::uuid[])
    ORDER BY a.issued_at, a.id
  `, [locked.rows.map((row) => row.id), month]);
  return result.rows.map((row) => {
    if (row.needs_review === true) {
      throw new DomainError('ADVANCE_HISTORY_REVIEW_REQUIRED', 409, 'تسوية السلفة محتاجة مراجعة قبل خصم القسط.');
    }
    const due = BigInt(row.scheduled_piasters) - BigInt(row.applied_piasters);
    return Object.freeze({
      advanceId: row.id,
      issuedAt: row.issued_at,
      duePiasters: toSafePiasters(due > 0n ? due : 0n, 'advanceBalancePiasters')
    });
  }).filter((advance) => advance.duePiasters > 0);
}

function allocateAdvances(advances, amountPiasters) {
  let remaining = amountPiasters;
  const applications = [];
  for (const advance of advances) {
    if (remaining === 0) break;
    const appliedPiasters = Math.min(advance.duePiasters, remaining);
    if (appliedPiasters > 0) applications.push(Object.freeze({ advanceId: advance.advanceId, appliedPiasters }));
    remaining -= appliedPiasters;
  }
  return Object.freeze(applications);
}

async function loadEmployeeInputs(tx, employee, month, manualEntitlements) {
  if (!employee.start_date_text) {
    throw new DomainError('EMPLOYEE_START_DATE_REQUIRED', 409, 'تاريخ بداية العمل مطلوب قبل تجهيز كشف الأجر.');
  }
  const startMonth = employee.start_date_text.slice(0, 7);
  if (startMonth > month) {
    throw new DomainError('EMPLOYEE_START_DATE_INVALID', 409, 'تاريخ بداية العمل بعد شهر كشف الأجر.');
  }
  const startDay = startMonth === month ? Number(employee.start_date_text.slice(8, 10)) : 1;
  const manualEntitlementHalfDays = Object.hasOwn(manualEntitlements, employee.id)
    ? manualEntitlements[employee.id]
    : undefined;
  const entitlement = calculateEntitlementHalfDays({ startDay, manualEntitlementHalfDays });
  if (entitlement.status !== 'ready') {
    throw new DomainError('PAYROLL_REVIEW_REQUIRED', 409, 'الحساب محتاج قرار يدوي قبل تجهيز كشف الأجر.');
  }

  const salaryResult = await tx.query(`
    SELECT s.id, s.basic_piasters,
      (SELECT COUNT(*)::int FROM salary_history v
       WHERE v.employee_id=s.employee_id AND v.effective_month <= $2 AND v.approved_by IS NOT NULL) AS salary_version
    FROM salary_history s
    WHERE s.employee_id=$1 AND s.effective_month <= $2 AND s.approved_by IS NOT NULL
    ORDER BY s.effective_month DESC, s.id DESC
    LIMIT 1
    FOR SHARE OF s
  `, [employee.id, month]);
  const salary = salaryResult.rows[0];
  if (!salary) {
    throw new DomainError('SALARY_HISTORY_REQUIRED', 409, 'الأجر الأساسي المعتمد للشهر مطلوب قبل التجهيز.');
  }
  const monthlySalaryPiasters = toSafePiasters(salary.basic_piasters, 'monthlySalaryPiasters');
  if (monthlySalaryPiasters === 0) {
    throw new DomainError('SALARY_HISTORY_REQUIRED', 409, 'الأجر الأساسي المعتمد للشهر مطلوب قبل التجهيز.');
  }
  const salaryVersion = Number(salary.salary_version);
  if (!Number.isSafeInteger(salaryVersion) || salaryVersion < 1) {
    throw new DomainError('SALARY_HISTORY_INVALID', 409, 'تاريخ الأجر الأساسي محتاج مراجعة.');
  }

  const adjustmentsResult = await tx.query(`
    SELECT id, kind, amount_piasters, days::text AS days, hours::text AS hours
    FROM payroll_adjustments
    WHERE employee_id=$1 AND adjustment_date >= ($2 || '-01')::date
      AND adjustment_date < (($2 || '-01')::date + INTERVAL '1 month')::date
    ORDER BY adjustment_date, id
    FOR SHARE
  `, [employee.id, month]);
  const adjustments = sumAdjustments(adjustmentsResult.rows);
  const advances = await loadDueAdvances(tx, employee.id, month);
  const advanceBalancePiasters = advances.reduce((sum, advance) => sum + advance.duePiasters, 0);
  if (!Number.isSafeInteger(advanceBalancePiasters)) {
    throw new DomainError('ADVANCE_HISTORY_REVIEW_REQUIRED', 409, 'إجمالي أقساط السلف محتاج مراجعة.');
  }
  const calculated = calculatePayroll({
    monthlySalaryPiasters,
    salaryVersion,
    startDay,
    entitlementHalfDays: entitlement.entitlementHalfDays,
    manualEntitlementHalfDays,
    absenceHalfDays: adjustments.absenceHalfDays,
    overtimeHours: adjustments.overtimeHours,
    bonusPiasters: adjustments.bonusPiasters,
    cashDeductionsPiasters: adjustments.cashDeductionsPiasters,
    advanceBalancePiasters
  });
  if (calculated.status !== 'ready') {
    throw new DomainError('PAYROLL_REVIEW_REQUIRED', 409, 'الحساب محتاج قرار يدوي قبل تجهيز كشف الأجر.');
  }
  const advanceApplications = allocateAdvances(advances, calculated.advanceAppliedPiasters);
  if (advanceApplications.reduce((sum, item) => sum + item.appliedPiasters, 0) !== calculated.advanceAppliedPiasters) {
    throw new DomainError('ADVANCE_HISTORY_REVIEW_REQUIRED', 409, 'توزيع أقساط السلف محتاج مراجعة.');
  }
  const absenceDeductionPiasters = calculated.absenceDeductionPiasters;
  const deductionsPiasters = absenceDeductionPiasters + adjustments.cashDeductionsPiasters;
  const additionsPiasters = calculated.overtimePiasters + calculated.bonusPiasters;
  if (!Number.isSafeInteger(deductionsPiasters) || !Number.isSafeInteger(additionsPiasters)) {
    throw new DomainError('PAYROLL_DATA_REVIEW_REQUIRED', 409, 'إجمالي سطر الأجر أكبر من النطاق المدعوم.');
  }
  return Object.freeze({
    employeeId: employee.id,
    monthlySalaryPiasters,
    additionsPiasters,
    deductionsPiasters,
    advancePiasters: calculated.advanceAppliedPiasters,
    cashDuePiasters: calculated.cashDuePiasters,
    salaryHistoryId: salary.id,
    salaryVersion,
    startDate: employee.start_date_text,
    ...calculated,
    advanceApplications
  });
}

export async function preparePayrollRun(db, actor, request) {
  requireFinanceAdmin(actor);
  requireAdapter(db);
  if (!request || typeof request.month !== 'string' || !MONTH_RE.test(request.month)) {
    throw new DomainError('PAYROLL_MONTH_INVALID', 400, 'شهر كشف الأجر لازم يكون بصيغة YYYY-MM.');
  }
  const manualEntitlements = validateManualEntitlements(request.manualEntitlementHalfDaysByEmployee);

  return withTransaction(db, async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['madar_v3_payroll_month:' + request.month]);
    const priorOperation = await tx.query('SELECT id, month FROM payroll_runs WHERE operation_id=$1', [actor.operationId]);
    if (priorOperation.rows[0]) {
      if (priorOperation.rows[0].id !== actor.entityId || priorOperation.rows[0].month !== request.month) {
        throw new DomainError('PAYROLL_OPERATION_ID_REUSED', 409, 'معرّف تجهيز كشف الأجر مستخدم لطلب مختلف.');
      }
      return Object.freeze({ status: 'applied', duplicate: true, payrollRunId: priorOperation.rows[0].id, entityVersion: 1 });
    }
    const priorMonth = await tx.query('SELECT id FROM payroll_runs WHERE month=$1 FOR UPDATE', [request.month]);
    if (priorMonth.rows[0]) throw new DomainError('PAYROLL_RUN_EXISTS', 409, 'كشف الشهر موجود بالفعل.');

    const period = await tx.query("SELECT id FROM accounting_periods WHERE month=$1 AND status='open' FOR SHARE", [request.month]);
    if (!period.rows[0]) throw new DomainError('ACCOUNTING_PERIOD_CLOSED', 409, 'الفترة المحاسبية مقفولة أو مش موجودة.');
    const employees = await tx.query(`
      SELECT id, to_char(start_date, 'YYYY-MM-DD') AS start_date_text
      FROM employees
      WHERE status='active' AND deleted_at IS NULL
      ORDER BY id
      FOR SHARE
    `);
    const activeIds = new Set(employees.rows.map((employee) => employee.id));
    if (Object.keys(manualEntitlements).some((employeeId) => !activeIds.has(employeeId))) {
      throw new DomainError('PAYROLL_INPUT_INVALID', 400, 'فيه قرار يدوي لموظف مش نشط في الكشف.');
    }
    if (employees.rows.length === 0) throw new DomainError('PAYROLL_NO_ACTIVE_EMPLOYEES', 409, 'مفيش موظفين نشطين لتجهيز كشف الأجر.');

    const lines = [];
    for (const employee of employees.rows) lines.push(await loadEmployeeInputs(tx, employee, request.month, manualEntitlements));
    const runId = actor.entityId;
    await tx.query(`
      INSERT INTO payroll_runs (id, operation_id, month, status, prepared_by, prepared_at, created_at)
      VALUES ($1, $2, $3, 'prepared', $4, NOW(), NOW())
    `, [runId, actor.operationId, request.month, actor.userId]);
    for (const line of lines) {
      const snapshot = {
        salaryHistoryId: line.salaryHistoryId,
        salaryVersion: line.salaryVersion,
        startDate: line.startDate,
        entitlementHalfDays: line.entitlementHalfDays,
        absenceHalfDays: line.absenceHalfDays,
        entitlementPiasters: line.entitlementPiasters,
        absenceDeductionPiasters: line.absenceDeductionPiasters,
        overtimeHours: line.overtimeHours,
        overtimePiasters: line.overtimePiasters,
        bonusPiasters: line.bonusPiasters,
        cashDeductionsPiasters: line.cashDeductionsPiasters,
        netBeforeAdvancePiasters: line.netBeforeAdvancePiasters,
        advanceBalancePiasters: line.advanceBalancePiasters,
        advanceAppliedPiasters: line.advanceAppliedPiasters,
        carryForwardAdvancePiasters: line.carryForwardAdvancePiasters,
        cashDuePiasters: line.cashDuePiasters,
        advanceApplications: line.advanceApplications
      };
      await tx.query(`
        INSERT INTO payroll_lines
          (id, payroll_run_id, employee_id, basic_piasters, additions_piasters,
           deductions_piasters, advance_piasters, net_piasters, snapshot)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
      `, [randomUUID(), runId, line.employeeId, line.monthlySalaryPiasters, line.additionsPiasters,
        line.deductionsPiasters, line.advancePiasters, line.cashDuePiasters, JSON.stringify(snapshot)]);
    }
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1, $2, $3, 'payroll.run.prepared', 'payroll_run', $4, NOW(), $5::jsonb)
    `, [randomUUID(), actor.userId, actor.operationId, runId, JSON.stringify({ month: request.month, employeeCount: lines.length })]);
    return Object.freeze({ status: 'applied', duplicate: false, payrollRunId: runId, entityVersion: 1 });
  });
}

async function approvedAccount(tx, mappingKey, expectedType) {
  const result = await tx.query(`
    SELECT a.id, a.account_type FROM account_mappings m
    JOIN accounts a ON a.id=m.account_id
    WHERE m.mapping_key=$1 AND m.approved=TRUE AND a.active=TRUE
    FOR SHARE OF m, a
  `, [mappingKey]);
  const account = result.rows[0];
  if (!account || account.account_type !== expectedType) {
    throw new DomainError('FINANCE_ACCOUNT_MAPPING_REQUIRED', 409, 'تعيين حساب محاسبي معتمد مطلوب قبل اعتماد كشف الأجر.');
  }
  return account.id;
}

async function postPayrollAccrual(tx, { periodId, runId, actor, expenseAccount, payableAccount, advancesAccount, payablePiasters, advancePiasters }) {
  const expensePiasters = payablePiasters + advancePiasters;
  if (!Number.isSafeInteger(expensePiasters) || expensePiasters <= 0) {
    throw new DomainError('PAYROLL_TOTAL_INVALID', 409, 'إجمالي كشف الأجر محتاج مراجعة.');
  }
  const entryId = randomUUID();
  await tx.query(`
    INSERT INTO journal_entries (id, period_id, source_type, source_id, event_id, status, occurred_at, posted_at, posted_by, description)
    VALUES ($1, $2, 'payroll_run', $3, $4, 'posted', NOW(), NOW(), $5, 'Payroll accrual')
  `, [entryId, periodId, runId, actor.operationId, actor.userId]);
  const lines = [
    { accountId: expenseAccount, debit: expensePiasters, credit: 0 },
    { accountId: payableAccount, debit: 0, credit: payablePiasters },
    { accountId: advancesAccount, debit: 0, credit: advancePiasters }
  ].filter((line) => line.debit > 0 || line.credit > 0);
  const debit = lines.reduce((sum, line) => sum + line.debit, 0);
  const credit = lines.reduce((sum, line) => sum + line.credit, 0);
  if (debit !== credit) throw new DomainError('JOURNAL_NOT_BALANCED', 409, 'قيد الأجر مش متوازن؛ الاعتماد اتلغى.');
  for (const line of lines) {
    await tx.query(`
      INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_piasters, credit_piasters, description)
      VALUES ($1, $2, $3, $4, $5, 'Payroll accrual')
    `, [randomUUID(), entryId, line.accountId, line.debit, line.credit]);
  }
}

async function confirmAdvanceApplications(tx, runId, month, lines, actor) {
  const applicationsByAdvance = new Map();
  for (const line of lines) {
    const applications = line.snapshot?.advanceApplications;
    if (!Array.isArray(applications)) throw new DomainError('PAYROLL_SNAPSHOT_INVALID', 409, 'لقطة كشف الأجر محتاجة مراجعة.');
    for (const application of applications) {
      if (!UUID_RE.test(application.advanceId ?? '') || !Number.isSafeInteger(application.appliedPiasters) || application.appliedPiasters <= 0) {
        throw new DomainError('PAYROLL_SNAPSHOT_INVALID', 409, 'توزيع قسط السلفة محتاج مراجعة.');
      }
      const current = applicationsByAdvance.get(application.advanceId) ?? [];
      current.push({ lineId: line.id, appliedPiasters: application.appliedPiasters });
      applicationsByAdvance.set(application.advanceId, current);
    }
  }
  if (applicationsByAdvance.size === 0) return 0;
  const advanceIds = [...applicationsByAdvance.keys()].sort();
  const locked = await tx.query('SELECT id FROM advances WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE', [advanceIds]);
  if (locked.rows.length !== advanceIds.length) throw new DomainError('ADVANCE_HISTORY_REVIEW_REQUIRED', 409, 'سجل سلفة مرتبط بالكشف مش موجود.');

  let totalApplied = 0;
  for (const advanceId of advanceIds) {
    const balances = await tx.query(`
      SELECT
        COALESCE((SELECT SUM(ai.amount_piasters) FROM advance_installments ai
          WHERE ai.advance_id=a.id AND ai.due_month <= $2 AND ai.status <> 'cancelled'), 0)::bigint AS scheduled_piasters,
        COALESCE((SELECT SUM(ae.amount_piasters) FROM advance_events ae
          WHERE ae.advance_id=a.id AND ae.event_type IN ('repaid','payroll_applied')), 0)::bigint AS applied_piasters,
        EXISTS (SELECT 1 FROM advance_events ae
          WHERE ae.advance_id=a.id AND ae.event_type IN ('adjusted','reversed')) AS needs_review
      FROM advances a WHERE a.id=$1
    `, [advanceId, month]);
    const balance = balances.rows[0];
    if (!balance || balance.needs_review) throw new DomainError('ADVANCE_HISTORY_REVIEW_REQUIRED', 409, 'تسوية السلفة محتاجة مراجعة قبل اعتماد كشف الأجر.');
    const due = BigInt(balance.scheduled_piasters) - BigInt(balance.applied_piasters);
    const requested = applicationsByAdvance.get(advanceId).reduce((sum, item) => sum + BigInt(item.appliedPiasters), 0n);
    if (requested <= 0n || requested > (due > 0n ? due : 0n)) {
      throw new DomainError('PAYROLL_ADVANCE_BALANCE_CHANGED', 409, 'رصيد قسط السلفة اتغير بعد تجهيز الكشف؛ جهّز الكشف تاني.');
    }
    for (const application of applicationsByAdvance.get(advanceId)) {
      const operationId = randomUUID();
      await tx.query(`
        INSERT INTO payroll_line_advances (payroll_line_id, advance_id, applied_piasters, operation_id)
        VALUES ($1, $2, $3, $4)
      `, [application.lineId, advanceId, application.appliedPiasters, operationId]);
      await tx.query(`
        INSERT INTO advance_events (id, advance_id, event_type, amount_piasters, occurred_at, operation_id, payroll_line_id, created_by, notes)
        VALUES ($1, $2, 'payroll_applied', $3, NOW(), $4, $5, $6, $7)
      `, [randomUUID(), advanceId, application.appliedPiasters, operationId, application.lineId, actor.userId, 'Payroll advance application ' + runId]);
      totalApplied += application.appliedPiasters;
    }
    const installmentRows = await tx.query(`
      SELECT ai.id, ai.amount_piasters
      FROM advance_installments ai
      WHERE ai.advance_id=$1 AND ai.due_month <= $2 AND ai.status <> 'cancelled'
      ORDER BY ai.due_month, ai.created_at, ai.id
      FOR UPDATE
    `, [advanceId, month]);
    const paidTotal = await tx.query(`
      SELECT COALESCE(SUM(amount_piasters), 0)::bigint AS amount
      FROM advance_events WHERE advance_id=$1 AND event_type IN ('repaid','payroll_applied')
    `, [advanceId]);
    let remainingPaid = BigInt(paidTotal.rows[0].amount);
    for (const installment of installmentRows.rows) {
      const amount = BigInt(installment.amount_piasters);
      let status = 'planned';
      if (remainingPaid >= amount) {
        status = 'paid';
        remainingPaid -= amount;
      } else if (remainingPaid > 0n) {
        status = 'partially_paid';
        remainingPaid = 0n;
      }
      await tx.query('UPDATE advance_installments SET status=$2, version=version+1 WHERE id=$1 AND status<>$2', [installment.id, status]);
    }
  }
  return totalApplied;
}

export async function approvePayrollRun(db, actor, request) {
  requireFinanceAdmin(actor);
  requireAdapter(db);
  if (!request || !UUID_RE.test(request.payrollRunId ?? '') || request.payrollRunId !== actor.entityId) {
    throw new DomainError('PAYROLL_RUN_INVALID', 400, 'كشف الأجر المطلوب مش صالح.');
  }
  return withTransaction(db, async (tx) => {
    const priorOperation = await tx.query('SELECT id FROM payroll_runs WHERE approved_operation_id=$1', [actor.operationId]);
    if (priorOperation.rows[0]) {
      if (priorOperation.rows[0].id !== request.payrollRunId) throw new DomainError('PAYROLL_APPROVAL_ID_REUSED', 409, 'معرّف الاعتماد مستخدم لكشف مختلف.');
      const current = await tx.query('SELECT version FROM payroll_runs WHERE id=$1', [request.payrollRunId]);
      return Object.freeze({ status: 'applied', duplicate: true, payrollRunId: request.payrollRunId, entityVersion: current.rows[0].version });
    }
    const runResult = await tx.query('SELECT id, month, status, version FROM payroll_runs WHERE id=$1 FOR UPDATE', [request.payrollRunId]);
    const run = runResult.rows[0];
    if (!run || run.status !== 'prepared') throw new DomainError('PAYROLL_RUN_NOT_PREPARED', 409, 'جهّز كشف الأجر قبل الاعتماد، أو راجع حالته الحالية.');
    const period = await tx.query("SELECT id FROM accounting_periods WHERE month=$1 AND status='open' FOR UPDATE", [run.month]);
    if (!period.rows[0]) throw new DomainError('ACCOUNTING_PERIOD_CLOSED', 409, 'الفترة المحاسبية اتقفلت قبل اعتماد الكشف.');
    const linesResult = await tx.query('SELECT id, net_piasters, advance_piasters, snapshot FROM payroll_lines WHERE payroll_run_id=$1 ORDER BY employee_id FOR UPDATE', [run.id]);
    if (linesResult.rows.length === 0) throw new DomainError('PAYROLL_RUN_EMPTY', 409, 'كشف الأجر مفيهوش سطور.');
    const payablePiasters = linesResult.rows.reduce((sum, line) => sum + toSafePiasters(line.net_piasters, 'netPiasters'), 0);
    const advancePiasters = linesResult.rows.reduce((sum, line) => sum + toSafePiasters(line.advance_piasters, 'advancePiasters'), 0);
    if (!Number.isSafeInteger(payablePiasters) || !Number.isSafeInteger(advancePiasters)) {
      throw new DomainError('PAYROLL_TOTAL_INVALID', 409, 'إجمالي كشف الأجر محتاج مراجعة.');
    }
    const appliedAdvances = await confirmAdvanceApplications(tx, run.id, run.month, linesResult.rows, actor);
    if (appliedAdvances !== advancePiasters) throw new DomainError('PAYROLL_SNAPSHOT_INVALID', 409, 'إجمالي خصم السلف مش مطابق للّقطة.');
    const expenseAccount = await approvedAccount(tx, 'payroll_expense', 'expense');
    const payableAccount = await approvedAccount(tx, 'payroll_payable', 'liability');
    const advancesAccount = await approvedAccount(tx, 'employee_advances', 'asset');
    await postPayrollAccrual(tx, {
      periodId: period.rows[0].id,
      runId: run.id,
      actor,
      expenseAccount,
      payableAccount,
      advancesAccount,
      payablePiasters,
      advancePiasters
    });
    const nextStatus = payablePiasters === 0 ? 'paid' : 'approved';
    const updated = await tx.query(`
      UPDATE payroll_runs
      SET status=$2, approved_by=$3, approved_at=NOW(), approved_operation_id=$4, version=version+1
      WHERE id=$1 RETURNING version
    `, [run.id, nextStatus, actor.userId, actor.operationId]);
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1, $2, $3, 'payroll.run.approved', 'payroll_run', $4, NOW(), $5::jsonb)
    `, [randomUUID(), actor.userId, actor.operationId, run.id, JSON.stringify({ month: run.month, employeeCount: linesResult.rows.length, status: nextStatus })]);
    return Object.freeze({ status: 'applied', duplicate: false, payrollRunId: run.id, entityVersion: updated.rows[0].version });
  });
}
