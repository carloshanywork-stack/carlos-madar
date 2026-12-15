import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const QTY_SCALE = 10_000n;
const MAX_BIGINT = 9_223_372_036_854_775_807n;

function requireAdmin(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'finance.manage'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.operationId ?? '')
      || !UUID_RE.test(actor.entityId ?? '')) {
    throw new DomainError('INVENTORY_FORBIDDEN', 403, 'حركات المخزون والعهد متاحة للأدمن المعتمد فقط.');
  }
}

function requireAdapter(db) {
  if (!db || typeof db.transaction !== 'function') {
    throw new TypeError('inventory custody database adapter requires transaction(callback)');
  }
}

function validateUuid(value, field, { required = true } = {}) {
  if (!required && (value === undefined || value === null)) return null;
  if (!UUID_RE.test(value ?? '')) throw new DomainError('INVENTORY_INPUT_INVALID', 400, 'بيانات الحركة محتاجة مراجعة.', { fieldNames: [field] });
  return value;
}

function validateDate(value, field) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) {
    throw new DomainError('INVENTORY_DATE_INVALID', 400, 'تاريخ الحركة لازم يكون بصيغة YYYY-MM-DD.', { fieldNames: [field] });
  }
  const parsed = new Date(value + 'T00:00:00.000Z');
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value || value.startsWith('0000-')) {
    throw new DomainError('INVENTORY_DATE_INVALID', 400, 'تاريخ الحركة مش موجود في التقويم.', { fieldNames: [field] });
  }
  return value;
}

function validateText(value, field, { required = false, max = 160 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new DomainError('INVENTORY_INPUT_INVALID', 400, 'بيانات الحركة محتاجة مراجعة.', { fieldNames: [field] });
    return null;
  }
  if (typeof value !== 'string' || value.trim().length < (required ? 2 : 1) || value.length > max) {
    throw new DomainError('INVENTORY_INPUT_INVALID', 400, 'بيانات الحركة محتاجة مراجعة.', { fieldNames: [field] });
  }
  return value.trim();
}

function parseMoney(value, field, { allowZero = false } = {}) {
  if (Number.isSafeInteger(value) && (allowZero ? value >= 0 : value > 0)) return BigInt(value);
  if (typeof value === 'string' && /^(0|[1-9]\d{0,18})$/.test(value)) {
    const parsed = BigInt(value);
    if (parsed <= MAX_BIGINT && (allowZero ? parsed >= 0n : parsed > 0n)) return parsed;
  }
  throw new DomainError('INVENTORY_AMOUNT_INVALID', 400, 'المبلغ لازم يتسجل بالقروش كرقم صحيح.', { fieldNames: [field] });
}

function parseQuantity(value, field = 'quantity') {
  if (typeof value !== 'string') {
    throw new DomainError('INVENTORY_QUANTITY_INVALID', 400, 'الكمية لازم تكون رقمًا عشريًا دقيقًا لحد أربع خانات.', { fieldNames: [field] });
  }
  const match = /^(0|[1-9]\d{0,13})(?:\.(\d{1,4}))?$/.exec(value);
  if (!match) throw new DomainError('INVENTORY_QUANTITY_INVALID', 400, 'الكمية لازم تكون رقمًا عشريًا دقيقًا لحد أربع خانات.', { fieldNames: [field] });
  const scaled = BigInt(match[1]) * QTY_SCALE + BigInt((match[2] ?? '').padEnd(4, '0') || '0');
  if (scaled <= 0n || scaled > MAX_BIGINT) throw new DomainError('INVENTORY_QUANTITY_INVALID', 400, 'الكمية لازم تكون أكبر من صفر وضمن الحد المسموح.', { fieldNames: [field] });
  return scaled;
}

function parseSignedQuantity(value) {
  const text = String(value);
  const negative = text.startsWith('-');
  const unsigned = negative ? text.slice(1) : text;
  const match = /^(0|[1-9]\d{0,13})(?:\.(\d{1,4}))?$/.exec(unsigned);
  if (!match) throw new TypeError('database returned an invalid fixed precision quantity');
  const scaled = BigInt(match[1]) * QTY_SCALE + BigInt((match[2] ?? '').padEnd(4, '0') || '0');
  return negative ? -scaled : scaled;
}

function formatQuantity(scaled) {
  const negative = scaled < 0n;
  const absolute = negative ? -scaled : scaled;
  const whole = absolute / QTY_SCALE;
  const fraction = (absolute % QTY_SCALE).toString().padStart(4, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

function roundValue(valuePiasters, quantityScaled, totalQuantityScaled) {
  if (valuePiasters < 0n || quantityScaled <= 0n || totalQuantityScaled <= 0n) {
    throw new DomainError('INVENTORY_VALUATION_INVALID', 409, 'تقييم المخزون محتاج مراجعة قبل الحركة.');
  }
  const product = valuePiasters * quantityScaled;
  return (product + totalQuantityScaled / 2n) / totalQuantityScaled;
}

async function lockTreasury(tx) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['madar_v3_operating_treasury']);
}

async function treasuryBalance(tx) {
  const result = await tx.query(`
    SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END), 0)::text AS balance
    FROM treasury_entries WHERE status='posted'
  `);
  const balance = BigInt(result.rows[0].balance);
  if (balance < 0n) throw new DomainError('TREASURY_BALANCE_INVALID', 409, 'رصيد الخزنة محتاج مراجعة.');
  return balance;
}

async function openPeriod(tx, date) {
  const result = await tx.query("SELECT id FROM accounting_periods WHERE month=$1 AND status='open' FOR UPDATE", [date.slice(0, 7)]);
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
  const journalId = randomUUID();
  await tx.query(`
    INSERT INTO journal_entries (id, period_id, source_type, source_id, event_id, status, occurred_at, posted_at, posted_by, description)
    VALUES ($1,$2,$3,$4,$5,'posted',NOW(),NOW(),$6,$7)
  `, [journalId, periodId, sourceType, sourceId, operationId, actorId, description]);
  for (const line of lines) {
    await tx.query(`
      INSERT INTO journal_lines (id, journal_entry_id, account_id, cost_center_id, debit_piasters, credit_piasters, description)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
    `, [randomUUID(), journalId, line.accountId, line.costCenterId ?? null, line.debitPiasters.toString(), line.creditPiasters.toString(), line.description ?? description]);
  }
}

async function recordAudit(tx, actor, action, entityType, entityId, afterData) {
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1,$2,$3,$4,$5,$6,NOW(),$7::jsonb)
  `, [randomUUID(), actor.userId, actor.operationId, action, entityType, entityId, JSON.stringify(afterData)]);
}

function normalizeInventoryCode(value, field) {
  const code = validateText(value, field, { required: true, max: 64 }).toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{1,63}$/.test(code)) {
    throw new DomainError('INVENTORY_INPUT_INVALID', 400, 'الكود يقبل حروف إنجليزي وأرقام وشرطة فقط.', { fieldNames: [field] });
  }
  return code;
}

export async function createInventoryMaterial(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  if (!request || Object.keys(request).some((key) => !['code', 'name', 'unit'].includes(key))) {
    throw new DomainError('INVENTORY_INPUT_INVALID', 400, 'بيانات الخامة مش كاملة أو فيها حقول غير معروفة.');
  }
  const code = normalizeInventoryCode(request.code, 'code');
  const name = validateText(request.name, 'name', { required: true, max: 160 });
  const unit = request.unit;
  const allowedUnits = new Set(['piece', 'meter', 'square_meter', 'kilogram', 'gram', 'liter', 'roll', 'set', 'box', 'unit']);
  if (!allowedUnits.has(unit)) throw new DomainError('INVENTORY_UNIT_INVALID', 400, 'اختار وحدة واضحة ومحددة للخامة.', { fieldNames: ['unit'] });
  return db.transaction(async (tx) => {
    try {
      await tx.query(`
        INSERT INTO materials (id, code, name, unit, status, created_at, updated_at, version)
        VALUES ($1,$2,$3,$4,'active',NOW(),NOW(),1)
      `, [actor.entityId, code, name, unit]);
    } catch (error) {
      if (error?.code === '23505') throw new DomainError('INVENTORY_MATERIAL_CODE_EXISTS', 409, 'كود الخامة مستخدم بالفعل.');
      throw error;
    }
    await recordAudit(tx, actor, 'inventory.material.create', 'material', actor.entityId, { code, name, unit });
    return Object.freeze({ status: 'applied', entityVersion: 1, entityId: actor.entityId });
  });
}

export async function createMaintenanceWarehouse(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  if (!request || Object.keys(request).some((key) => !['code', 'name', 'location', 'kind'].includes(key))) {
    throw new DomainError('INVENTORY_INPUT_INVALID', 400, 'بيانات المخزن مش كاملة أو فيها حقول غير معروفة.');
  }
  const code = normalizeInventoryCode(request.code, 'code');
  const name = validateText(request.name, 'name', { required: true, max: 160 });
  const location = validateText(request.location, 'location', { max: 240 });
  const kind = request.kind ?? 'maintenance_stock';
  if (!['maintenance_stock', 'offcuts'].includes(kind)) throw new DomainError('INVENTORY_WAREHOUSE_KIND_INVALID', 400, 'نوع المخزن لازم يكون صيانة أو بواقي.');
  return db.transaction(async (tx) => {
    try {
      await tx.query(`
        INSERT INTO warehouses (id, code, name, kind, location, active)
        VALUES ($1,$2,$3,$4,$5,TRUE)
      `, [actor.entityId, code, name, kind, location]);
    } catch (error) {
      if (error?.code === '23505') throw new DomainError('INVENTORY_WAREHOUSE_CODE_EXISTS', 409, 'كود المخزن مستخدم بالفعل.');
      throw error;
    }
    await recordAudit(tx, actor, 'inventory.warehouse.create', 'warehouse', actor.entityId, { code, name, kind });
    return Object.freeze({ status: 'applied', entityVersion: 1, entityId: actor.entityId });
  });
}

async function lockStock(tx, warehouseId, materialId) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_stock:${warehouseId}:${materialId}`]);
}

async function stockPosition(tx, warehouseId, materialId) {
  const result = await tx.query(`
    SELECT COALESCE(SUM(quantity_delta),0)::text AS quantity,
           COALESCE(SUM(CASE WHEN quantity_delta > 0 THEN amount_piasters ELSE -amount_piasters END),0)::text AS value_piasters,
           COUNT(*) FILTER (WHERE amount_piasters IS NULL)::int AS unvalued
    FROM stock_movements WHERE warehouse_id=$1 AND material_id=$2
  `, [warehouseId, materialId]);
  return {
    quantity: parseSignedQuantity(result.rows[0].quantity),
    valuePiasters: BigInt(result.rows[0].value_piasters),
    unvalued: result.rows[0].unvalued
  };
}

async function custodyPosition(tx, accountId, materialId) {
  const result = await tx.query(`
    SELECT COALESCE(SUM(CASE WHEN direction='in' THEN quantity ELSE -quantity END),0)::text AS quantity,
           COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END),0)::text AS value_piasters,
           COUNT(*) FILTER (WHERE quantity IS NOT NULL AND amount_piasters IS NULL)::int AS unvalued
    FROM custody_movements WHERE custody_account_id=$1 AND material_id=$2
  `, [accountId, materialId]);
  return {
    quantity: parseSignedQuantity(result.rows[0].quantity),
    valuePiasters: BigInt(result.rows[0].value_piasters),
    unvalued: result.rows[0].unvalued
  };
}

async function cashCustodyBalance(tx, accountId) {
  const result = await tx.query(`
    SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END),0)::text AS balance
    FROM custody_movements WHERE custody_account_id=$1 AND material_id IS NULL AND amount_piasters IS NOT NULL
  `, [accountId]);
  const balance = BigInt(result.rows[0].balance);
  if (balance < 0n) throw new DomainError('CUSTODY_BALANCE_INVALID', 409, 'رصيد العهدة النقدية محتاج مراجعة.');
  return balance;
}

async function lockCustodyAccount(tx, accountId, allowedKinds) {
  const result = await tx.query(`
    SELECT ca.id, ca.employee_id, ca.kind, ca.status, ca.warehouse_id, e.status AS employee_status
    FROM custody_accounts ca JOIN employees e ON e.id=ca.employee_id
    WHERE ca.id=$1 FOR UPDATE OF ca
  `, [accountId]);
  const account = result.rows[0];
  if (!account || account.status !== 'active' || account.employee_status !== 'active') {
    throw new DomainError('CUSTODY_ACCOUNT_INACTIVE', 409, 'حساب العهدة مقفول أو الموظف مش نشط.');
  }
  if (!allowedKinds.includes(account.kind)) throw new DomainError('CUSTODY_ACCOUNT_KIND_INVALID', 409, 'نوع حساب العهدة لا يناسب الحركة.');
  return account;
}

async function validateWarehouse(tx, warehouseId, expectedKind) {
  const result = await tx.query('SELECT id, kind, active FROM warehouses WHERE id=$1 FOR SHARE', [warehouseId]);
  const warehouse = result.rows[0];
  if (!warehouse || warehouse.kind !== expectedKind || !warehouse.active) {
    throw new DomainError('INVENTORY_WAREHOUSE_INVALID', 409, 'المخزن مش نشط أو نوعه لا يناسب الحركة.');
  }
  return warehouse;
}

async function validateMaterial(tx, materialId, expectedUnit = null) {
  const result = await tx.query("SELECT id, unit, status FROM materials WHERE id=$1 FOR SHARE", [materialId]);
  const material = result.rows[0];
  if (!material || material.status !== 'active') throw new DomainError('INVENTORY_MATERIAL_INACTIVE', 409, 'الخامة مش نشطة.');
  if (expectedUnit !== null && material.unit !== expectedUnit) {
    throw new DomainError('INVENTORY_UNIT_MISMATCH', 409, 'وحدة الخامة لا تطابق وحدة الحركة.');
  }
  return material;
}

async function validateOrder(tx, request, { required = false } = {}) {
  const maintenanceOrderId = validateUuid(request.maintenanceOrderId, 'maintenanceOrderId', { required: false });
  const workshopOrderId = validateUuid(request.workshopOrderId, 'workshopOrderId', { required: false });
  if (maintenanceOrderId && workshopOrderId) throw new DomainError('INVENTORY_ORDER_INVALID', 400, 'اربط الحركة بأمر صيانة أو أمر ورشة واحد فقط.');
  if (required && !maintenanceOrderId && !workshopOrderId) throw new DomainError('INVENTORY_ORDER_REQUIRED', 400, 'استهلاك الخامة لازم يرتبط بأمر صيانة أو أمر ورشة.');
  if (maintenanceOrderId) {
    const result = await tx.query(`
      SELECT id FROM maintenance_orders
      WHERE id=$1 AND status IN ('assigned','in_progress','review','reopened') AND deleted_at IS NULL FOR SHARE
    `, [maintenanceOrderId]);
    if (!result.rows[0]) throw new DomainError('INVENTORY_ORDER_INACTIVE', 409, 'أمر الصيانة مش مفتوحًا لتسجيل حركة خامة.');
  }
  if (workshopOrderId) {
    const result = await tx.query(`
      SELECT id FROM workshop_orders WHERE id=$1 AND status IN ('approved','queued','in_progress','quality_review','ready') FOR SHARE
    `, [workshopOrderId]);
    if (!result.rows[0]) throw new DomainError('INVENTORY_ORDER_INACTIVE', 409, 'أمر الورشة مش مفتوحًا لتسجيل حركة خامة.');
  }
  return { maintenanceOrderId, workshopOrderId, orderId: maintenanceOrderId ?? workshopOrderId };
}

async function validateCostCenter(tx, costCenterId) {
  if (!costCenterId) return null;
  const result = await tx.query('SELECT id FROM cost_centers WHERE id=$1 AND active=TRUE FOR SHARE', [costCenterId]);
  if (!result.rows[0]) throw new DomainError('COST_CENTER_INACTIVE', 409, 'مركز التكلفة مش نشط.');
  return result.rows[0].id;
}

function eventSource(orderId, fallbackId) {
  return { sourceType: orderId ? 'order' : 'inventory_operation', sourceId: orderId ?? fallbackId };
}

function assertPriorMovement(prior, actor, expected) {
  if (!prior) return null;
  const same = prior.id === actor.entityId
    && prior.custody_account_id === expected.accountId
    && prior.material_id === (expected.materialId ?? null)
    && prior.direction === expected.direction
    && (expected.quantity === null || (prior.quantity !== null && parseSignedQuantity(prior.quantity) === expected.quantity))
    && (expected.amount === null || BigInt(prior.amount_piasters) === expected.amount)
    && (!expected.movementDate || prior.occurred_date === expected.movementDate)
    && prior.source_type === expected.sourceType
    && prior.source_id === expected.sourceId;
  if (!same) throw new DomainError('INVENTORY_OPERATION_ID_REUSED', 409, 'معرّف الحركة مستخدم بتفاصيل مختلفة.');
  return prior.id;
}

async function findPriorMovement(tx, actor) {
  return (await tx.query(`
    SELECT id, custody_account_id, material_id, direction, quantity::text AS quantity,
           amount_piasters::text AS amount_piasters, source_type, source_id, occurred_at::date::text AS occurred_date
    FROM custody_movements WHERE operation_id=$1
  `, [actor.operationId])).rows[0] ?? null;
}

async function insertStockMovement(tx, actor, { materialId, warehouseId, movementKind, quantityDelta, amount, sourceType, sourceId, occurredAt }) {
  await tx.query(`
    INSERT INTO stock_movements (id, material_id, warehouse_id, movement_kind, quantity_delta, amount_piasters,
      source_type, source_id, operation_id, occurred_at, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
  `, [randomUUID(), materialId, warehouseId, movementKind, formatQuantity(quantityDelta), amount.toString(), sourceType, sourceId,
    randomUUID(), occurredAt, actor.userId]);
}

async function insertCustodyMovement(tx, actor, { accountId, materialId = null, direction, quantity = null, amount = null,
  order, sourceType, sourceId, occurredAt }) {
  await tx.query(`
    INSERT INTO custody_movements (id, custody_account_id, material_id, direction, quantity, amount_piasters,
      maintenance_order_id, workshop_order_id, source_type, source_id, operation_id, occurred_at, created_by)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
  `, [actor.entityId, accountId, materialId, direction, quantity === null ? null : formatQuantity(quantity), amount === null ? null : amount.toString(),
    order?.maintenanceOrderId ?? null, order?.workshopOrderId ?? null, sourceType, sourceId, actor.operationId, occurredAt, actor.userId]);
}

export async function openCustodyAccount(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  const employeeId = validateUuid(request?.employeeId, 'employeeId');
  const kind = request?.kind;
  if (!['cash', 'material', 'tool'].includes(kind)) throw new DomainError('CUSTODY_KIND_INVALID', 400, 'نوع العهدة لازم يكون نقدًا أو مواد أو أدوات.');
  return db.transaction(async (tx) => {
    const prior = await tx.query('SELECT id, employee_id, kind FROM custody_accounts WHERE operation_id=$1', [actor.operationId]);
    if (prior.rows[0]) {
      const row = prior.rows[0];
      if (row.id !== actor.entityId || row.employee_id !== employeeId || row.kind !== kind) {
        throw new DomainError('CUSTODY_OPERATION_ID_REUSED', 409, 'معرّف فتح العهدة مستخدم بتفاصيل مختلفة.');
      }
      return Object.freeze({ status: 'applied', duplicate: true, custodyAccountId: row.id, entityVersion: 1 });
    }
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_custody_open:${employeeId}:${kind}`]);
    const employee = await tx.query("SELECT id, employee_code FROM employees WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE", [employeeId]);
    if (!employee.rows[0]) throw new DomainError('CUSTODY_EMPLOYEE_INACTIVE', 409, 'الموظف لازم يكون نشطًا لفتح عهدة.');
    const active = await tx.query("SELECT id FROM custody_accounts WHERE employee_id=$1 AND kind=$2 AND status='active' FOR UPDATE", [employeeId, kind]);
    if (active.rows[0]) throw new DomainError('CUSTODY_ACCOUNT_ALREADY_OPEN', 409, 'للموظف عهدة نشطة من النوع ده بالفعل.');
    let warehouseId = null;
    if (kind !== 'cash') {
      warehouseId = randomUUID();
      await tx.query(`
        INSERT INTO warehouses (id, code, name, kind, location, active)
        VALUES ($1,$2,$3,'custody','employee_custody',TRUE)
      `, [warehouseId, 'CUSTODY-' + warehouseId.replaceAll('-', '').toUpperCase(), `عهدة ${kind === 'tool' ? 'أدوات' : 'مواد'} — ${employee.rows[0].employee_code}`]);
    }
    await tx.query(`
      INSERT INTO custody_accounts (id, employee_id, kind, status, opened_at, closed_at, operation_id, warehouse_id)
      VALUES ($1,$2,$3,'active',NOW(),NULL,$4,$5)
    `, [actor.entityId, employeeId, kind, actor.operationId, warehouseId]);
    await recordAudit(tx, actor, 'custody.account.open', 'custody_account', actor.entityId, { employeeId, kind });
    return Object.freeze({ status: 'applied', duplicate: false, custodyAccountId: actor.entityId, entityVersion: 1 });
  });
}

export async function advanceCashCustody(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  const accountId = validateUuid(request?.custodyAccountId, 'custodyAccountId');
  const amount = parseMoney(request?.amountPiasters, 'amountPiasters');
  const issueDate = validateDate(request?.issueDate, 'issueDate');
  return db.transaction(async (tx) => {
    const prior = await findPriorMovement(tx, actor);
    const expected = { accountId, materialId: null, direction: 'in', quantity: null, amount, movementDate: issueDate, sourceType: 'cash_advance', sourceId: actor.entityId };
    if (assertPriorMovement(prior, actor, expected)) return Object.freeze({ status: 'applied', duplicate: true, movementId: actor.entityId, entityVersion: 1 });
    await lockTreasury(tx);
    const account = await lockCustodyAccount(tx, accountId, ['cash']);
    const available = await treasuryBalance(tx);
    if (available < amount) throw new DomainError('TREASURY_INSUFFICIENT', 409, 'رصيد الخزنة ما يغطيش سلفة العهدة.');
    const periodId = await openPeriod(tx, issueDate);
    const cashAccount = await mappedAccount(tx, 'treasury_cash', 'asset');
    const advanceAccount = await mappedAccount(tx, 'employee_custody_advances', 'asset');
    const occurredAt = (await tx.query("SELECT (($1::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo') AS occurred_at", [issueDate])).rows[0].occurred_at;
    await tx.query(`
      INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
      VALUES ($1,'out','cash_custody_advance',$2,'custody_movement',$3,$4,$5,$6,'posted')
    `, [randomUUID(), amount.toString(), actor.entityId, actor.operationId, occurredAt, actor.userId]);
    await insertCustodyMovement(tx, actor, { accountId, direction: 'in', amount, sourceType: 'cash_advance', sourceId: actor.entityId, occurredAt });
    await insertJournal(tx, {
      periodId, sourceType: 'cash_custody_advance', sourceId: actor.entityId, operationId: actor.operationId, actorId: actor.userId,
      description: 'Cash custody advance',
      lines: [
        { accountId: advanceAccount, debitPiasters: amount, creditPiasters: 0n },
        { accountId: cashAccount, debitPiasters: 0n, creditPiasters: amount }
      ]
    });
    await recordAudit(tx, actor, 'custody.cash.advance', 'custody_movement', actor.entityId, { custodyAccountId: accountId, amountPiasters: amount.toString(), issueDate });
    return Object.freeze({ status: 'applied', duplicate: false, movementId: actor.entityId, entityVersion: 1 });
  });
}

export async function returnCashCustody(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  const accountId = validateUuid(request?.custodyAccountId, 'custodyAccountId');
  const amount = parseMoney(request?.amountPiasters, 'amountPiasters');
  const returnDate = validateDate(request?.returnDate, 'returnDate');
  return db.transaction(async (tx) => {
    const prior = await findPriorMovement(tx, actor);
    const expected = { accountId, materialId: null, direction: 'out', quantity: null, amount, movementDate: returnDate, sourceType: 'cash_return', sourceId: actor.entityId };
    if (assertPriorMovement(prior, actor, expected)) return Object.freeze({ status: 'applied', duplicate: true, movementId: actor.entityId, entityVersion: 1 });
    await lockTreasury(tx);
    const account = await lockCustodyAccount(tx, accountId, ['cash']);
    const balance = await cashCustodyBalance(tx, account.id);
    if (amount > balance) throw new DomainError('CUSTODY_CASH_INSUFFICIENT', 409, 'المبلغ المرتجع أكبر من باقي العهدة النقدية.');
    const periodId = await openPeriod(tx, returnDate);
    const cashAccount = await mappedAccount(tx, 'treasury_cash', 'asset');
    const advanceAccount = await mappedAccount(tx, 'employee_custody_advances', 'asset');
    const occurredAt = (await tx.query("SELECT (($1::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo') AS occurred_at", [returnDate])).rows[0].occurred_at;
    await tx.query(`
      INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
      VALUES ($1,'in','cash_custody_return',$2,'custody_movement',$3,$4,$5,$6,'posted')
    `, [randomUUID(), amount.toString(), actor.entityId, actor.operationId, occurredAt, actor.userId]);
    await insertCustodyMovement(tx, actor, { accountId, direction: 'out', amount, sourceType: 'cash_return', sourceId: actor.entityId, occurredAt });
    await insertJournal(tx, {
      periodId, sourceType: 'cash_custody_return', sourceId: actor.entityId, operationId: actor.operationId, actorId: actor.userId,
      description: 'Cash custody return',
      lines: [
        { accountId: cashAccount, debitPiasters: amount, creditPiasters: 0n },
        { accountId: advanceAccount, debitPiasters: 0n, creditPiasters: amount }
      ]
    });
    await recordAudit(tx, actor, 'custody.cash.return', 'custody_movement', actor.entityId, { custodyAccountId: accountId, amountPiasters: amount.toString(), returnDate });
    return Object.freeze({ status: 'applied', duplicate: false, movementId: actor.entityId, entityVersion: 1 });
  });
}

function normalizePurchase(request) {
  if (!request || !Array.isArray(request.lines) || request.lines.length < 1 || request.lines.length > 50) {
    throw new DomainError('INVENTORY_PURCHASE_INVALID', 400, 'المشتريات لازم تحتوي من بند واحد إلى خمسين بندًا.');
  }
  const paidFrom = request.paidFrom;
  if (!['treasury', 'custody'].includes(paidFrom)) throw new DomainError('INVENTORY_PURCHASE_SOURCE_INVALID', 400, 'مصدر الشراء لازم يكون الخزنة أو العهدة النقدية.');
  const custodyAccountId = validateUuid(request.custodyAccountId, 'custodyAccountId', { required: paidFrom === 'custody' });
  if (paidFrom === 'treasury' && request.custodyAccountId != null) throw new DomainError('INVENTORY_PURCHASE_SOURCE_INVALID', 400, 'شراء الخزنة ما يحتاجش حساب عهدة.');
  const lines = request.lines.map((line, index) => {
    const materialId = validateUuid(line?.materialId, `lines.${index}.materialId`);
    const unit = validateText(line?.unit, `lines.${index}.unit`, { required: true, max: 32 });
    const quantity = parseQuantity(line?.quantity, `lines.${index}.quantity`);
    const unitCostPiasters = parseMoney(line?.unitCostPiasters, `lines.${index}.unitCostPiasters`, { allowZero: true });
    const lineValueNumerator = quantity * unitCostPiasters;
    if (lineValueNumerator % QTY_SCALE !== 0n) {
      throw new DomainError('INVENTORY_LINE_VALUE_PRECISION', 400, 'قيمة بند الشراء لازم تطلع عددًا صحيحًا من القروش.', { fieldNames: [`lines.${index}.unitCostPiasters`] });
    }
    return { materialId, unit, quantity, unitCostPiasters, totalPiasters: lineValueNumerator / QTY_SCALE };
  });
  if (new Set(lines.map((line) => line.materialId)).size !== lines.length) {
    throw new DomainError('INVENTORY_PURCHASE_DUPLICATE_MATERIAL', 400, 'اجمع الخامة في بند واحد داخل الشراء.');
  }
  const totalPiasters = lines.reduce((sum, line) => sum + line.totalPiasters, 0n);
  if (totalPiasters < 1n || totalPiasters > MAX_BIGINT) throw new DomainError('INVENTORY_PURCHASE_TOTAL_INVALID', 400, 'إجمالي الشراء لازم يكون موجبًا وضمن حد القروش.');
  const purchaseDate = validateDate(request.purchaseDate, 'purchaseDate');
  const supplierName = validateText(request.supplierName, 'supplierName', { max: 160 });
  const warehouseId = validateUuid(request.warehouseId, 'warehouseId');
  const order = {
    maintenanceOrderId: validateUuid(request.maintenanceOrderId, 'maintenanceOrderId', { required: false }),
    workshopOrderId: validateUuid(request.workshopOrderId, 'workshopOrderId', { required: false })
  };
  if (order.maintenanceOrderId && order.workshopOrderId) throw new DomainError('INVENTORY_ORDER_INVALID', 400, 'اربط الشراء بأمر صيانة أو أمر ورشة واحد فقط.');
  return { paidFrom, custodyAccountId, lines, totalPiasters, purchaseDate, supplierName, warehouseId, order };
}

async function matchPriorPurchase(tx, actor, normalized) {
  const prior = (await tx.query(`
    SELECT id, total_piasters::text AS total_piasters, paid_from, custody_account_id, maintenance_order_id, workshop_order_id,
           supplier_name, status, purchased_at::date::text AS purchase_date, warehouse_id
    FROM purchases WHERE operation_id=$1
  `, [actor.operationId])).rows[0];
  if (!prior) return null;
  const priorLines = (await tx.query(`
    SELECT material_id, quantity::text AS quantity, unit, unit_cost_piasters::text AS unit_cost_piasters
    FROM purchase_lines WHERE purchase_id=$1 ORDER BY display_position
  `, [prior.id])).rows;
  const sameLines = priorLines.length === normalized.lines.length && priorLines.every((row, index) => {
    const line = normalized.lines[index];
    return row.material_id === line.materialId && parseSignedQuantity(row.quantity) === line.quantity
      && row.unit === line.unit && BigInt(row.unit_cost_piasters) === line.unitCostPiasters;
  });
  if (prior.id !== actor.entityId || BigInt(prior.total_piasters) !== normalized.totalPiasters || prior.paid_from !== normalized.paidFrom
      || prior.custody_account_id !== normalized.custodyAccountId || prior.maintenance_order_id !== normalized.order.maintenanceOrderId
      || prior.workshop_order_id !== normalized.order.workshopOrderId || prior.supplier_name !== normalized.supplierName
      || prior.purchase_date !== normalized.purchaseDate || prior.warehouse_id !== normalized.warehouseId || !sameLines) {
    throw new DomainError('INVENTORY_OPERATION_ID_REUSED', 409, 'معرّف الشراء مستخدم بتفاصيل مختلفة.');
  }
  return prior;
}

async function setLastActualPrice(tx, materialId, unit, pricePiasters, approvedBy) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_material_price:${materialId}`]);
  const now = (await tx.query('SELECT clock_timestamp() AS effective_from')).rows[0].effective_from;
  const prices = await tx.query(`
    SELECT id, effective_from FROM material_prices
    WHERE material_id=$1 AND price_kind='actual' ORDER BY effective_from FOR UPDATE
  `, [materialId]);
  const previous = [...prices.rows].reverse().find((row) => new Date(row.effective_from).getTime() < new Date(now).getTime());
  const next = prices.rows.find((row) => new Date(row.effective_from).getTime() > new Date(now).getTime());
  if (previous) await tx.query('UPDATE material_prices SET effective_to=$2 WHERE id=$1', [previous.id, now]);
  await tx.query(`
    INSERT INTO material_prices (id, material_id, price_kind, price_piasters, unit, effective_from, effective_to, approved_by, operation_id)
    VALUES ($1,$2,'actual',$3,$4,$5,$6,$7,$8)
  `, [randomUUID(), materialId, pricePiasters.toString(), unit, now, next?.effective_from ?? null, approvedBy, randomUUID()]);
}

export async function setReferenceMaterialPrice(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  const materialId = validateUuid(request?.materialId, 'materialId');
  const unit = validateText(request?.unit, 'unit', { required: true, max: 32 });
  const pricePiasters = parseMoney(request?.pricePiasters, 'pricePiasters', { allowZero: true });
  const reason = validateText(request?.reason, 'reason', { required: true, max: 500 });
  return db.transaction(async (tx) => {
    const material = await validateMaterial(tx, materialId, unit);
    const prior = (await tx.query(`
      SELECT id, material_id, price_piasters::text AS price_piasters, unit
      FROM material_prices WHERE operation_id=$1 AND price_kind='reference'
    `, [actor.operationId])).rows[0];
    if (prior) {
      const priorReason = (await tx.query("SELECT after_data->>'reason' AS reason FROM audit_log WHERE operation_id=$1 AND action='inventory.reference_price.set'", [actor.operationId])).rows[0]?.reason;
      if (prior.id !== actor.entityId || prior.material_id !== materialId || BigInt(prior.price_piasters) !== pricePiasters
          || prior.unit !== unit || priorReason !== reason) {
        throw new DomainError('INVENTORY_OPERATION_ID_REUSED', 409, 'معرّف تحديث السعر مستخدم بتفاصيل مختلفة.');
      }
      return Object.freeze({ status: 'applied', duplicate: true, materialId, pricePiasters: prior.price_piasters, entityVersion: 1 });
    }
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_material_reference_price:${materialId}`]);
    const now = (await tx.query('SELECT clock_timestamp() AS effective_from')).rows[0].effective_from;
    const activePrices = await tx.query(`
      SELECT id FROM material_prices WHERE material_id=$1 AND price_kind='reference' AND effective_to IS NULL FOR UPDATE
    `, [materialId]);
    for (const row of activePrices.rows) await tx.query('UPDATE material_prices SET effective_to=$2 WHERE id=$1', [row.id, now]);
    await tx.query(`
      INSERT INTO material_prices (id, material_id, price_kind, price_piasters, unit, effective_from, effective_to, approved_by, operation_id)
      VALUES ($1,$2,'reference',$3,$4,$5,NULL,$6,$7)
    `, [actor.entityId, materialId, pricePiasters.toString(), unit, now, actor.userId, actor.operationId]);
    await recordAudit(tx, actor, 'inventory.reference_price.set', 'material_price', actor.entityId, {
      materialId, materialCode: material.code, pricePiasters: pricePiasters.toString(), unit, reason
    });
    return Object.freeze({ status: 'applied', duplicate: false, materialId, pricePiasters: pricePiasters.toString(), entityVersion: 1 });
  });
}

export async function createInventoryPurchase(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  const normalized = normalizePurchase(request);
  return db.transaction(async (tx) => {
    const prior = await matchPriorPurchase(tx, actor, normalized);
    if (prior) return Object.freeze({ status: 'applied', duplicate: true, purchaseId: prior.id, totalPiasters: prior.total_piasters, entityVersion: 1 });
    if (normalized.paidFrom === 'treasury') await lockTreasury(tx);
    await validateWarehouse(tx, normalized.warehouseId, 'maintenance_stock');
    const order = await validateOrder(tx, normalized.order);
    for (const line of [...normalized.lines].sort((left, right) => left.materialId.localeCompare(right.materialId))) {
      await lockStock(tx, normalized.warehouseId, line.materialId);
    }
    for (const line of normalized.lines) await validateMaterial(tx, line.materialId, line.unit);

    let custody = null;
    if (normalized.paidFrom === 'custody') {
      custody = await lockCustodyAccount(tx, normalized.custodyAccountId, ['cash']);
      if (await cashCustodyBalance(tx, custody.id) < normalized.totalPiasters) {
        throw new DomainError('CUSTODY_CASH_INSUFFICIENT', 409, 'باقي العهدة النقدية ما يغطيش قيمة الشراء.');
      }
    } else if (await treasuryBalance(tx) < normalized.totalPiasters) {
      throw new DomainError('TREASURY_INSUFFICIENT', 409, 'رصيد الخزنة ما يغطيش قيمة شراء المخزون.');
    }

    const periodId = await openPeriod(tx, normalized.purchaseDate);
    const inventoryAccount = await mappedAccount(tx, 'inventory_materials', 'asset');
    const fundingAccount = normalized.paidFrom === 'treasury'
      ? await mappedAccount(tx, 'treasury_cash', 'asset')
      : await mappedAccount(tx, 'employee_custody_advances', 'asset');
    const occurredAt = (await tx.query("SELECT (($1::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo') AS occurred_at", [normalized.purchaseDate])).rows[0].occurred_at;
    await tx.query(`
    INSERT INTO purchases (id, supplier_name, purchased_at, total_piasters, payment_method, warehouse_id, paid_from, custody_account_id,
        maintenance_order_id, workshop_order_id, status, operation_id, created_by, created_at)
      VALUES ($1,$2,$3,$4,'cash',$5,$6,$7,$8,$9,'received',$10,$11,NOW())
    `, [actor.entityId, normalized.supplierName, occurredAt, normalized.totalPiasters.toString(), normalized.warehouseId, normalized.paidFrom,
      normalized.custodyAccountId, order.maintenanceOrderId, order.workshopOrderId, actor.operationId, actor.userId]);
    const receiptId = randomUUID();
    await tx.query(`
      INSERT INTO goods_receipts (id, purchase_id, warehouse_id, received_at, received_by, operation_id, status)
      VALUES ($1,$2,$3,$4,$5,$6,'posted')
    `, [receiptId, actor.entityId, normalized.warehouseId, occurredAt, actor.userId, actor.operationId]);
    for (const [index, line] of normalized.lines.entries()) {
      await tx.query(`
        INSERT INTO purchase_lines (id, purchase_id, material_id, quantity, unit, unit_cost_piasters, display_position)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
      `, [randomUUID(), actor.entityId, line.materialId, formatQuantity(line.quantity), line.unit, line.unitCostPiasters.toString(), index]);
      await insertStockMovement(tx, actor, {
        materialId: line.materialId, warehouseId: normalized.warehouseId, movementKind: 'purchase', quantityDelta: line.quantity,
        amount: line.totalPiasters, sourceType: 'purchase', sourceId: actor.entityId, occurredAt
      });
      await setLastActualPrice(tx, line.materialId, line.unit, line.unitCostPiasters, actor.userId);
    }
    if (normalized.paidFrom === 'custody') {
      await insertCustodyMovement(tx, actor, {
        accountId: custody.id, direction: 'out', amount: normalized.totalPiasters, sourceType: 'inventory_purchase',
        sourceId: actor.entityId, order, occurredAt
      });
    } else {
      await tx.query(`
        INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
        VALUES ($1,'out','inventory_purchase',$2,'purchase',$3,$4,$5,$6,'posted')
      `, [randomUUID(), normalized.totalPiasters.toString(), actor.entityId, actor.operationId, occurredAt, actor.userId]);
    }
    await insertJournal(tx, {
      periodId, sourceType: 'inventory_purchase', sourceId: actor.entityId, operationId: actor.operationId,
      actorId: actor.userId, description: 'Inventory purchase',
      lines: [
        { accountId: inventoryAccount, debitPiasters: normalized.totalPiasters, creditPiasters: 0n },
        { accountId: fundingAccount, debitPiasters: 0n, creditPiasters: normalized.totalPiasters }
      ]
    });
    await recordAudit(tx, actor, 'inventory.purchase.create', 'purchase', actor.entityId, {
      totalPiasters: normalized.totalPiasters.toString(), paidFrom: normalized.paidFrom, custodyAccountId: normalized.custodyAccountId,
      lineCount: normalized.lines.length, warehouseId: normalized.warehouseId, orderId: order.orderId
    });
    return Object.freeze({ status: 'applied', duplicate: false, purchaseId: actor.entityId, receiptId, totalPiasters: normalized.totalPiasters.toString(), entityVersion: 1 });
  });
}

function normalizeMaterialMovement(request, { orderRequired = false } = {}) {
  const custodyAccountId = validateUuid(request?.custodyAccountId, 'custodyAccountId');
  const materialId = validateUuid(request?.materialId, 'materialId');
  const quantity = parseQuantity(request?.quantity);
  const movementDate = validateDate(request?.movementDate, 'movementDate');
  const warehouseId = validateUuid(request?.warehouseId, 'warehouseId', { required: false });
  const order = {
    maintenanceOrderId: validateUuid(request?.maintenanceOrderId, 'maintenanceOrderId', { required: false }),
    workshopOrderId: validateUuid(request?.workshopOrderId, 'workshopOrderId', { required: false })
  };
  if (order.maintenanceOrderId && order.workshopOrderId) throw new DomainError('INVENTORY_ORDER_INVALID', 400, 'اربط الحركة بأمر صيانة أو أمر ورشة واحد فقط.');
  if (orderRequired && !order.maintenanceOrderId && !order.workshopOrderId) throw new DomainError('INVENTORY_ORDER_REQUIRED', 400, 'استهلاك الخامة لازم يرتبط بأمر صيانة أو أمر ورشة.');
  const costCenterId = validateUuid(request?.costCenterId, 'costCenterId', { required: false });
  if (orderRequired && !costCenterId) throw new DomainError('COST_CENTER_REQUIRED', 400, 'استهلاك الخامة لازم يرتبط بمركز تكلفة.');
  return { custodyAccountId, materialId, quantity, movementDate, warehouseId, order, costCenterId };
}

async function ensureCustodyMatchesWarehouse(tx, account, materialId) {
  const custody = await custodyPosition(tx, account.id, materialId);
  const stock = await stockPosition(tx, account.warehouse_id, materialId);
  if (custody.unvalued || stock.unvalued || custody.quantity !== stock.quantity || custody.valuePiasters !== stock.valuePiasters) {
    throw new DomainError('CUSTODY_STOCK_RECONCILIATION_REQUIRED', 409, 'دفتر العهدة ومخزن الموظف مش متطابقين؛ راجع الحركات قبل التعديل.');
  }
  return custody;
}

export async function issueMaterialCustody(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  const data = normalizeMaterialMovement(request);
  if (!data.warehouseId) throw new DomainError('INVENTORY_WAREHOUSE_INVALID', 400, 'مخزن الصيانة مطلوب للصرف.');
  return db.transaction(async (tx) => {
    const prior = await findPriorMovement(tx, actor);
    const source = eventSource(data.order.maintenanceOrderId ?? data.order.workshopOrderId, actor.entityId);
    const expected = { accountId: data.custodyAccountId, materialId: data.materialId, direction: 'in', quantity: data.quantity, amount: null, movementDate: data.movementDate, sourceType: 'warehouse_issue', sourceId: source.sourceId };
    if (assertPriorMovement(prior, actor, expected)) return Object.freeze({ status: 'applied', duplicate: true, movementId: actor.entityId, entityVersion: 1 });
    await lockStock(tx, data.warehouseId, data.materialId);
    await lockStock(tx, 'custody:' + data.custodyAccountId, data.materialId);
    const order = await validateOrder(tx, data.order);
    await validateWarehouse(tx, data.warehouseId, 'maintenance_stock');
    await validateMaterial(tx, data.materialId);
    const account = await lockCustodyAccount(tx, data.custodyAccountId, ['material', 'tool']);
    await validateWarehouse(tx, account.warehouse_id, 'custody');
    const central = await stockPosition(tx, data.warehouseId, data.materialId);
    if (central.unvalued) throw new DomainError('INVENTORY_VALUATION_REQUIRED', 409, 'في حركات مخزون بلا تقييم؛ راجعها قبل الصرف.');
    if (central.quantity <= 0n || central.valuePiasters < 0n) throw new DomainError('INVENTORY_BALANCE_INVALID', 409, 'رصيد المخزن محتاج مراجعة.');
    const reservations = await tx.query(`
      SELECT COALESCE(SUM(quantity),0)::text AS quantity FROM reservations
      WHERE material_id=$1 AND warehouse_id=$2 AND status='active'
    `, [data.materialId, data.warehouseId]);
    const reserved = parseSignedQuantity(reservations.rows[0].quantity);
    if (central.quantity - reserved < data.quantity) throw new DomainError('INVENTORY_STOCK_INSUFFICIENT', 409, 'الرصيد المتاح بعد الحجوزات ما يكفيش للصرف.');
    await ensureCustodyMatchesWarehouse(tx, account, data.materialId);
    const amount = roundValue(central.valuePiasters, data.quantity, central.quantity);
    const occurredAt = (await tx.query("SELECT (($1::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo') AS occurred_at", [data.movementDate])).rows[0].occurred_at;
    await insertStockMovement(tx, actor, {
      materialId: data.materialId, warehouseId: data.warehouseId, movementKind: 'issue', quantityDelta: -data.quantity,
      amount, sourceType: 'custody_movement', sourceId: actor.entityId, occurredAt
    });
    await insertStockMovement(tx, actor, {
      materialId: data.materialId, warehouseId: account.warehouse_id, movementKind: 'transfer', quantityDelta: data.quantity,
      amount, sourceType: 'custody_movement', sourceId: actor.entityId, occurredAt
    });
    await insertCustodyMovement(tx, actor, {
      accountId: account.id, materialId: data.materialId, direction: 'in', quantity: data.quantity, amount, order,
      sourceType: 'warehouse_issue', sourceId: source.sourceId, occurredAt
    });
    await recordAudit(tx, actor, 'custody.material.issue', 'custody_movement', actor.entityId, {
      custodyAccountId: account.id, materialId: data.materialId, quantity: formatQuantity(data.quantity), amountPiasters: amount.toString(), sourceId: source.sourceId
    });
    return Object.freeze({ status: 'applied', duplicate: false, movementId: actor.entityId, quantity: formatQuantity(data.quantity), amountPiasters: amount.toString(), entityVersion: 1 });
  });
}

export async function consumeMaterialCustody(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  const data = normalizeMaterialMovement(request, { orderRequired: true });
  return db.transaction(async (tx) => {
    const prior = await findPriorMovement(tx, actor);
    const orderId = data.order.maintenanceOrderId ?? data.order.workshopOrderId;
    const sourceType = data.order.maintenanceOrderId ? 'maintenance_use' : 'workshop_use';
    const expected = { accountId: data.custodyAccountId, materialId: data.materialId, direction: 'out', quantity: data.quantity, amount: null, movementDate: data.movementDate, sourceType, sourceId: orderId };
    if (assertPriorMovement(prior, actor, expected)) return Object.freeze({ status: 'applied', duplicate: true, movementId: actor.entityId, entityVersion: 1 });
    await lockStock(tx, 'custody:' + data.custodyAccountId, data.materialId);
    const order = await validateOrder(tx, data.order, { required: true });
    const account = await lockCustodyAccount(tx, data.custodyAccountId, ['material']);
    await validateMaterial(tx, data.materialId);
    const position = await ensureCustodyMatchesWarehouse(tx, account, data.materialId);
    if (position.quantity < data.quantity) throw new DomainError('CUSTODY_MATERIAL_INSUFFICIENT', 409, 'الكمية المطلوبة أكبر من رصيد المواد في العهدة.');
    if (position.valuePiasters < 0n) throw new DomainError('INVENTORY_BALANCE_INVALID', 409, 'قيمة المواد في العهدة محتاجة مراجعة.');
    const amount = roundValue(position.valuePiasters, data.quantity, position.quantity);
    const periodId = await openPeriod(tx, data.movementDate);
    const inventoryAccount = await mappedAccount(tx, 'inventory_materials', 'asset');
    const journalSourceType = data.order.maintenanceOrderId ? 'maintenance_material_consumption' : 'workshop_material_consumption';
    const expenseAccount = await mappedAccount(tx, journalSourceType, 'expense');
    const costCenterId = await validateCostCenter(tx, data.costCenterId);
    const occurredAt = (await tx.query("SELECT (($1::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo') AS occurred_at", [data.movementDate])).rows[0].occurred_at;
    await insertStockMovement(tx, actor, {
      materialId: data.materialId, warehouseId: account.warehouse_id, movementKind: 'consumption', quantityDelta: -data.quantity,
      amount, sourceType, sourceId: orderId, occurredAt
    });
    await insertCustodyMovement(tx, actor, {
      accountId: account.id, materialId: data.materialId, direction: 'out', quantity: data.quantity, amount, order,
      sourceType, sourceId: orderId, occurredAt
    });
    if (amount > 0n) {
      await insertJournal(tx, {
        periodId, sourceType: journalSourceType, sourceId: orderId, operationId: actor.operationId, actorId: actor.userId,
        description: 'Material consumption',
        lines: [
          { accountId: expenseAccount, costCenterId, debitPiasters: amount, creditPiasters: 0n },
          { accountId: inventoryAccount, debitPiasters: 0n, creditPiasters: amount }
        ]
      });
    }
    await recordAudit(tx, actor, 'custody.material.consume', 'custody_movement', actor.entityId, {
      custodyAccountId: account.id, materialId: data.materialId, quantity: formatQuantity(data.quantity), amountPiasters: amount.toString(), orderId
    });
    return Object.freeze({ status: 'applied', duplicate: false, movementId: actor.entityId, quantity: formatQuantity(data.quantity), amountPiasters: amount.toString(), entityVersion: 1 });
  });
}

export async function returnMaterialCustody(db, actor, request) {
  requireAdmin(actor);
  requireAdapter(db);
  const data = normalizeMaterialMovement(request);
  if (!data.warehouseId) throw new DomainError('INVENTORY_WAREHOUSE_INVALID', 400, 'مخزن الصيانة مطلوب لإرجاع المواد.');
  return db.transaction(async (tx) => {
    const prior = await findPriorMovement(tx, actor);
    const source = eventSource(data.order.maintenanceOrderId ?? data.order.workshopOrderId, actor.entityId);
    const expected = { accountId: data.custodyAccountId, materialId: data.materialId, direction: 'out', quantity: data.quantity, amount: null, movementDate: data.movementDate, sourceType: 'warehouse_return', sourceId: source.sourceId };
    if (assertPriorMovement(prior, actor, expected)) return Object.freeze({ status: 'applied', duplicate: true, movementId: actor.entityId, entityVersion: 1 });
    await lockStock(tx, data.warehouseId, data.materialId);
    await lockStock(tx, 'custody:' + data.custodyAccountId, data.materialId);
    const order = await validateOrder(tx, data.order);
    await validateWarehouse(tx, data.warehouseId, 'maintenance_stock');
    await validateMaterial(tx, data.materialId);
    const account = await lockCustodyAccount(tx, data.custodyAccountId, ['material', 'tool']);
    await validateWarehouse(tx, account.warehouse_id, 'custody');
    const position = await ensureCustodyMatchesWarehouse(tx, account, data.materialId);
    if (position.quantity < data.quantity) throw new DomainError('CUSTODY_MATERIAL_INSUFFICIENT', 409, 'الكمية المرتجعة أكبر من رصيد المواد في العهدة.');
    const central = await stockPosition(tx, data.warehouseId, data.materialId);
    if (central.unvalued) throw new DomainError('INVENTORY_VALUATION_REQUIRED', 409, 'في حركات مخزون بلا تقييم؛ راجعها قبل الإرجاع.');
    if (central.quantity < 0n || central.valuePiasters < 0n) throw new DomainError('INVENTORY_BALANCE_INVALID', 409, 'رصيد المخزن محتاج مراجعة قبل الإرجاع.');
    const amount = roundValue(position.valuePiasters, data.quantity, position.quantity);
    const occurredAt = (await tx.query("SELECT (($1::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo') AS occurred_at", [data.movementDate])).rows[0].occurred_at;
    await insertStockMovement(tx, actor, {
      materialId: data.materialId, warehouseId: account.warehouse_id, movementKind: 'return', quantityDelta: -data.quantity,
      amount, sourceType: 'custody_movement', sourceId: actor.entityId, occurredAt
    });
    await insertStockMovement(tx, actor, {
      materialId: data.materialId, warehouseId: data.warehouseId, movementKind: 'return', quantityDelta: data.quantity,
      amount, sourceType: 'custody_movement', sourceId: actor.entityId, occurredAt
    });
    await insertCustodyMovement(tx, actor, {
      accountId: account.id, materialId: data.materialId, direction: 'out', quantity: data.quantity, amount, order,
      sourceType: 'warehouse_return', sourceId: source.sourceId, occurredAt
    });
    await recordAudit(tx, actor, 'custody.material.return', 'custody_movement', actor.entityId, {
      custodyAccountId: account.id, materialId: data.materialId, quantity: formatQuantity(data.quantity), amountPiasters: amount.toString(), sourceId: source.sourceId
    });
    return Object.freeze({ status: 'applied', duplicate: false, movementId: actor.entityId, quantity: formatQuantity(data.quantity), amountPiasters: amount.toString(), entityVersion: 1 });
  });
}
