import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { buildAdvanceInstallmentPlan } from './advance-plan.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function withPayrollTransaction(db, callback) {
  if (!db || typeof db.query !== 'function') {
    throw new TypeError('payroll database adapter requires query support');
  }
  return typeof db.transaction === 'function' ? db.transaction(callback) : Promise.resolve(callback(db));
}

function requireFinanceAdmin(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'payroll.manage' || !UUID_RE.test(actor.userId ?? '')
      || !UUID_RE.test(actor.operationId ?? '')) {
    throw new DomainError('PAYROLL_FORBIDDEN', 403, 'الإجراءات المالية متاحة للأدمن المعتمد فقط.');
  }
}

function requirePiasters(value, field, { positive = false } = {}) {
  if (!Number.isSafeInteger(value) || value < (positive ? 1 : 0)) {
    throw new DomainError('PAYROLL_INPUT_INVALID', 400, 'فيه مبلغ محتاج مراجعة.', { fieldNames: [field] });
  }
}

async function getOpenPeriod(tx, month) {
  const result = await tx.query('SELECT id FROM accounting_periods WHERE month=$1 AND status=\'open\' FOR UPDATE', [month]);
  if (!result.rows[0]) throw new DomainError('ACCOUNTING_PERIOD_CLOSED', 409, 'الفترة المحاسبية مقفولة أو مش موجودة.');
  return result.rows[0].id;
}

async function getAccount(tx, mappingKey, expectedType) {
  const result = await tx.query(`
    SELECT a.id, a.account_type
    FROM account_mappings m JOIN accounts a ON a.id=m.account_id
    WHERE m.mapping_key=$1 AND m.approved=TRUE AND a.active=TRUE
    FOR SHARE OF m, a
  `, [mappingKey]);
  const account = result.rows[0];
  if (!account || account.account_type !== expectedType) {
    throw new DomainError('FINANCE_ACCOUNT_MAPPING_REQUIRED', 409, 'تعيين حساب محاسبي معتمد مطلوب قبل الحركة.');
  }
  return account.id;
}

async function lockTreasury(tx) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['madar_v3_operating_treasury']);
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
  if (debit <= 0n || debit !== credit) {
    throw new DomainError('JOURNAL_NOT_BALANCED', 409, 'القيد المحاسبي مش متوازن؛ الحركة اتلغت.');
  }
  const entryId = randomUUID();
  await tx.query(`
    INSERT INTO journal_entries
      (id, period_id, source_type, source_id, event_id, status, occurred_at, posted_at, posted_by, description)
    VALUES ($1, $2, $3, $4, $5, 'posted', NOW(), NOW(), $6, $7)
  `, [entryId, periodId, sourceType, sourceId, eventId, actorId, description]);
  for (const line of lines) {
    await tx.query(`
      INSERT INTO journal_lines
        (id, journal_entry_id, account_id, debit_piasters, credit_piasters, description)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [randomUUID(), entryId, line.accountId, line.debitPiasters, line.creditPiasters, line.description ?? description]);
  }
  return entryId;
}

async function operatingMonth(tx) {
  const result = await tx.query("SELECT to_char(NOW() AT TIME ZONE 'Africa/Cairo', 'YYYY-MM') AS month");
  return result.rows[0].month;
}

export async function issueEmployeeAdvance(db, actor, request) {
  requireFinanceAdmin(actor);
  if (!UUID_RE.test(actor.entityId ?? '') || !request || !UUID_RE.test(request.employeeId ?? '')
      || typeof request.firstDueMonth !== 'string'
      || typeof request.mode !== 'string'
      || (request.reason !== undefined && (typeof request.reason !== 'string' || request.reason.trim().length < 3 || request.reason.length > 500))) {
    throw new DomainError('ADVANCE_INPUT_INVALID', 400, 'بيانات السلفة أو جدولها محتاجة مراجعة.');
  }
  requirePiasters(request.amountPiasters, 'amountPiasters', { positive: true });
  const plan = buildAdvanceInstallmentPlan({
    amountPiasters: request.amountPiasters,
    firstDueMonth: request.firstDueMonth,
    mode: request.mode,
    installmentCount: request.installmentCount,
    installmentPiasters: request.installmentPiasters
  });
  return withPayrollTransaction(db, async (tx) => {
    const prior = await tx.query('SELECT id, employee_id, issued_piasters FROM advances WHERE operation_id=$1', [actor.operationId]);
    if (prior.rows[0]) {
      if (prior.rows[0].employee_id !== request.employeeId || Number(prior.rows[0].issued_piasters) !== request.amountPiasters) {
        throw new DomainError('ADVANCE_OPERATION_ID_REUSED', 409, 'معرّف السلفة مستخدم ببيانات مختلفة.');
      }
      return Object.freeze({ status: 'applied', duplicate: true, advanceId: prior.rows[0].id, entityVersion: 1 });
    }

    const employee = await tx.query("SELECT id FROM employees WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR UPDATE", [request.employeeId]);
    if (!employee.rows[0]) throw new DomainError('EMPLOYEE_INACTIVE', 409, 'الموظف مش نشط لصرف سلفة.');

    await lockTreasury(tx);
    const available = await treasuryBalance(tx);
    if (BigInt(request.amountPiasters) > available) throw new DomainError('TREASURY_INSUFFICIENT', 409, 'رصيد الخزنة ما يغطيش السلفة.');

    const month = await operatingMonth(tx);
    const periodId = await getOpenPeriod(tx, month);
    const advancesAccount = await getAccount(tx, 'employee_advances', 'asset');
    const cashAccount = await getAccount(tx, 'treasury_cash', 'asset');
    const advanceId = actor.entityId;

    await tx.query(`
      INSERT INTO advances (id, employee_id, issued_piasters, issued_at, reason, operation_id, created_by)
      VALUES ($1, $2, $3, NOW(), $4, $5, $6)
    `, [advanceId, request.employeeId, request.amountPiasters, request.reason?.trim() || null, actor.operationId, actor.userId]);
    await tx.query(`
      INSERT INTO advance_events (id, advance_id, event_type, amount_piasters, occurred_at, operation_id, created_by, notes)
      VALUES ($1, $2, 'issued', $3, NOW(), $4, $5, $6)
    `, [randomUUID(), advanceId, request.amountPiasters, actor.operationId, actor.userId, request.reason?.trim() || null]);
    for (const installment of plan.installments) {
      await tx.query(`
        INSERT INTO advance_installments (id, advance_id, due_month, amount_piasters, status, created_at)
        VALUES ($1, $2, $3, $4, 'planned', NOW())
      `, [randomUUID(), advanceId, installment.dueMonth, installment.amountPiasters]);
    }
    await tx.query(`
      INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
      VALUES ($1, 'out', 'employee_advance', $2, 'advance', $3, $4, NOW(), $5, 'posted')
    `, [randomUUID(), request.amountPiasters, advanceId, actor.operationId, actor.userId]);
    await postBalancedJournal(tx, {
      periodId,
      sourceType: 'employee_advance',
      sourceId: advanceId,
      eventId: actor.operationId,
      actorId: actor.userId,
      description: 'Employee advance issued',
      lines: [
        { accountId: advancesAccount, debitPiasters: request.amountPiasters, creditPiasters: 0 },
        { accountId: cashAccount, debitPiasters: 0, creditPiasters: request.amountPiasters }
      ]
    });
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1, $2, $3, 'advance.issued', 'advance', $4, NOW(), $5::jsonb)
    `, [randomUUID(), actor.userId, actor.operationId, advanceId, JSON.stringify({ amountPiasters: request.amountPiasters, installmentCount: plan.installments.length })]);
    return Object.freeze({ status: 'applied', duplicate: false, advanceId, entityVersion: 1 });
  });
}

export async function payPayrollLine(db, actor, request) {
  requireFinanceAdmin(actor);
  if (!request || !UUID_RE.test(request.payrollLineId ?? '')) {
    throw new DomainError('PAYROLL_PAYMENT_INVALID', 400, 'سطر الأجر المطلوب مش صالح.');
  }
  requirePiasters(request.amountPiasters, 'amountPiasters', { positive: true });

  return withPayrollTransaction(db, async (tx) => {
    const prior = await tx.query('SELECT id, payroll_line_id, paid_piasters FROM payroll_payments WHERE operation_id=$1', [actor.operationId]);
    if (prior.rows[0]) {
      if (prior.rows[0].payroll_line_id !== request.payrollLineId || Number(prior.rows[0].paid_piasters) !== request.amountPiasters) {
        throw new DomainError('PAYROLL_PAYMENT_ID_REUSED', 409, 'معرّف الدفعة مستخدم بقيمة أو سطر مختلف.');
      }
      return Object.freeze({ status: 'applied', duplicate: true, paymentId: prior.rows[0].id, entityVersion: 1 });
    }

    const lineResult = await tx.query(`
      SELECT l.id, l.payroll_run_id, l.employee_id, l.net_piasters, r.month, r.status AS run_status
      FROM payroll_lines l JOIN payroll_runs r ON r.id=l.payroll_run_id
      WHERE l.id=$1 FOR UPDATE OF l, r
    `, [request.payrollLineId]);
    const line = lineResult.rows[0];
    if (!line || !['approved', 'partially_paid'].includes(line.run_status)) {
      throw new DomainError('PAYROLL_RUN_NOT_APPROVED', 409, 'اعتمد كشف الأجر قبل تسجيل الدفعة.');
    }
    const paidResult = await tx.query('SELECT COALESCE(SUM(paid_piasters), 0)::bigint AS paid FROM payroll_payments WHERE payroll_line_id=$1', [line.id]);
    const paid = BigInt(paidResult.rows[0].paid);
    const net = BigInt(line.net_piasters);
    if (paid > net || BigInt(request.amountPiasters) > net - paid) {
      throw new DomainError('PAYROLL_PAYMENT_EXCEEDS_BALANCE', 409, 'الدفعة أكبر من المتبقي في سطر الأجر.');
    }

    await lockTreasury(tx);
    const available = await treasuryBalance(tx);
    if (BigInt(request.amountPiasters) > available) throw new DomainError('TREASURY_INSUFFICIENT', 409, 'رصيد الخزنة ما يغطيش الدفعة.');
    const periodId = await getOpenPeriod(tx, line.month);
    const payableAccount = await getAccount(tx, 'payroll_payable', 'liability');
    const cashAccount = await getAccount(tx, 'treasury_cash', 'asset');
    const paymentId = randomUUID();
    await tx.query(`
      INSERT INTO payroll_payments (id, payroll_line_id, paid_piasters, paid_at, operation_id, paid_by)
      VALUES ($1, $2, $3, NOW(), $4, $5)
    `, [paymentId, line.id, request.amountPiasters, actor.operationId, actor.userId]);
    await tx.query(`
      INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
      VALUES ($1, 'out', 'payroll_payment', $2, 'payroll_line', $3, $4, NOW(), $5, 'posted')
    `, [randomUUID(), request.amountPiasters, line.id, actor.operationId, actor.userId]);
    await postBalancedJournal(tx, {
      periodId,
      sourceType: 'payroll_payment',
      sourceId: line.id,
      eventId: actor.operationId,
      actorId: actor.userId,
      description: 'Payroll payment',
      lines: [
        { accountId: payableAccount, debitPiasters: request.amountPiasters, creditPiasters: 0 },
        { accountId: cashAccount, debitPiasters: 0, creditPiasters: request.amountPiasters }
      ]
    });

    const completion = await tx.query(`
      SELECT NOT EXISTS (
        SELECT 1 FROM payroll_lines l
        WHERE l.payroll_run_id=$1
          AND l.net_piasters >
            COALESCE((SELECT SUM(p.paid_piasters) FROM payroll_payments p WHERE p.payroll_line_id=l.id), 0)
            + COALESCE((SELECT s.settled_piasters FROM payroll_settlements s WHERE s.payroll_line_id=l.id), 0)
      ) AS complete
    `, [line.payroll_run_id]);
    const nextStatus = completion.rows[0].complete ? 'paid' : 'partially_paid';
    const updatedRun = await tx.query('UPDATE payroll_runs SET status=$2, version=version+1 WHERE id=$1 RETURNING version', [line.payroll_run_id, nextStatus]);
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1, $2, $3, 'payroll.payment', 'payroll_line', $4, NOW(), $5::jsonb)
    `, [randomUUID(), actor.userId, actor.operationId, line.id, JSON.stringify({ amountPiasters: request.amountPiasters, status: nextStatus })]);
    return Object.freeze({
      status: 'applied',
      duplicate: false,
      paymentId,
      remainingPiasters: Number(net - paid - BigInt(request.amountPiasters)),
      entityVersion: updatedRun.rows[0].version
    });
  });
}
