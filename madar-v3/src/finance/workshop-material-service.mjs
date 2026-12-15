import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const QTY_SCALE = 10_000n;
const MONEY_MAX = 9_223_372_036_854_775_807n;

function requireAdmin(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'finance.manage'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.operationId ?? '') || !UUID_RE.test(actor.entityId ?? '')) {
    throw new DomainError('WORKSHOP_MATERIAL_FORBIDDEN', 403, 'مشتريات خامات الورشة وتوزيع تكلفتها للأدمن المالي فقط.');
  }
}

function requireAdapter(db) {
  if (!db || typeof db.transaction !== 'function') throw new TypeError('workshop material database adapter requires transaction(callback)');
}

function uuid(value, field) {
  if (!UUID_RE.test(value ?? '')) throw new DomainError('WORKSHOP_MATERIAL_INPUT_INVALID', 400, 'بيانات خامة الورشة محتاجة مراجعة.', { fieldNames: [field] });
  return value;
}

function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(value)) {
    throw new DomainError('WORKSHOP_MATERIAL_DATE_INVALID', 400, 'تاريخ الحركة لازم يكون YYYY-MM-DD.');
  }
  const parsed = new Date(value + 'T00:00:00.000Z');
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value || value.startsWith('0000-')) {
    throw new DomainError('WORKSHOP_MATERIAL_DATE_INVALID', 400, 'تاريخ الحركة مش موجود في التقويم.');
  }
  return value;
}

function amount(value, { allowZero = false, field = 'totalPiasters' } = {}) {
  let parsed;
  if (Number.isSafeInteger(value) && (allowZero ? value >= 0 : value > 0)) parsed = BigInt(value);
  else if (typeof value === 'string' && /^(0|[1-9]\d{0,18})$/.test(value)) parsed = BigInt(value);
  else throw new DomainError('WORKSHOP_MATERIAL_AMOUNT_INVALID', 400, 'المبلغ لازم يتسجل بالقروش كعدد صحيح.', { fieldNames: [field] });
  if (parsed > MONEY_MAX || (!allowZero && parsed <= 0n)) throw new DomainError('WORKSHOP_MATERIAL_AMOUNT_INVALID', 400, 'المبلغ لازم يكون ضمن الحد المسموح.', { fieldNames: [field] });
  return parsed;
}

function quantity(value, field) {
  if (typeof value !== 'string') throw new DomainError('WORKSHOP_MATERIAL_QUANTITY_INVALID', 400, 'الكمية لازم تكون دقيقة لحد 4 خانات.', { fieldNames: [field] });
  const match = /^(0|[1-9]\d{0,13})(?:\.(\d{1,4}))?$/.exec(value);
  if (!match) throw new DomainError('WORKSHOP_MATERIAL_QUANTITY_INVALID', 400, 'الكمية لازم تكون دقيقة لحد 4 خانات.', { fieldNames: [field] });
  const scaled = BigInt(match[1]) * QTY_SCALE + BigInt((match[2] ?? '').padEnd(4, '0') || '0');
  if (scaled <= 0n || scaled > MONEY_MAX) throw new DomainError('WORKSHOP_MATERIAL_QUANTITY_INVALID', 400, 'الكمية لازم تكون أكبر من صفر وضمن الحد المسموح.', { fieldNames: [field] });
  return scaled;
}

function parseQuantity(value) {
  const match = /^(0|[1-9]\d{0,13})(?:\.(\d{1,4}))?$/.exec(String(value));
  if (!match) throw new TypeError('database returned an invalid fixed precision quantity');
  return BigInt(match[1]) * QTY_SCALE + BigInt((match[2] ?? '').padEnd(4, '0') || '0');
}

function formatQuantity(value) {
  return `${value / QTY_SCALE}.${(value % QTY_SCALE).toString().padStart(4, '0')}`;
}

function roundValue(totalPiasters, usedQuantity, purchasedQuantity) {
  return (totalPiasters * usedQuantity + purchasedQuantity / 2n) / purchasedQuantity;
}

async function lockTreasury(tx) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['madar_v3_operating_treasury']);
}

async function treasuryBalance(tx) {
  const result = await tx.query(`SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END),0)::text AS balance
    FROM treasury_entries WHERE status='posted'`);
  const balance = BigInt(result.rows[0].balance);
  if (balance < 0n) throw new DomainError('TREASURY_BALANCE_INVALID', 409, 'رصيد الخزنة محتاج مراجعة.');
  return balance;
}

async function openPeriod(tx, dateValue) {
  const result = await tx.query("SELECT id FROM accounting_periods WHERE month=$1 AND status='open' FOR UPDATE", [dateValue.slice(0, 7)]);
  if (!result.rows[0]) throw new DomainError('ACCOUNTING_PERIOD_CLOSED', 409, 'الفترة المحاسبية مقفولة أو مش موجودة.');
  return result.rows[0].id;
}

async function mappedAccount(tx, key, type) {
  const result = await tx.query(`SELECT a.id FROM account_mappings m JOIN accounts a ON a.id=m.account_id
    WHERE m.mapping_key=$1 AND m.approved=TRUE AND a.active=TRUE AND a.account_type=$2 FOR SHARE OF m,a`, [key, type]);
  if (!result.rows[0]) throw new DomainError('FINANCE_ACCOUNT_MAPPING_REQUIRED', 409, 'تعيين الحساب المحاسبي غير متاح أو غير معتمد.');
  return result.rows[0].id;
}

async function insertJournal(tx, { periodId, sourceType, sourceId, operationId, actorId, description, debitAccount, creditAccount, amountPiasters, costCenterId = null }) {
  if (amountPiasters <= 0n) return;
  const journalId = randomUUID();
  await tx.query(`INSERT INTO journal_entries (id, period_id, source_type, source_id, event_id, status, occurred_at, posted_at, posted_by, description)
    VALUES ($1,$2,$3,$4,$5,'posted',NOW(),NOW(),$6,$7)`,
  [journalId, periodId, sourceType, sourceId, operationId, actorId, description]);
  for (const [accountId, debit, credit] of [[debitAccount, amountPiasters, 0n], [creditAccount, 0n, amountPiasters]]) {
    await tx.query(`INSERT INTO journal_lines (id, journal_entry_id, account_id, cost_center_id, debit_piasters, credit_piasters, description)
      VALUES ($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), journalId, accountId, costCenterId, debit.toString(), credit.toString(), description]);
  }
}

export async function allocateWorkshopOffcutCost(tx, { actor, purchaseId, materialId, offcutId, sourceQuantity, amountPiasters, reason }) {
  const sourceAmount = quantity(sourceQuantity, 'sourceQuantity');
  const purchase = (await tx.query(`SELECT id, material_id, quantity::text AS quantity, total_piasters::text AS total_piasters, status
    FROM workshop_material_purchases WHERE id=$1 FOR UPDATE`, [purchaseId])).rows[0];
  if (!purchase || purchase.material_id !== materialId || purchase.status !== 'posted') {
    throw new DomainError('WORKSHOP_PURCHASE_NOT_AVAILABLE', 409, 'الشراء المحدد مش متاح للخامة دي.');
  }
  const allocated = await tx.query(`SELECT COALESCE(SUM(amount_piasters),0)::text AS total, COALESCE(SUM(quantity),0)::text AS quantity
    FROM workshop_material_cost_allocations WHERE purchase_id=$1 AND status='posted'`, [purchaseId]);
  const total = BigInt(purchase.total_piasters);
  const unallocated = total - BigInt(allocated.rows[0].total);
  const purchasedQuantity = parseQuantity(purchase.quantity);
  const remainingQuantity = purchasedQuantity - parseQuantity(allocated.rows[0].quantity);
  if (sourceAmount > remainingQuantity) throw new DomainError('WORKSHOP_QUANTITY_UNALLOCATED_INSUFFICIENT', 409, 'كمية الشراء المتاحة للتخصيص على الباقي أقل من المطلوب.');
  const expectedValue = sourceAmount === remainingQuantity ? unallocated : roundValue(total, sourceAmount, purchasedQuantity);
  if (expectedValue <= 0n || BigInt(amountPiasters) !== expectedValue || expectedValue > unallocated) {
    throw new DomainError('WORKSHOP_OFFCUT_VALUE_MISMATCH', 409, 'قيمة الباقي لازم تساوي حصته الدقيقة من تكلفة الشراء غير الموزعة.');
  }
  const dateValue = (await tx.query("SELECT to_char((NOW() AT TIME ZONE 'Africa/Cairo')::date,'YYYY-MM-DD') AS day")).rows[0].day;
  const periodId = await openPeriod(tx, dateValue);
  const inventoryAccount = await mappedAccount(tx, 'inventory_materials', 'asset');
  const unallocatedAccount = await mappedAccount(tx, 'workshop_materials_unallocated', 'asset');
  await tx.query(`INSERT INTO workshop_material_cost_allocations (id, purchase_id, material_id, allocation_kind, offcut_id,
      quantity, amount_piasters, reason, operation_id, allocated_by, allocated_at, status)
    VALUES ($1,$2,$3,'offcut',$4,$5,$6,$7,$8,$9,NOW(),'posted')`,
  [randomUUID(), purchaseId, materialId, offcutId, formatQuantity(sourceAmount), expectedValue.toString(), reason, actor.operationId, actor.userId]);
  await insertJournal(tx, { periodId, sourceType: 'workshop_material_offcut', sourceId: offcutId, operationId: actor.operationId,
    actorId: actor.userId, description: 'Workshop remainder inventory capitalization', debitAccount: inventoryAccount,
    creditAccount: unallocatedAccount, amountPiasters: expectedValue });
}

async function audit(tx, actor, action, entityType, entityId, afterData) {
  await tx.query(`INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1,$2,$3,$4,$5,$6,NOW(),$7::jsonb)`,
  [randomUUID(), actor.userId, actor.operationId, action, entityType, entityId, JSON.stringify(afterData)]);
}

async function lockCashCustody(tx, accountId) {
  const result = await tx.query(`SELECT ca.id, ca.kind, ca.status, e.status AS employee_status FROM custody_accounts ca
    JOIN employees e ON e.id=ca.employee_id WHERE ca.id=$1 FOR UPDATE OF ca`, [accountId]);
  const account = result.rows[0];
  if (!account || account.status !== 'active' || account.employee_status !== 'active' || account.kind !== 'cash') {
    throw new DomainError('CUSTODY_ACCOUNT_INACTIVE', 409, 'العهدة النقدية مقفولة أو غير مناسبة.');
  }
  return account;
}

async function cashCustodyBalance(tx, accountId) {
  const result = await tx.query(`SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END),0)::text AS balance
    FROM custody_movements WHERE custody_account_id=$1 AND material_id IS NULL`, [accountId]);
  const balance = BigInt(result.rows[0].balance);
  if (balance < 0n) throw new DomainError('CUSTODY_BALANCE_INVALID', 409, 'رصيد العهدة النقدية محتاج مراجعة.');
  return balance;
}

async function setActualPrice(tx, actor, materialId, unit, unitCostPiasters) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_material_price:${materialId}`]);
  const now = (await tx.query('SELECT clock_timestamp() AS effective_from')).rows[0].effective_from;
  const prices = await tx.query(`SELECT id, effective_from FROM material_prices WHERE material_id=$1 AND price_kind='actual'
    ORDER BY effective_from FOR UPDATE`, [materialId]);
  const previous = [...prices.rows].reverse().find((row) => new Date(row.effective_from).getTime() < new Date(now).getTime());
  const next = prices.rows.find((row) => new Date(row.effective_from).getTime() > new Date(now).getTime());
  if (previous) await tx.query('UPDATE material_prices SET effective_to=$2 WHERE id=$1', [previous.id, now]);
  await tx.query(`INSERT INTO material_prices (id, material_id, price_kind, price_piasters, unit, effective_from, effective_to, approved_by, operation_id)
    VALUES ($1,$2,'actual',$3,$4,$5,$6,$7,$8)`,
  [randomUUID(), materialId, unitCostPiasters.toString(), unit, now, next?.effective_from ?? null, actor.userId, randomUUID()]);
}

function normalizePurchase(request) {
  const allowed = ['materialId', 'quantity', 'unit', 'totalPiasters', 'purchaseDate', 'paidFrom', 'custodyAccountId', 'reason'];
  if (!request || Object.keys(request).some((key) => !allowed.includes(key))) throw new DomainError('WORKSHOP_MATERIAL_INPUT_INVALID', 400, 'بيانات الشراء ناقصة أو فيها حقول غير معروفة.');
  const materialId = uuid(request.materialId, 'materialId');
  const purchasedQuantity = quantity(request.quantity, 'quantity');
  const unit = request.unit;
  if (typeof unit !== 'string' || unit.trim().length < 1 || unit.length > 32) throw new DomainError('WORKSHOP_MATERIAL_UNIT_INVALID', 400, 'وحدة القياس مطلوبة.');
  const totalPiasters = amount(request.totalPiasters);
  const purchaseDate = date(request.purchaseDate);
  const paidFrom = request.paidFrom;
  if (!['treasury', 'custody'].includes(paidFrom)) throw new DomainError('WORKSHOP_MATERIAL_SOURCE_INVALID', 400, 'مصدر الدفع لازم يكون الخزنة أو عهدة نقدية.');
  const custodyAccountId = request.custodyAccountId == null ? null : uuid(request.custodyAccountId, 'custodyAccountId');
  if ((paidFrom === 'custody' && !custodyAccountId) || (paidFrom === 'treasury' && custodyAccountId)) throw new DomainError('WORKSHOP_MATERIAL_SOURCE_INVALID', 400, 'اختيار عهدة الدفع لازم يطابق مصدر الشراء.');
  const reason = request.reason;
  if (typeof reason !== 'string' || reason.trim().length < 2 || reason.length > 500) throw new DomainError('WORKSHOP_MATERIAL_REASON_INVALID', 400, 'سبب الشراء مطلوب بوضوح.');
  return { materialId, purchasedQuantity, unit: unit.trim(), totalPiasters, purchaseDate, paidFrom, custodyAccountId, reason: reason.trim() };
}

async function findPriorPurchase(tx, actor, data) {
  const prior = (await tx.query(`SELECT id, material_id, quantity::text AS quantity, unit, total_piasters::text AS total_piasters,
      purchased_at::date::text AS purchase_date, paid_from, custody_account_id, status
    FROM workshop_material_purchases WHERE operation_id=$1`, [actor.operationId])).rows[0];
  if (!prior) return null;
  const same = prior.id === actor.entityId && prior.material_id === data.materialId && parseQuantity(prior.quantity) === data.purchasedQuantity
    && prior.unit === data.unit && BigInt(prior.total_piasters) === data.totalPiasters && prior.purchase_date === data.purchaseDate
    && prior.paid_from === data.paidFrom && prior.custody_account_id === data.custodyAccountId;
  const reason = (await tx.query("SELECT after_data->>'reason' AS reason FROM audit_log WHERE operation_id=$1 AND action='workshop.material_purchase.create'", [actor.operationId])).rows[0]?.reason;
  if (!same || reason !== data.reason) throw new DomainError('WORKSHOP_MATERIAL_OPERATION_ID_REUSED', 409, 'معرّف شراء خامة الورشة مستخدم بتفاصيل مختلفة.');
  return prior;
}

export async function createWorkshopMaterialPurchase(db, actor, request) {
  requireAdmin(actor); requireAdapter(db);
  const data = normalizePurchase(request);
  return db.transaction(async (tx) => {
    const prior = await findPriorPurchase(tx, actor, data);
    if (prior) return Object.freeze({ status: 'applied', duplicate: true, purchaseId: prior.id, totalPiasters: prior.total_piasters, entityVersion: 1 });
    const material = await tx.query("SELECT id, unit, status FROM materials WHERE id=$1 FOR SHARE", [data.materialId]);
    if (!material.rows[0] || material.rows[0].status !== 'active') throw new DomainError('INVENTORY_MATERIAL_INACTIVE', 409, 'الخامة مش نشطة.');
    if (material.rows[0].unit !== data.unit) throw new DomainError('INVENTORY_UNIT_MISMATCH', 409, 'وحدة الشراء لا تطابق وحدة الخامة.');
    if (data.paidFrom === 'treasury') {
      await lockTreasury(tx);
      if (await treasuryBalance(tx) < data.totalPiasters) throw new DomainError('TREASURY_INSUFFICIENT', 409, 'رصيد الخزنة ما يغطيش شراء خامة الورشة.');
    }
    let custody = null;
    if (data.paidFrom === 'custody') {
      custody = await lockCashCustody(tx, data.custodyAccountId);
      if (await cashCustodyBalance(tx, custody.id) < data.totalPiasters) throw new DomainError('CUSTODY_CASH_INSUFFICIENT', 409, 'باقي العهدة النقدية ما يغطيش قيمة الشراء.');
    }
    const periodId = await openPeriod(tx, data.purchaseDate);
    const unallocatedAccount = await mappedAccount(tx, 'workshop_materials_unallocated', 'asset');
    const fundingAccount = data.paidFrom === 'treasury'
      ? await mappedAccount(tx, 'treasury_cash', 'asset')
      : await mappedAccount(tx, 'employee_custody_advances', 'asset');
    const occurredAt = (await tx.query("SELECT (($1::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo') AS occurred_at", [data.purchaseDate])).rows[0].occurred_at;
    const unitCostPiasters = roundValue(data.totalPiasters, QTY_SCALE, data.purchasedQuantity);
    await tx.query(`INSERT INTO workshop_material_purchases (id, material_id, quantity, unit, total_piasters, unit_cost_piasters,
        purchased_at, paid_from, custody_account_id, status, operation_id, created_by, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'posted',$10,$11,NOW())`,
    [actor.entityId, data.materialId, formatQuantity(data.purchasedQuantity), data.unit, data.totalPiasters.toString(), unitCostPiasters.toString(),
      occurredAt, data.paidFrom, data.custodyAccountId, actor.operationId, actor.userId]);
    if (custody) {
      await tx.query(`INSERT INTO custody_movements (id, custody_account_id, direction, amount_piasters, source_type, source_id, operation_id, occurred_at, created_by)
        VALUES ($1,$2,'out',$3,'workshop_material_purchase',$4,$5,$6,$7)`,
      [randomUUID(), custody.id, data.totalPiasters.toString(), actor.entityId, randomUUID(), occurredAt, actor.userId]);
    } else {
      await tx.query(`INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
        VALUES ($1,'out','workshop_material_purchase',$2,'workshop_material_purchase',$3,$4,$5,$6,'posted')`,
      [randomUUID(), data.totalPiasters.toString(), actor.entityId, actor.operationId, occurredAt, actor.userId]);
    }
    await insertJournal(tx, { periodId, sourceType: 'workshop_material_purchase', sourceId: actor.entityId, operationId: actor.operationId,
      actorId: actor.userId, description: 'Workshop material purchase, unallocated', debitAccount: unallocatedAccount,
      creditAccount: fundingAccount, amountPiasters: data.totalPiasters });
    await setActualPrice(tx, actor, data.materialId, data.unit, unitCostPiasters);
    await audit(tx, actor, 'workshop.material_purchase.create', 'workshop_material_purchase', actor.entityId, {
      materialId: data.materialId, quantity: formatQuantity(data.purchasedQuantity), unit: data.unit,
      totalPiasters: data.totalPiasters.toString(), unitCostPiasters: unitCostPiasters.toString(),
      paidFrom: data.paidFrom, custodyAccountId: data.custodyAccountId, purchaseDate: data.purchaseDate,
      unallocatedPiasters: data.totalPiasters.toString(), reason: data.reason, stockQuantityChanged: false
    });
    return Object.freeze({ status: 'applied', duplicate: false, purchaseId: actor.entityId,
      totalPiasters: data.totalPiasters.toString(), unitCostPiasters: unitCostPiasters.toString(),
      unallocatedPiasters: data.totalPiasters.toString(), stockQuantityChanged: false, entityVersion: 1 });
  });
}

export async function allocateWorkshopMaterialCost(db, actor, request) {
  requireAdmin(actor); requireAdapter(db);
  const allowed = ['purchaseId', 'workshopOrderId', 'quantity', 'allocationDate', 'costCenterId', 'reason'];
  if (!request || Object.keys(request).some((key) => !allowed.includes(key))) throw new DomainError('WORKSHOP_COST_ALLOCATION_INVALID', 400, 'بيانات تحميل التكلفة ناقصة أو فيها حقول غير معروفة.');
  const purchaseId = uuid(request.purchaseId, 'purchaseId');
  const workshopOrderId = uuid(request.workshopOrderId, 'workshopOrderId');
  const requestedQuantity = quantity(request.quantity, 'quantity');
  const allocationDate = date(request.allocationDate);
  const costCenterId = request.costCenterId == null ? null : uuid(request.costCenterId, 'costCenterId');
  if (typeof request.reason !== 'string' || request.reason.trim().length < 2 || request.reason.length > 500) {
    throw new DomainError('WORKSHOP_COST_ALLOCATION_REASON', 400, 'سبب تحميل التكلفة على الأمر مطلوب.');
  }
  const reason = request.reason.trim();
  return db.transaction(async (tx) => {
    const previous = (await tx.query(`SELECT id, purchase_id, workshop_order_id, quantity::text AS quantity, amount_piasters::text AS amount_piasters
      FROM workshop_material_cost_allocations WHERE operation_id=$1`, [actor.operationId])).rows[0];
    if (previous) {
      if (previous.id !== actor.entityId || previous.purchase_id !== purchaseId || previous.workshop_order_id !== workshopOrderId
          || parseQuantity(previous.quantity) !== requestedQuantity) throw new DomainError('WORKSHOP_COST_OPERATION_ID_REUSED', 409, 'معرّف تحميل التكلفة مستخدم بتفاصيل مختلفة.');
      const stored = (await tx.query("SELECT after_data FROM audit_log WHERE operation_id=$1 AND action='workshop.material_cost.allocate'", [actor.operationId])).rows[0]?.after_data;
      if (!stored || stored.reason !== reason || stored.allocationDate !== allocationDate || stored.costCenterId !== costCenterId) {
        throw new DomainError('WORKSHOP_COST_OPERATION_ID_REUSED', 409, 'تفاصيل تحميل التكلفة اختلفت عن العملية المسجلة.');
      }
      return Object.freeze({ status: 'applied', duplicate: true, allocationId: previous.id,
        amountPiasters: previous.amount_piasters, entityVersion: 1 });
    }
    const purchase = (await tx.query(`SELECT id, material_id, quantity::text AS quantity, total_piasters::text AS total_piasters, status
      FROM workshop_material_purchases WHERE id=$1 FOR UPDATE`, [purchaseId])).rows[0];
    if (!purchase || purchase.status !== 'posted') throw new DomainError('WORKSHOP_PURCHASE_NOT_AVAILABLE', 409, 'شراء الخامة مش متاح لتحميل تكلفة.');
    const order = await tx.query(`SELECT wo.id FROM workshop_orders wo
      JOIN quote_items qi ON qi.quote_version_id=wo.approved_quote_version_id
      JOIN item_components ic ON ic.quote_item_id=qi.id AND ic.material_id=$2
      WHERE wo.id=$1 AND wo.status IN ('approved','queued','in_progress','quality_review','ready') LIMIT 1 FOR SHARE OF wo`,
    [workshopOrderId, purchase.material_id]);
    if (!order.rows[0]) throw new DomainError('WORKSHOP_ORDER_MATERIAL_MISMATCH', 409, 'الخامة مش ضمن مكونات أمر الورشة المعتمد.');
    if (costCenterId) {
      const center = await tx.query('SELECT id FROM cost_centers WHERE id=$1 AND active=TRUE FOR SHARE', [costCenterId]);
      if (!center.rows[0]) throw new DomainError('COST_CENTER_INACTIVE', 409, 'مركز التكلفة غير نشط.');
    }
    const allocated = await tx.query(`SELECT COALESCE(SUM(amount_piasters),0)::text AS total,
      COALESCE(SUM(quantity),0)::text AS quantity FROM workshop_material_cost_allocations WHERE purchase_id=$1 AND status='posted'`, [purchaseId]);
    const total = BigInt(purchase.total_piasters);
    const unallocated = total - BigInt(allocated.rows[0].total);
    const purchasedQuantity = parseQuantity(purchase.quantity);
    const alreadyAllocatedQuantity = parseQuantity(allocated.rows[0].quantity);
    const remainingQuantity = purchasedQuantity - alreadyAllocatedQuantity;
    if (requestedQuantity > remainingQuantity) throw new DomainError('WORKSHOP_QUANTITY_UNALLOCATED_INSUFFICIENT', 409, 'الكمية المطلوب تحميلها أكبر من المتبقي من الشراء.');
    const allocationAmount = requestedQuantity === remainingQuantity
      ? unallocated : roundValue(total, requestedQuantity, purchasedQuantity);
    if (allocationAmount > unallocated) throw new DomainError('WORKSHOP_COST_UNALLOCATED_INSUFFICIENT', 409, 'التكلفة المتبقية من الشراء ما تكفيش الكمية على الأمر.');
    const periodId = await openPeriod(tx, allocationDate);
    const expenseAccount = await mappedAccount(tx, 'workshop_material_consumption', 'expense');
    const unallocatedAccount = await mappedAccount(tx, 'workshop_materials_unallocated', 'asset');
    await tx.query(`INSERT INTO workshop_material_cost_allocations (id, purchase_id, material_id, allocation_kind, workshop_order_id,
        quantity, amount_piasters, cost_center_id, reason, operation_id, allocated_by, allocated_at)
      VALUES ($1,$2,$3,'consumption',$4,$5,$6,$7,$8,$9,$10,NOW())`,
    [actor.entityId, purchaseId, purchase.material_id, workshopOrderId, formatQuantity(requestedQuantity), allocationAmount.toString(),
      costCenterId, reason, actor.operationId, actor.userId]);
    await insertJournal(tx, { periodId, sourceType: 'workshop_material_consumption', sourceId: workshopOrderId, operationId: actor.operationId,
      actorId: actor.userId, description: 'Workshop material cost allocation', debitAccount: expenseAccount,
      creditAccount: unallocatedAccount, amountPiasters: allocationAmount, costCenterId });
    await audit(tx, actor, 'workshop.material_cost.allocate', 'workshop_material_cost_allocation', actor.entityId, {
      purchaseId, materialId: purchase.material_id, workshopOrderId, quantity: formatQuantity(requestedQuantity),
      amountPiasters: allocationAmount.toString(), unallocatedAfterPiasters: (unallocated - allocationAmount).toString(), allocationDate, costCenterId, reason
    });
    return Object.freeze({ status: 'applied', duplicate: false, allocationId: actor.entityId,
      amountPiasters: allocationAmount.toString(), unallocatedPiasters: (unallocated - allocationAmount).toString(), entityVersion: 1 });
  });
}
