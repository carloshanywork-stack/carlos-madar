import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const QTY_SCALE = 10_000n;
const MONEY_MAX = 9_223_372_036_854_775_807n;

function requireAdmin(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'finance.manage'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.operationId ?? '') || !UUID_RE.test(actor.entityId ?? '')) {
    throw new DomainError('CUSTODY_SETTLEMENT_FORBIDDEN', 403, 'تسوية العهد متاحة للأدمن المالي فقط.');
  }
}

function requireAdapter(db) {
  if (!db || typeof db.transaction !== 'function') throw new TypeError('custody settlement database adapter requires transaction(callback)');
}

function uuid(value, field) {
  if (!UUID_RE.test(value ?? '')) throw new DomainError('CUSTODY_SETTLEMENT_INPUT_INVALID', 400, 'بيانات التسوية محتاجة مراجعة.', { fieldNames: [field] });
  return value;
}

function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value)) {
    throw new DomainError('CUSTODY_SETTLEMENT_DATE_INVALID', 400, 'تاريخ التسوية لازم يكون YYYY-MM-DD.');
  }
  const parsed = new Date(value + 'T00:00:00.000Z');
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value || value.startsWith('0000-')) {
    throw new DomainError('CUSTODY_SETTLEMENT_DATE_INVALID', 400, 'تاريخ التسوية مش موجود في التقويم.');
  }
  return value;
}

function amount(value, field = 'cashAmountPiasters') {
  let parsed;
  if (Number.isSafeInteger(value) && value >= 0) parsed = BigInt(value);
  else if (typeof value === 'string' && /^(0|[1-9]\d{0,18})$/.test(value)) parsed = BigInt(value);
  else throw new DomainError('CUSTODY_SETTLEMENT_AMOUNT_INVALID', 400, 'المبلغ لازم يكون عدد قروش صحيح.', { fieldNames: [field] });
  if (parsed > MONEY_MAX) throw new DomainError('CUSTODY_SETTLEMENT_AMOUNT_INVALID', 400, 'المبلغ أكبر من الحد المسموح.', { fieldNames: [field] });
  return parsed;
}

function quantity(value, field) {
  if (typeof value !== 'string') throw new DomainError('CUSTODY_SETTLEMENT_QUANTITY_INVALID', 400, 'الكمية لازم تكون رقمًا دقيقًا لحد 4 خانات.', { fieldNames: [field] });
  const match = /^(0|[1-9]\d{0,13})(?:\.(\d{1,4}))?$/.exec(value);
  if (!match) throw new DomainError('CUSTODY_SETTLEMENT_QUANTITY_INVALID', 400, 'الكمية لازم تكون رقمًا دقيقًا لحد 4 خانات.', { fieldNames: [field] });
  const scaled = BigInt(match[1]) * QTY_SCALE + BigInt((match[2] ?? '').padEnd(4, '0') || '0');
  if (scaled <= 0n || scaled > MONEY_MAX) throw new DomainError('CUSTODY_SETTLEMENT_QUANTITY_INVALID', 400, 'الكمية لازم تكون أكبر من صفر وضمن الحد المسموح.', { fieldNames: [field] });
  return scaled;
}

function parseQuantity(value) {
  const text = String(value);
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const match = /^(0|[1-9]\d{0,13})(?:\.(\d{1,4}))?$/.exec(unsigned);
  if (!match) throw new TypeError('database returned an invalid fixed precision quantity');
  const scaled = BigInt(match[1]) * QTY_SCALE + BigInt((match[2] ?? '').padEnd(4, '0') || '0');
  return negative ? -scaled : scaled;
}

function formatQuantity(value) {
  return `${value / QTY_SCALE}.${(value % QTY_SCALE).toString().padStart(4, '0')}`;
}

function roundValue(valuePiasters, quantityScaled, totalQuantityScaled) {
  if (valuePiasters < 0n || quantityScaled <= 0n || totalQuantityScaled <= 0n) {
    throw new DomainError('CUSTODY_SETTLEMENT_VALUATION_INVALID', 409, 'قيمة مخزون العهدة محتاجة مراجعة.');
  }
  return (valuePiasters * quantityScaled + totalQuantityScaled / 2n) / totalQuantityScaled;
}

async function audit(tx, actor, action, entityId, afterData) {
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1,$2,$3,$4,'custody_settlement',$5,NOW(),$6::jsonb)
  `, [randomUUID(), actor.userId, actor.operationId, action, entityId, JSON.stringify(afterData)]);
}

async function lockAccount(tx, accountId) {
  const result = await tx.query(`
    SELECT ca.id, ca.employee_id, ca.kind, ca.status, ca.warehouse_id, e.status AS employee_status
    FROM custody_accounts ca JOIN employees e ON e.id=ca.employee_id WHERE ca.id=$1 FOR UPDATE OF ca
  `, [accountId]);
  const account = result.rows[0];
  if (!account || account.status !== 'active' || account.employee_status !== 'active') {
    throw new DomainError('CUSTODY_ACCOUNT_INACTIVE', 409, 'حساب العهدة مقفول أو الموظف مش نشط.');
  }
  return account;
}

async function cashBalance(tx, accountId) {
  const result = await tx.query(`
    SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END),0)::text AS balance
    FROM custody_movements WHERE custody_account_id=$1 AND material_id IS NULL AND amount_piasters IS NOT NULL
  `, [accountId]);
  const balance = BigInt(result.rows[0].balance);
  if (balance < 0n) throw new DomainError('CUSTODY_BALANCE_INVALID', 409, 'رصيد العهدة النقدية محتاج مراجعة.');
  return balance;
}

async function position(tx, accountId, warehouseId, materialId) {
  const custody = await tx.query(`
    SELECT COALESCE(SUM(CASE WHEN direction='in' THEN quantity ELSE -quantity END),0)::text AS quantity,
           COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END),0)::text AS value,
           COUNT(*) FILTER (WHERE quantity IS NOT NULL AND amount_piasters IS NULL)::int AS unvalued
    FROM custody_movements WHERE custody_account_id=$1 AND material_id=$2
  `, [accountId, materialId]);
  const stock = await tx.query(`
    SELECT COALESCE(SUM(quantity_delta),0)::text AS quantity,
           COALESCE(SUM(CASE WHEN quantity_delta>0 THEN amount_piasters ELSE -amount_piasters END),0)::text AS value,
           COUNT(*) FILTER (WHERE amount_piasters IS NULL)::int AS unvalued
    FROM stock_movements WHERE warehouse_id=$1 AND material_id=$2
  `, [warehouseId, materialId]);
  const quantityBalance = parseQuantity(custody.rows[0].quantity);
  const valueBalance = BigInt(custody.rows[0].value);
  if (custody.rows[0].unvalued || stock.rows[0].unvalued || quantityBalance !== parseQuantity(stock.rows[0].quantity)
      || valueBalance !== BigInt(stock.rows[0].value) || quantityBalance < 0n || valueBalance < 0n) {
    throw new DomainError('CUSTODY_STOCK_RECONCILIATION_REQUIRED', 409, 'دفتر العهدة ومخزن الموظف مش متطابقين؛ راجع الحركات الأول.');
  }
  return { quantity: quantityBalance, valuePiasters: valueBalance };
}

async function warehouse(tx, warehouseId, expectedKind) {
  const result = await tx.query('SELECT id FROM warehouses WHERE id=$1 AND kind=$2 AND active=TRUE FOR SHARE', [warehouseId, expectedKind]);
  if (!result.rows[0]) throw new DomainError('INVENTORY_WAREHOUSE_INVALID', 409, 'اختار مخزنًا نشطًا من النوع المناسب.');
}

async function lockStock(tx, warehouseId, materialId) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_stock:${warehouseId}:${materialId}`]);
}

async function insertMovement(tx, actor, { accountId, materialId = null, direction, quantityValue = null, amountValue = null, occurredAt, settlementId }) {
  await tx.query(`
    INSERT INTO custody_movements (id, custody_account_id, material_id, direction, quantity, amount_piasters,
      source_type, source_id, operation_id, occurred_at, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,'custody_settlement',$7,$8,$9,$10)
  `, [randomUUID(), accountId, materialId, direction, quantityValue === null ? null : formatQuantity(quantityValue),
    amountValue === null ? null : amountValue.toString(), settlementId, randomUUID(), occurredAt, actor.userId]);
}

async function insertStock(tx, actor, { materialId, warehouseId, quantityDelta, amountValue, occurredAt, settlementId }) {
  await tx.query(`
    INSERT INTO stock_movements (id, material_id, warehouse_id, movement_kind, quantity_delta, amount_piasters,
      source_type, source_id, operation_id, occurred_at, created_by)
    VALUES ($1,$2,$3,'return',$4,$5,'custody_settlement',$6,$7,$8,$9)
  `, [randomUUID(), materialId, warehouseId, formatQuantity(quantityDelta), amountValue.toString(), settlementId, randomUUID(), occurredAt, actor.userId]);
}

async function mappedAccount(tx, mappingKey, accountType) {
  const result = await tx.query(`
    SELECT a.id FROM account_mappings m JOIN accounts a ON a.id=m.account_id
    WHERE m.mapping_key=$1 AND m.approved=TRUE AND a.active=TRUE AND a.account_type=$2 FOR SHARE OF m,a
  `, [mappingKey, accountType]);
  if (!result.rows[0]) throw new DomainError('FINANCE_ACCOUNT_MAPPING_REQUIRED', 409, 'تعيين حساب محاسبي معتمد مطلوب.');
  return result.rows[0].id;
}

async function treasuryBalance(tx) {
  const result = await tx.query(`SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END),0)::text AS balance
    FROM treasury_entries WHERE status='posted'`);
  return BigInt(result.rows[0].balance);
}

async function openPeriod(tx, dateValue) {
  const result = await tx.query("SELECT id FROM accounting_periods WHERE month=$1 AND status='open' FOR UPDATE", [dateValue.slice(0, 7)]);
  if (!result.rows[0]) throw new DomainError('ACCOUNTING_PERIOD_CLOSED', 409, 'الفترة المحاسبية مقفولة أو مش موجودة.');
  return result.rows[0].id;
}

async function journal(tx, { periodId, settlementId, operationId, actorId, cashAccountId, advanceAccountId, amountValue }) {
  const journalId = randomUUID();
  await tx.query(`
    INSERT INTO journal_entries (id, period_id, source_type, source_id, event_id, status, occurred_at, posted_at, posted_by, description)
    VALUES ($1,$2,'custody_settlement',$3,$4,'posted',NOW(),NOW(),$5,'Custody settlement cash return')
  `, [journalId, periodId, settlementId, operationId, actorId]);
  for (const line of [
    { account: cashAccountId, debit: amountValue, credit: 0n },
    { account: advanceAccountId, debit: 0n, credit: amountValue }
  ]) {
    await tx.query(`INSERT INTO journal_lines (id, journal_entry_id, account_id, debit_piasters, credit_piasters)
      VALUES ($1,$2,$3,$4,$5)`, [randomUUID(), journalId, line.account, line.debit.toString(), line.credit.toString()]);
  }
}

function normalizeRequest(request) {
  if (!request || Object.keys(request).some((key) => !['custodyAccountId', 'settlementDate', 'cashAmountPiasters', 'lines', 'notes'].includes(key))) {
    throw new DomainError('CUSTODY_SETTLEMENT_INPUT_INVALID', 400, 'بيانات التسوية ناقصة أو فيها حقول غير معروفة.');
  }
  const accountId = uuid(request?.custodyAccountId, 'custodyAccountId');
  const settlementDate = date(request?.settlementDate);
  const cashAmount = amount(request?.cashAmountPiasters ?? '0');
  const notes = request?.notes == null || request.notes === '' ? null : request.notes;
    if (notes !== null && (typeof notes !== 'string' || notes.trim().length < 2 || notes.length > 500)) {
    throw new DomainError('CUSTODY_SETTLEMENT_NOTES_INVALID', 400, 'ملاحظات التسوية لازم تكون واضحة وتقل عن 500 حرف.');
  }
  const rawLines = request.lines ?? [];
  if (!Array.isArray(rawLines) || rawLines.length > 50) throw new DomainError('CUSTODY_SETTLEMENT_LINES_INVALID', 400, 'بنود المواد لازم تكون قائمة لحد 50 خامة.');
  const lines = rawLines.map((line, index) => ({
    materialId: uuid(line?.materialId, `lines.${index}.materialId`),
    warehouseId: uuid(line?.warehouseId, `lines.${index}.warehouseId`),
    quantity: quantity(line?.quantity, `lines.${index}.quantity`)
  }));
  if (new Set(lines.map((line) => line.materialId)).size !== lines.length) {
    throw new DomainError('CUSTODY_SETTLEMENT_DUPLICATE_MATERIAL', 400, 'استخدم بندًا واحدًا لكل خامة في التسوية.');
  }
  if (cashAmount === 0n && lines.length === 0) throw new DomainError('CUSTODY_SETTLEMENT_EMPTY', 400, 'حدد مبلغًا مرتجعًا أو كمية مواد للرد.');
  return { accountId, settlementDate, cashAmount, notes: notes?.trim() ?? null, lines };
}

async function priorDraft(tx, actor, data) {
  const prior = (await tx.query(`
    SELECT id, custody_account_id, settled_at::date::text AS settled_date, cash_piasters::text AS cash_piasters, notes, status
    FROM custody_settlements WHERE operation_id=$1
  `, [actor.operationId])).rows[0];
  if (!prior) return null;
  const lines = (await tx.query(`SELECT material_id, warehouse_id, quantity::text AS quantity, amount_piasters::text AS amount_piasters
    FROM custody_settlement_lines WHERE settlement_id=$1 ORDER BY display_position`, [prior.id])).rows;
  const sameLines = lines.length === data.lines.length && lines.every((line, index) => {
    const expected = data.lines[index];
    return line.material_id === expected.materialId && line.warehouse_id === expected.warehouseId
      && parseQuantity(line.quantity) === expected.quantity;
  });
  if (prior.id !== actor.entityId || prior.custody_account_id !== data.accountId || prior.settled_date !== data.settlementDate
      || BigInt(prior.cash_piasters) !== data.cashAmount || prior.notes !== data.notes || !sameLines) {
    throw new DomainError('CUSTODY_SETTLEMENT_OPERATION_ID_REUSED', 409, 'معرّف مسودة التسوية مستخدم بتفاصيل مختلفة.');
  }
  return { ...prior, lines };
}

export async function createCustodySettlementDraft(db, actor, request) {
  requireAdmin(actor); requireAdapter(db);
  const data = normalizeRequest(request);
  return db.transaction(async (tx) => {
    const prior = await priorDraft(tx, actor, data);
    if (prior) return Object.freeze({ status: 'applied', duplicate: true, settlementId: prior.id,
      cashAmountPiasters: prior.cash_piasters, lineCount: prior.lines.length, entityVersion: 1 });
    const account = await lockAccount(tx, data.accountId);
    if ((data.cashAmount > 0n && account.kind !== 'cash') || (data.lines.length > 0 && !['material', 'tool'].includes(account.kind))) {
      throw new DomainError('CUSTODY_SETTLEMENT_ACCOUNT_KIND', 409, 'نوع العهدة لا يناسب بنود التسوية.');
    }
    if (data.cashAmount > 0n && await cashBalance(tx, account.id) < data.cashAmount) {
      throw new DomainError('CUSTODY_CASH_INSUFFICIENT', 409, 'المبلغ المرتجع أكبر من باقي العهدة النقدية.');
    }
    const periodLines = [];
    for (const [index, line] of data.lines.entries()) {
      await lockStock(tx, `custody:${account.id}`, line.materialId);
      const material = await tx.query("SELECT id FROM materials WHERE id=$1 AND status='active' FOR SHARE", [line.materialId]);
      if (!material.rows[0]) throw new DomainError('INVENTORY_MATERIAL_INACTIVE', 409, 'الخامة غير نشطة.');
      await warehouse(tx, line.warehouseId, 'maintenance_stock');
      const positionNow = await position(tx, account.id, account.warehouse_id, line.materialId);
      if (positionNow.quantity < line.quantity) throw new DomainError('CUSTODY_MATERIAL_INSUFFICIENT', 409, 'الكمية المرتجعة أكبر من رصيد الخامة في العهدة.');
      const lineAmount = roundValue(positionNow.valuePiasters, line.quantity, positionNow.quantity);
      periodLines.push({ ...line, amountPiasters: lineAmount });
    }
    const occurredAt = (await tx.query("SELECT (($1::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo') AS occurred_at", [data.settlementDate])).rows[0].occurred_at;
    await tx.query(`INSERT INTO custody_settlements (id, custody_account_id, settled_at, status, cash_piasters, notes, operation_id)
      VALUES ($1,$2,$3,'draft',$4,$5,$6)`, [actor.entityId, account.id, occurredAt, data.cashAmount.toString(), data.notes, actor.operationId]);
    for (const [index, line] of periodLines.entries()) {
      await tx.query(`INSERT INTO custody_settlement_lines (id, settlement_id, material_id, warehouse_id, quantity, amount_piasters, display_position)
        VALUES ($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), actor.entityId, line.materialId, line.warehouseId,
        formatQuantity(line.quantity), line.amountPiasters.toString(), index]);
    }
    await audit(tx, actor, 'custody.settlement.draft', actor.entityId, {
      custody_account_id: account.id, settlement_date: data.settlementDate, cash_piasters: data.cashAmount.toString(),
      lines: periodLines.map((line) => ({ material_id: line.materialId, warehouse_id: line.warehouseId,
        quantity: formatQuantity(line.quantity), amount_piasters: line.amountPiasters.toString() })), notes: data.notes
    });
    return Object.freeze({ status: 'applied', duplicate: false, settlementId: actor.entityId,
      cashAmountPiasters: data.cashAmount.toString(), lines: Object.freeze(periodLines.map((line) => Object.freeze({
        materialId: line.materialId, quantity: formatQuantity(line.quantity), amountPiasters: line.amountPiasters.toString()
      }))), entityVersion: 1 });
  });
}

export async function postCustodySettlement(db, actor, request) {
  requireAdmin(actor); requireAdapter(db);
  if (!request || Object.keys(request).some((key) => key !== 'settlementId')) {
    throw new DomainError('CUSTODY_SETTLEMENT_INPUT_INVALID', 400, 'بيانات ترحيل التسوية ناقصة أو فيها حقول غير معروفة.');
  }
  const settlementId = uuid(request?.settlementId, 'settlementId');
  return db.transaction(async (tx) => {
    const previous = (await tx.query(`SELECT id, status FROM custody_settlements WHERE posted_operation_id=$1`, [actor.operationId])).rows[0];
    if (previous) {
      if (previous.id !== settlementId || previous.status !== 'posted') throw new DomainError('CUSTODY_SETTLEMENT_POST_ID_REUSED', 409, 'معرّف ترحيل التسوية مستخدم لحركة مختلفة.');
      return Object.freeze({ status: 'applied', duplicate: true, settlementId, entityVersion: 1 });
    }
    const settlement = (await tx.query(`SELECT id, custody_account_id, settled_at, settled_at::date::text AS settlement_date,
      status, cash_piasters::text AS cash_piasters FROM custody_settlements WHERE id=$1 FOR UPDATE`, [settlementId])).rows[0];
    if (!settlement || settlement.status !== 'draft') throw new DomainError('CUSTODY_SETTLEMENT_NOT_DRAFT', 409, 'مسودة التسوية غير موجودة أو تم ترحيلها بالفعل.');
    const account = await lockAccount(tx, settlement.custody_account_id);
    const cashAmount = BigInt(settlement.cash_piasters);
    const lines = (await tx.query(`SELECT material_id, warehouse_id, quantity::text AS quantity, amount_piasters::text AS amount_piasters
      FROM custody_settlement_lines WHERE settlement_id=$1 ORDER BY display_position FOR UPDATE`, [settlementId])).rows.map((line) => ({
      materialId: line.material_id, warehouseId: line.warehouse_id, quantity: parseQuantity(line.quantity), amountPiasters: BigInt(line.amount_piasters)
    }));
    if ((cashAmount > 0n && account.kind !== 'cash') || (lines.length > 0 && !['material', 'tool'].includes(account.kind))) {
      throw new DomainError('CUSTODY_SETTLEMENT_ACCOUNT_KIND', 409, 'نوع العهدة اتغير ولا يناسب مسودة التسوية.');
    }
    if (cashAmount > 0n) {
      await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['madar_v3_operating_treasury']);
      if (await cashBalance(tx, account.id) < cashAmount) throw new DomainError('CUSTODY_CASH_INSUFFICIENT', 409, 'رصيد العهدة اتغير ومبقاش يكفي المسودة.');
      const treasury = await treasuryBalance(tx);
      if (treasury < 0n || treasury + cashAmount > MONEY_MAX) throw new DomainError('TREASURY_BALANCE_INVALID', 409, 'الرصيد بعد التسوية خارج الحد المحاسبي.');
    }
    for (const line of lines) {
      await lockStock(tx, `custody:${account.id}`, line.materialId);
      await lockStock(tx, line.warehouseId, line.materialId);
      await warehouse(tx, line.warehouseId, 'maintenance_stock');
      const current = await position(tx, account.id, account.warehouse_id, line.materialId);
      if (current.quantity < line.quantity || current.valuePiasters < line.amountPiasters) {
        throw new DomainError('CUSTODY_SETTLEMENT_STALE', 409, 'رصيد العهدة اتغير بعد إعداد المسودة؛ اعمل تسوية جديدة.');
      }
    }
    const dateString = settlement.settlement_date;
    const occurredAt = settlement.settled_at;
    if (cashAmount > 0n) {
      const periodId = await openPeriod(tx, dateString);
      const cashAccountId = await mappedAccount(tx, 'treasury_cash', 'asset');
      const advanceAccountId = await mappedAccount(tx, 'employee_custody_advances', 'asset');
      await tx.query(`INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
        VALUES ($1,'in','cash_custody_return',$2,'custody_settlement',$3,$4,$5,$6,'posted')`,
      [randomUUID(), cashAmount.toString(), settlementId, randomUUID(), occurredAt, actor.userId]);
      await insertMovement(tx, actor, { accountId: account.id, direction: 'out', amountValue: cashAmount, occurredAt, settlementId });
      await journal(tx, { periodId, settlementId, operationId: actor.operationId, actorId: actor.userId,
        cashAccountId, advanceAccountId, amountValue: cashAmount });
    }
    for (const line of lines) {
      await insertStock(tx, actor, { materialId: line.materialId, warehouseId: account.warehouse_id,
        quantityDelta: -line.quantity, amountValue: line.amountPiasters, occurredAt, settlementId });
      await insertStock(tx, actor, { materialId: line.materialId, warehouseId: line.warehouseId,
        quantityDelta: line.quantity, amountValue: line.amountPiasters, occurredAt, settlementId });
      await insertMovement(tx, actor, { accountId: account.id, materialId: line.materialId, direction: 'out',
        quantityValue: line.quantity, amountValue: line.amountPiasters, occurredAt, settlementId });
    }
    await tx.query(`UPDATE custody_settlements SET status='posted', approved_by=$2, posted_operation_id=$3 WHERE id=$1 AND status='draft'`,
      [settlementId, actor.userId, actor.operationId]);
    await audit(tx, actor, 'custody.settlement.post', settlementId, {
      custody_account_id: account.id, cash_piasters: cashAmount.toString(), line_count: lines.length,
      material_value_piasters: lines.reduce((sum, line) => sum + line.amountPiasters, 0n).toString(), account_closed: false
    });
    return Object.freeze({ status: 'applied', duplicate: false, settlementId, cashAmountPiasters: cashAmount.toString(),
      lineCount: lines.length, accountClosed: false, entityVersion: 1 });
  });
}
