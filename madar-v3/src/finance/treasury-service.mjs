import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

function requireAdmin(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'finance.manage'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.operationId ?? '')
      || !UUID_RE.test(actor.entityId ?? '')) {
    throw new DomainError('FINANCE_FORBIDDEN', 403, 'الحركات المالية متاحة للأدمن المعتمد فقط.');
  }
}

function requireAdapter(db) {
  if (!db || typeof db.transaction !== 'function') {
    throw new TypeError('treasury database adapter requires transaction(callback)');
  }
}

function validateAmount(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new DomainError('FINANCE_AMOUNT_INVALID', 400, 'المبلغ لازم يكون موجبًا وبالقروش.');
  }
}

function validateDate(value, field) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw new DomainError('FINANCE_DATE_INVALID', 400, 'تاريخ الحركة لازم يكون بصيغة YYYY-MM-DD.', { fieldNames: [field] });
  }
  const date = new Date(value + 'T00:00:00.000Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value || value.startsWith('0000-')) {
    throw new DomainError('FINANCE_DATE_INVALID', 400, 'تاريخ الحركة مش موجود في التقويم.', { fieldNames: [field] });
  }
  return value;
}

function validateText(value, field, { required = false, max = 160 } = {}) {
  if (value === undefined && !required) return null;
  if (typeof value !== 'string' || value.trim().length < (required ? 3 : 1) || value.length > max) {
    throw new DomainError('FINANCE_INPUT_INVALID', 400, 'وصف الحركة محتاج مراجعة.', { fieldNames: [field] });
  }
  return value.trim();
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

async function openPeriod(tx, date) {
  const month = date.slice(0, 7);
  const result = await tx.query("SELECT id FROM accounting_periods WHERE month=$1 AND status='open' FOR UPDATE", [month]);
  if (!result.rows[0]) throw new DomainError('ACCOUNTING_PERIOD_CLOSED', 409, 'الفترة المحاسبية مقفولة أو مش موجودة.');
  return result.rows[0].id;
}

async function mappedAccount(tx, key, type) {
  const result = await tx.query(`
    SELECT a.id, a.account_type FROM account_mappings m JOIN accounts a ON a.id=m.account_id
    WHERE m.mapping_key=$1 AND m.approved=TRUE AND a.active=TRUE FOR SHARE OF m, a
  `, [key]);
  const account = result.rows[0];
  if (!account || account.account_type !== type) {
    throw new DomainError('FINANCE_ACCOUNT_MAPPING_REQUIRED', 409, 'تعيين حساب محاسبي معتمد مطلوب قبل الحركة.');
  }
  return account.id;
}

async function insertJournal(tx, { periodId, sourceType, sourceId, operationId, actorId, description, lines }) {
  const debit = lines.reduce((sum, line) => sum + BigInt(line.debitPiasters), 0n);
  const credit = lines.reduce((sum, line) => sum + BigInt(line.creditPiasters), 0n);
  if (debit <= 0n || debit !== credit) throw new DomainError('JOURNAL_NOT_BALANCED', 409, 'القيد المالي مش متوازن؛ الحركة اتلغت.');
  const entryId = randomUUID();
  await tx.query(`
    INSERT INTO journal_entries (id, period_id, source_type, source_id, event_id, status, occurred_at, posted_at, posted_by, description)
    VALUES ($1, $2, $3, $4, $5, 'posted', NOW(), NOW(), $6, $7)
  `, [entryId, periodId, sourceType, sourceId, operationId, actorId, description]);
  for (const line of lines) {
    await tx.query(`
      INSERT INTO journal_lines (id, journal_entry_id, account_id, cost_center_id, debit_piasters, credit_piasters, description)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
    `, [randomUUID(), entryId, line.accountId, line.costCenterId ?? null, line.debitPiasters, line.creditPiasters, line.description ?? description]);
  }
}

async function priorEntry(tx, operationId, { kind, direction, amountPiasters, sourceId }) {
  const result = await tx.query(`
    SELECT id, kind, direction, amount_piasters, source_id
    FROM treasury_entries WHERE operation_id=$1
  `, [operationId]);
  if (!result.rows[0]) return null;
  const prior = result.rows[0];
  if (prior.kind !== kind || prior.direction !== direction || Number(prior.amount_piasters) !== amountPiasters || prior.source_id !== sourceId) {
    throw new DomainError('FINANCE_OPERATION_ID_REUSED', 409, 'معرّف الحركة المالية مستخدم بتفاصيل مختلفة.');
  }
  return prior.id;
}

async function audit(tx, actor, action, entityType, afterData) {
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7::jsonb)
  `, [randomUUID(), actor.userId, actor.operationId, action, entityType, actor.entityId, JSON.stringify(afterData)]);
}

export async function recordTreasuryReceipt(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  if (!request) throw new DomainError('FINANCE_INPUT_INVALID', 400, 'بيانات الإيراد مش كاملة.');
  validateAmount(request.amountPiasters);
  const receivedDate = validateDate(request.receivedDate, 'receivedDate');
  const source = validateText(request.source, 'source', { required: true });
  const reference = validateText(request.reference, 'reference', { max: 80 });

  return db.transaction(async (tx) => {
    const prior = await priorEntry(tx, actor.operationId, {
      kind: 'operating_revenue', direction: 'in', amountPiasters: request.amountPiasters, sourceId: actor.entityId
    });
    if (prior) return Object.freeze({ status: 'applied', duplicate: true, receiptId: actor.entityId, entityVersion: 1 });
    await lockTreasury(tx);
    const periodId = await openPeriod(tx, receivedDate);
    const cashAccount = await mappedAccount(tx, 'treasury_cash', 'asset');
    const incomeAccount = await mappedAccount(tx, 'operating_revenue', 'revenue');
    const entryId = randomUUID();
    await tx.query(`
      INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
      VALUES ($1, 'in', 'operating_revenue', $2, 'receipt', $3, $4,
        (($5::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo'), $6, 'posted')
    `, [entryId, request.amountPiasters, actor.entityId, actor.operationId, receivedDate, actor.userId]);
    await tx.query(`
      INSERT INTO receipts (id, treasury_entry_id, document_number, payer, method, amount_piasters, received_at, received_by, operation_id)
      VALUES ($1, $2, $3, $4, 'cash', $5,
        (($6::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo'), $7, $8)
    `, [actor.entityId, entryId, reference, source, request.amountPiasters, receivedDate, actor.userId, actor.operationId]);
    await insertJournal(tx, {
      periodId, sourceType: 'operating_receipt', sourceId: actor.entityId, operationId: actor.operationId,
      actorId: actor.userId, description: 'Operating cash receipt',
      lines: [
        { accountId: cashAccount, debitPiasters: request.amountPiasters, creditPiasters: 0 },
        { accountId: incomeAccount, debitPiasters: 0, creditPiasters: request.amountPiasters }
      ]
    });
    await audit(tx, actor, 'treasury.receipt', 'receipt', { amountPiasters: request.amountPiasters, receivedDate, source, reference });
    return Object.freeze({ status: 'applied', duplicate: false, receiptId: actor.entityId, entityVersion: 1 });
  });
}

export async function recordMainAccountTransfer(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  if (!request || !['in', 'out'].includes(request.direction)) {
    throw new DomainError('FINANCE_TRANSFER_INVALID', 400, 'اتجاه التحويل لازم يكون إيداع للخزنة أو رد للحساب الرئيسي.');
  }
  validateAmount(request.amountPiasters);
  const transferDate = validateDate(request.transferDate, 'transferDate');
  const reference = validateText(request.reference, 'reference', { max: 80 });
  const direction = request.direction;

  return db.transaction(async (tx) => {
    const prior = await priorEntry(tx, actor.operationId, {
      kind: 'main_account_transfer', direction, amountPiasters: request.amountPiasters, sourceId: actor.entityId
    });
    if (prior) return Object.freeze({ status: 'applied', duplicate: true, transferId: actor.entityId, entityVersion: 1 });
    await lockTreasury(tx);
    const periodId = await openPeriod(tx, transferDate);
    const cashAccount = await mappedAccount(tx, 'treasury_cash', 'asset');
    const clearingAccount = await mappedAccount(tx, 'main_account_transfer_clearing', 'liability');
    const available = await treasuryBalance(tx);
    let transferBalance = 0n;
    if (direction === 'out') {
      const transfers = await tx.query(`
        SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END), 0)::bigint AS balance
        FROM treasury_entries WHERE kind='main_account_transfer' AND status='posted'
      `);
      transferBalance = BigInt(transfers.rows[0].balance);
      if (transferBalance < 0n || transferBalance < BigInt(request.amountPiasters)) {
        throw new DomainError('TRANSFER_RETURN_EXCEEDS_FUNDING', 409, 'المبلغ المرتجع أكبر من تمويل الحساب الرئيسي المسجل.');
      }
      if (BigInt(request.amountPiasters) > available) {
        throw new DomainError('TREASURY_INSUFFICIENT', 409, 'رصيد الخزنة ما يغطيش رد المبلغ.');
      }
    }
    await tx.query(`
      INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
      VALUES ($1, $2, 'main_account_transfer', $3, 'main_account', $4, $5,
        (($6::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo'), $7, 'posted')
    `, [randomUUID(), direction, request.amountPiasters, actor.entityId, actor.operationId, transferDate, actor.userId]);
    const lines = direction === 'in'
      ? [
          { accountId: cashAccount, debitPiasters: request.amountPiasters, creditPiasters: 0 },
          { accountId: clearingAccount, debitPiasters: 0, creditPiasters: request.amountPiasters }
        ]
      : [
          { accountId: clearingAccount, debitPiasters: request.amountPiasters, creditPiasters: 0 },
          { accountId: cashAccount, debitPiasters: 0, creditPiasters: request.amountPiasters }
        ];
    await insertJournal(tx, {
      periodId, sourceType: 'main_account_transfer', sourceId: actor.entityId, operationId: actor.operationId,
      actorId: actor.userId, description: direction === 'in' ? 'Transfer into operating treasury' : 'Transfer returned to main account', lines
    });
    await audit(tx, actor, direction === 'in' ? 'treasury.transfer.in' : 'treasury.transfer.out', 'treasury_transfer', {
      direction, amountPiasters: request.amountPiasters, transferDate, reference
    });
    return Object.freeze({ status: 'applied', duplicate: false, transferId: actor.entityId, entityVersion: 1 });
  });
}

export async function recordTreasuryExpense(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  if (!request || !UUID_RE.test(request.categoryId ?? '')
      || (request.costCenterId !== undefined && request.costCenterId !== null && !UUID_RE.test(request.costCenterId))) {
    throw new DomainError('FINANCE_INPUT_INVALID', 400, 'بيانات المصروف أو مركز التكلفة محتاجة مراجعة.');
  }
  validateAmount(request.amountPiasters);
  const spentDate = validateDate(request.spentDate, 'spentDate');
  const description = validateText(request.description, 'description', { required: true, max: 500 });

  return db.transaction(async (tx) => {
    const priorResult = await tx.query('SELECT id, amount_piasters, category_id FROM expenses WHERE operation_id=$1', [actor.operationId]);
    if (priorResult.rows[0]) {
      const prior = priorResult.rows[0];
      if (prior.id !== actor.entityId || Number(prior.amount_piasters) !== request.amountPiasters || prior.category_id !== request.categoryId) {
        throw new DomainError('FINANCE_OPERATION_ID_REUSED', 409, 'معرّف المصروف مستخدم بتفاصيل مختلفة.');
      }
      return Object.freeze({ status: 'applied', duplicate: true, expenseId: prior.id, entityVersion: 1 });
    }
    await lockTreasury(tx);
    const available = await treasuryBalance(tx);
    if (BigInt(request.amountPiasters) > available) throw new DomainError('TREASURY_INSUFFICIENT', 409, 'رصيد الخزنة ما يغطيش المصروف.');
    const periodId = await openPeriod(tx, spentDate);
    const cashAccount = await mappedAccount(tx, 'treasury_cash', 'asset');
    const categoryResult = await tx.query(`
      SELECT c.id, a.id AS account_id, a.account_type
      FROM expense_categories c JOIN accounts a ON a.id=c.account_id
      WHERE c.id=$1 AND c.active=TRUE AND a.active=TRUE FOR SHARE OF c, a
    `, [request.categoryId]);
    const category = categoryResult.rows[0];
    if (!category || category.account_type !== 'expense') throw new DomainError('EXPENSE_CATEGORY_REQUIRED', 409, 'فئة مصروف فعالة بحساب مصروف معتمد مطلوبة.');
    let costCenterId = null;
    if (request.costCenterId) {
      const center = await tx.query('SELECT id FROM cost_centers WHERE id=$1 AND active=TRUE FOR SHARE', [request.costCenterId]);
      if (!center.rows[0]) throw new DomainError('COST_CENTER_INACTIVE', 409, 'مركز التكلفة مش نشط.');
      costCenterId = center.rows[0].id;
    }
    const treasuryEntryId = randomUUID();
    await tx.query(`
      INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
      VALUES ($1, 'out', 'operating_expense', $2, 'expense', $3, $4,
        (($5::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo'), $6, 'posted')
    `, [treasuryEntryId, request.amountPiasters, actor.entityId, actor.operationId, spentDate, actor.userId]);
    await tx.query(`
      INSERT INTO expenses (id, treasury_entry_id, category_id, description, amount_piasters, spent_at, spent_by, operation_id)
      VALUES ($1, $2, $3, $4, $5, (($6::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo'), $7, $8)
    `, [actor.entityId, treasuryEntryId, category.id, description, request.amountPiasters, spentDate, actor.userId, actor.operationId]);
    await insertJournal(tx, {
      periodId, sourceType: 'operating_expense', sourceId: actor.entityId, operationId: actor.operationId,
      actorId: actor.userId, description,
      lines: [
        { accountId: category.account_id, costCenterId, debitPiasters: request.amountPiasters, creditPiasters: 0 },
        { accountId: cashAccount, debitPiasters: 0, creditPiasters: request.amountPiasters }
      ]
    });
    await audit(tx, actor, 'treasury.expense', 'expense', {
      amountPiasters: request.amountPiasters, spentDate, categoryId: category.id, costCenterId
    });
    return Object.freeze({ status: 'applied', duplicate: false, expenseId: actor.entityId, entityVersion: 1 });
  });
}

function distributeRevenuePiasters(amountPiasters, machineIds) {
  if (machineIds.length === 0) return [];
  const denominator = BigInt(machineIds.length);
  const amount = BigInt(amountPiasters);
  const baseAmount = amount / denominator;
  const amountRemainder = amount % denominator;
  const baseWeight = Math.floor(1_000_000 / machineIds.length);
  const weightRemainder = 1_000_000 % machineIds.length;
  return machineIds.map((machineId, index) => ({
    machineId,
    allocatedPiasters: Number(baseAmount + (BigInt(index) < amountRemainder ? 1n : 0n)),
    weight: ((baseWeight + (index < weightRemainder ? 1 : 0)) / 1_000_000).toFixed(6)
  }));
}

export async function recordMaintenanceCibRevenue(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  if (!request || !UUID_RE.test(request.clientId ?? '') || typeof request.month !== 'string' || !MONTH_RE.test(request.month)
      || !['main_account', 'operating_treasury'].includes(request.destination)) {
    throw new DomainError('CIB_REVENUE_INPUT_INVALID', 400, 'بيانات إيراد الصيانة مش كاملة أو وجهته محتاجة مراجعة.');
  }
  validateAmount(request.amountPiasters);
  const receivedDate = validateDate(request.receivedDate, 'receivedDate');
  if (receivedDate.slice(0, 7) !== request.month) {
    throw new DomainError('CIB_REVENUE_DATE_MISMATCH', 400, 'تاريخ إيراد CIB لازم يكون داخل شهر التوزيع.');
  }
  const sourceReference = validateText(request.sourceReference, 'sourceReference', { max: 120 });

  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['madar_v3_cib_revenue:' + request.clientId + ':' + request.month]);
    const prior = await tx.query(`
      SELECT r.id, r.client_id, r.month, r.amount_piasters, r.source_reference,
             rc.treasury_entry_id, rc.method
      FROM maintenance_revenues r
      LEFT JOIN receipts rc ON rc.operation_id=r.operation_id
      WHERE r.operation_id=$1
    `, [actor.operationId]);
    if (prior.rows[0]) {
      const row = prior.rows[0];
      const priorDestination = row.treasury_entry_id ? 'operating_treasury' : 'main_account';
      if (row.id !== actor.entityId || row.client_id !== request.clientId || row.month !== request.month
          || Number(row.amount_piasters) !== request.amountPiasters || row.source_reference !== sourceReference
          || row.method !== 'cib' || priorDestination !== request.destination) {
        throw new DomainError('FINANCE_OPERATION_ID_REUSED', 409, 'معرّف حركة CIB مستخدم بتفاصيل مختلفة.');
      }
      return Object.freeze({ status: 'applied', duplicate: true, revenueId: row.id, entityVersion: 1 });
    }
    const existing = await tx.query('SELECT id FROM maintenance_revenues WHERE client_id=$1 AND month=$2 FOR UPDATE', [request.clientId, request.month]);
    if (existing.rows[0]) throw new DomainError('CIB_REVENUE_MONTH_EXISTS', 409, 'إيراد CIB للشهر والعميل موجود بالفعل.');
    const client = await tx.query("SELECT id FROM clients WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE", [request.clientId]);
    if (!client.rows[0]) throw new DomainError('CIB_REVENUE_CLIENT_INACTIVE', 409, 'العميل مش نشط لتسجيل إيراد صيانة.');
    const periodId = await openPeriod(tx, receivedDate);
    let cashAccount = null;
    let bankAccount = null;
    let treasuryEntryId = null;
    if (request.destination === 'operating_treasury') {
      await lockTreasury(tx);
      cashAccount = await mappedAccount(tx, 'treasury_cash', 'asset');
    } else {
      bankAccount = await mappedAccount(tx, 'primary_bank', 'asset');
    }
    const incomeAccount = await mappedAccount(tx, 'operating_revenue', 'revenue');
    const machineResult = await tx.query(`
      SELECT DISTINCT c.machine_id
      FROM maintenance_cards c
      JOIN maintenance_orders o ON o.id=c.order_id
      JOIN maintenance_cycles cy ON cy.id=o.cycle_id
      JOIN visits v ON v.card_id=c.id
      WHERE cy.client_id=$1
        AND to_char(v.ended_at AT TIME ZONE 'Africa/Cairo', 'YYYY-MM')=$2
        AND v.outcome='completed' AND v.ended_at IS NOT NULL
        AND c.status='completed' AND c.deleted_at IS NULL
        AND o.status='completed' AND o.deleted_at IS NULL
      ORDER BY c.machine_id
    `, [request.clientId, request.month]);
    const allocations = distributeRevenuePiasters(request.amountPiasters, machineResult.rows.map((row) => row.machine_id));
    const revenueId = actor.entityId;
    await tx.query(`
      INSERT INTO maintenance_revenues (id, client_id, month, amount_piasters, source_reference, operation_id, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, NOW())
    `, [revenueId, request.clientId, request.month, request.amountPiasters, sourceReference, actor.operationId]);
    if (request.destination === 'operating_treasury') {
      treasuryEntryId = randomUUID();
      await tx.query(`
        INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
        VALUES ($1, 'in', 'cib_revenue', $2, 'maintenance_revenue', $3, $4,
          (($5::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo'), $6, 'posted')
      `, [treasuryEntryId, request.amountPiasters, revenueId, actor.operationId, receivedDate, actor.userId]);
    }
    await tx.query(`
      INSERT INTO receipts (id, treasury_entry_id, document_number, payer, method, amount_piasters, received_at, received_by, operation_id)
      VALUES ($1, $2, $3, 'CIB', 'cib', $4,
        (($5::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo'), $6, $7)
    `, [randomUUID(), treasuryEntryId, sourceReference, request.amountPiasters, receivedDate, actor.userId, actor.operationId]);
    const debitAccount = cashAccount ?? bankAccount;
    await insertJournal(tx, {
      periodId, sourceType: 'maintenance_cib_revenue', sourceId: revenueId, operationId: actor.operationId,
      actorId: actor.userId, description: 'CIB maintenance revenue',
      lines: [
        { accountId: debitAccount, debitPiasters: request.amountPiasters, creditPiasters: 0 },
        { accountId: incomeAccount, debitPiasters: 0, creditPiasters: request.amountPiasters }
      ]
    });
    for (const allocation of allocations) {
      await tx.query(`
        INSERT INTO revenue_allocations (id, revenue_id, machine_id, weight, allocated_piasters)
        VALUES ($1, $2, $3, $4::numeric, $5)
      `, [randomUUID(), revenueId, allocation.machineId, allocation.weight, allocation.allocatedPiasters]);
    }
    await audit(tx, actor, 'maintenance.cib_revenue', 'maintenance_revenue', {
      clientId: request.clientId, month: request.month, amountPiasters: request.amountPiasters,
      destination: request.destination, machineCount: allocations.length, allocatedCount: allocations.length
    });
    return Object.freeze({ status: 'applied', duplicate: false, revenueId, entityVersion: 1 });
  });
}
