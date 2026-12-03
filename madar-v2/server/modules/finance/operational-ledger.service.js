import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import { HttpError, allowOnlyKeys, nonNegativeInteger, optionalText, positiveId, requireObject } from '../http.js';
import { postJournalEntry } from './ledger.service.js';

const SETTING_KEY = 'operational_ledger_enabled';
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

export const OPERATIONAL_LEDGER_EVENTS = Object.freeze([
  {
    key: 'supplier_invoice',
    label: 'إثبات فاتورة المورد',
    lines: [
      { key: 'inventory', side: 'debit', amount: 'amountCents', label: 'مخزون المواد' },
      { key: 'supplier_payables', side: 'credit', amount: 'amountCents', label: 'دائنون الموردين' },
    ],
  },
  {
    key: 'supplier_payment',
    label: 'سداد المورد',
    lines: [
      { key: 'supplier_payables', side: 'debit', amount: 'amountCents', label: 'دائنون الموردين' },
      { key: 'treasury_cash', side: 'credit', amount: 'amountCents', label: 'نقدية الخزينة' },
    ],
  },
  {
    key: 'salary_advance',
    label: 'صرف سلفة راتب',
    lines: [
      { key: 'employee_advances', side: 'debit', amount: 'amountCents', label: 'سلف الموظفين' },
      { key: 'treasury_cash', side: 'credit', amount: 'amountCents', label: 'نقدية الخزينة' },
    ],
  },
  {
    key: 'payroll_accrual',
    label: 'استحقاق الرواتب',
    lines: [
      { key: 'payroll_expense', side: 'debit', amount: 'grossCents', label: 'مصروف الرواتب الإجمالي' },
      { key: 'payroll_payable', side: 'credit', amount: 'netCents', label: 'رواتب مستحقة' },
      { key: 'employee_advances', side: 'credit', amount: 'advancesCents', label: 'تسوية السلف' },
      { key: 'payroll_deductions', side: 'credit', amount: 'deductionsCents', label: 'تسويات الاستقطاعات' },
    ],
  },
  {
    key: 'payroll_disbursement',
    label: 'صرف الرواتب',
    lines: [
      { key: 'payroll_payable', side: 'debit', amount: 'amountCents', label: 'رواتب مستحقة' },
      { key: 'treasury_cash', side: 'credit', amount: 'amountCents', label: 'نقدية الخزينة' },
    ],
  },
  {
    key: 'material_to_wip',
    label: 'صرف خامة إلى التشغيل',
    lines: [
      { key: 'work_in_progress', side: 'debit', amount: 'amountCents', label: 'إنتاج تحت التشغيل' },
      { key: 'inventory', side: 'credit', amount: 'amountCents', label: 'مخزون المواد' },
    ],
  },
  {
    key: 'material_return_from_wip',
    label: 'إرجاع خامة من التشغيل',
    lines: [
      { key: 'inventory', side: 'debit', amount: 'amountCents', label: 'مخزون المواد' },
      { key: 'work_in_progress', side: 'credit', amount: 'amountCents', label: 'إنتاج تحت التشغيل' },
    ],
  },
  {
    key: 'production_cost_release',
    label: 'ترحيل تكلفة خامات أمر التشغيل',
    lines: [
      { key: 'cost_of_goods_sold', side: 'debit', amount: 'amountCents', label: 'تكلفة المبيعات' },
      { key: 'work_in_progress', side: 'credit', amount: 'amountCents', label: 'إنتاج تحت التشغيل' },
    ],
  },
]);

function assertDate(value, label = 'effectiveFrom') {
  const match = typeof value === 'string' ? DATE_PATTERN.exec(value) : null;
  if (!match) throw new HttpError(400, label + ' must use YYYY-MM-DD.');
  const [, year, month, day] = match;
  const parsed = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (parsed.getUTCFullYear() !== Number(year)
      || parsed.getUTCMonth() !== Number(month) - 1
      || parsed.getUTCDate() !== Number(day)) {
    throw new HttpError(400, label + ' must be a real calendar date.');
  }
  return value;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function eventDefinition(eventKey) {
  const event = OPERATIONAL_LEDGER_EVENTS.find((item) => item.key === eventKey);
  if (!event) throw new HttpError(404, 'Operational ledger event was not found.');
  return event;
}

function lineDefinition(eventKey, lineKey) {
  const event = eventDefinition(eventKey);
  const line = event.lines.find((item) => item.key === lineKey);
  if (!line) throw new HttpError(404, 'Operational ledger mapping line was not found.');
  return { event, line };
}

function establishedAccountMapping(database, lineKey) {
  return database.prepare(`
    SELECT mapping.account_id, mapping.approved, account.active
    FROM account_mappings mapping
    LEFT JOIN accounts account ON account.id = mapping.account_id
    WHERE mapping.mapping_key = ?
  `).get(lineKey);
}

function readMapping(database, eventKey, lineKey, effectiveDate) {
  const row = database.prepare(`
    SELECT mapping.id, mapping.account_id, mapping.effective_from,
      mapping.approval_source, mapping.approved,
      account.code AS account_code, account.name AS account_name, account.active AS account_active
    FROM ledger_event_account_mappings mapping
    LEFT JOIN accounts account ON account.id = mapping.account_id
    WHERE mapping.event_key = ? AND mapping.line_key = ? AND mapping.effective_from <= ?
    ORDER BY mapping.effective_from DESC, mapping.id DESC
    LIMIT 1
  `).get(eventKey, lineKey, effectiveDate);
  if (!row) return null;
  const established = lineKey === 'treasury_cash' ? establishedAccountMapping(database, lineKey) : null;
  const establishedAligned = !established
    || (established.approved === 1 && established.active === 1
      && Number(established.account_id) === Number(row.account_id));
  return {
    id: Number(row.id),
    accountId: row.account_id === null ? null : Number(row.account_id),
    accountCode: row.account_code ?? null,
    accountName: row.account_name ?? null,
    effectiveFrom: row.effective_from,
    approvalSource: row.approval_source ?? null,
    approved: row.approved === 1 && row.account_active === 1
      && Boolean(row.approval_source?.trim()) && establishedAligned,
  };
}

function resolveMapping(database, eventKey, line, effectiveDate) {
  const mapping = readMapping(database, eventKey, line.key, effectiveDate);
  if (!mapping?.approved) {
    throw new HttpError(409,
      'Ledger mapping for ' + eventKey + '/' + line.key + ' is missing or unapproved.',
      { apiCode: 'LEDGER_ACCOUNT_NOT_CONFIGURED', details: { eventKey, lineKey: line.key } });
  }
  return mapping;
}

export function isOperationalLedgerEnabled(database = db) {
  const row = database.prepare('SELECT value FROM settings WHERE key = ?').get(SETTING_KEY);
  return row?.value === '1';
}

export function listOperationalLedgerConfiguration(database = db, effectiveDate = today()) {
  const date = assertDate(effectiveDate, 'effectiveDate');
  const mappings = OPERATIONAL_LEDGER_EVENTS.flatMap((event) => event.lines.map((line) => {
    const current = readMapping(database, event.key, line.key, date);
    return {
      eventKey: event.key,
      eventLabel: event.label,
      lineKey: line.key,
      lineLabel: line.label,
      side: line.side,
      amountKey: line.amount,
      accountId: current?.accountId ?? null,
      accountCode: current?.accountCode ?? null,
      accountName: current?.accountName ?? null,
      effectiveFrom: current?.effectiveFrom ?? null,
      approvalSource: current?.approvalSource ?? null,
      status: current?.approved ? 'approved' : 'unapproved',
    };
  }));
  const accounts = database.prepare(`
    SELECT id, code, name, account_type
    FROM accounts WHERE active = 1
    ORDER BY code, id
  `).all();
  const missingMappings = mappings
    .filter((mapping) => mapping.status !== 'approved')
    .map((mapping) => ({ eventKey: mapping.eventKey, lineKey: mapping.lineKey }));
  return {
    enabled: isOperationalLedgerEnabled(database),
    effectiveDate: date,
    readyToEnable: missingMappings.length === 0,
    missingMappings,
    mappings,
    accounts,
  };
}

export function saveOperationalLedgerMapping(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['eventKey', 'lineKey', 'accountId', 'effectiveFrom', 'approvalSource']);
  const { event, line } = lineDefinition(body.eventKey, body.lineKey);
  const eventKey = event.key;
  const effectiveFrom = assertDate(body.effectiveFrom);
  const accountId = body.accountId === undefined || body.accountId === null || body.accountId === ''
    ? null
    : positiveId(body.accountId, 'accountId');
  const approvalSource = optionalText(body.approvalSource, 'approvalSource', { maxLength: 500 });
  if (accountId !== null && !database.prepare('SELECT 1 FROM accounts WHERE id = ? AND active = 1').get(accountId)) {
    throw new HttpError(400, 'accountId must reference an active chart-of-accounts entry.');
  }
  if (line.key === 'treasury_cash' && accountId !== null) {
    const established = establishedAccountMapping(database, line.key);
    if (established?.approved === 1 && established.active === 1
        && Number(established.account_id) !== accountId) {
      throw new HttpError(409, 'Operational cash events must reuse the approved treasury_cash account mapping.');
    }
  }
  const approved = accountId !== null && approvalSource ? 1 : 0;
  return database.transaction(() => {
    const previous = database.prepare(`
      SELECT id, account_id, effective_from, approval_source, approved
      FROM ledger_event_account_mappings
      WHERE event_key = ? AND line_key = ? AND effective_from = ?
    `).get(eventKey, line.key, effectiveFrom) ?? null;
    database.prepare(`
      INSERT INTO ledger_event_account_mappings
        (event_key, line_key, side, account_id, effective_from, approval_source, approved, updated_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_key, line_key, effective_from) DO UPDATE SET
        side = excluded.side,
        account_id = excluded.account_id,
        approval_source = excluded.approval_source,
        approved = excluded.approved,
        updated_by = excluded.updated_by,
        updated_at = CURRENT_TIMESTAMP
    `).run(eventKey, line.key, line.side, accountId, effectiveFrom, approvalSource ?? null, approved, actorId);
    const saved = database.prepare(`
      SELECT mapping.*, account.code AS account_code, account.name AS account_name
      FROM ledger_event_account_mappings mapping
      LEFT JOIN accounts account ON account.id = mapping.account_id
      WHERE event_key = ? AND line_key = ? AND effective_from = ?
    `).get(eventKey, line.key, effectiveFrom);
    recordAudit({
      database,
      actorId,
      action: 'operational_ledger_mapping_update',
      entityType: 'ledger_event_account_mapping',
      entityId: saved.id,
      oldValues: previous,
      newValues: {
        event_key: eventKey,
        line_key: line.key,
        side: line.side,
        account_id: accountId,
        effective_from: effectiveFrom,
        approval_source: approvalSource ?? null,
        approved,
      },
    });
    return {
      id: Number(saved.id),
      eventKey,
      lineKey: line.key,
      side: saved.side,
      accountId: saved.account_id === null ? null : Number(saved.account_id),
      accountCode: saved.account_code ?? null,
      accountName: saved.account_name ?? null,
      effectiveFrom: saved.effective_from,
      approvalSource: saved.approval_source ?? null,
      approved: saved.approved === 1,
    };
  })();
}

export function setOperationalLedgerEnabled(enabled, actorId = null, database = db) {
  if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean.');
  return database.transaction(() => {
    const before = isOperationalLedgerEnabled(database);
    if (enabled) {
      const configuration = listOperationalLedgerConfiguration(database, today());
      if (!configuration.readyToEnable) {
        throw new HttpError(409, 'Operational ledger cannot be enabled until every event mapping has an account and approval source.', {
          apiCode: 'LEDGER_MAPPINGS_INCOMPLETE',
          details: { missingMappings: configuration.missingMappings },
        });
      }
    }
    database.prepare(`
      INSERT INTO settings (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(SETTING_KEY, enabled ? '1' : '0');
    recordAudit({
      database,
      actorId,
      action: 'operational_ledger_toggle',
      entityType: 'setting',
      entityId: SETTING_KEY,
      oldValues: { enabled: before },
      newValues: { enabled },
    });
    return { enabled };
  })();
}

export function assertOperationalLedgerEventReady(eventKey, entryDate, database = db) {
  if (!isOperationalLedgerEnabled(database)) return false;
  const date = assertDate(entryDate, 'entryDate');
  const event = eventDefinition(eventKey);
  for (const line of event.lines) resolveMapping(database, event.key, line, date);
  return true;
}

export function postOperationalLedgerEvent({
  eventKey,
  sourceId,
  sourceKey,
  entryDate = today(),
  description = '',
  actorId = null,
  amounts = {},
}, database = db) {
  if (!isOperationalLedgerEnabled(database)) return null;
  const date = assertDate(entryDate, 'entryDate');
  const event = eventDefinition(eventKey);
  const resolved = event.lines.map((line) => ({
    line,
    mapping: resolveMapping(database, event.key, line, date),
  }));
  const journalLines = [];
  for (const { line, mapping } of resolved) {
    const amount = nonNegativeInteger(amounts[line.amount] ?? 0, 'amounts.' + line.amount);
    if (amount === 0) continue;
    journalLines.push({
      accountId: mapping.accountId,
      debitCents: line.side === 'debit' ? amount : 0,
      creditCents: line.side === 'credit' ? amount : 0,
      description: line.label,
    });
  }
  if (journalLines.length < 2) return null;
  return postJournalEntry({
    sourceType: event.key,
    sourceId,
    sourceKey: sourceKey ?? (event.key + ':' + String(sourceId)),
    entryDate: date,
    description: description || event.label,
    actorId,
    lines: journalLines,
  }, database);
}

function materialCostCents(orderId, database) {
  const movements = database.prepare(`
    SELECT kind, quantity, COALESCE(unit_cost_cents, 0) AS unit_cost_cents
    FROM inventory_movements
    WHERE source_type = 'workshop_order' AND source_id = ?
      AND kind IN ('issue', 'return', 'offcut_return')
    ORDER BY id
  `).all(String(orderId));
  let total = 0n;
  for (const movement of movements) {
    const quantity = Number(movement.quantity);
    const unitCost = Number(movement.unit_cost_cents);
    const lineCents = Math.round(quantity * unitCost);
    if (!Number.isSafeInteger(lineCents) || lineCents < 0) {
      throw new HttpError(409, 'Workshop material cost exceeds the safe integer-cents range.');
    }
    total += (movement.kind === 'issue' ? 1n : -1n) * BigInt(lineCents);
  }
  if (total < 0n || total > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new HttpError(409, 'Workshop material return exceeds its issued cost or safe integer-cents range.');
  }
  return Number(total);
}

export function listPendingWorkshopMaterialCost(database = db) {
  const orders = database.prepare(`
    SELECT id, order_code, status
    FROM workshop_orders
    WHERE status IN ('ready', 'delivered') AND deleted_at IS NULL
    ORDER BY updated_at DESC, id DESC
  `).all();
  return orders.map((order) => ({
    id: Number(order.id),
    orderCode: order.order_code,
    status: order.status,
    materialCostCents: materialCostCents(order.id, database),
    released: Boolean(database.prepare(`
      SELECT 1 FROM journal_entries
      WHERE source_key = ? AND source_type = 'production_cost_release'
    `).get('production_cost_release:workshop_order:' + order.id)),
  })).filter((order) => order.materialCostCents > 0 && !order.released);
}

export function releaseWorkshopMaterialCost(orderIdValue, { entryDate = today(), actorId = null } = {}, database = db) {
  const orderId = positiveId(orderIdValue, 'orderId');
  const date = assertDate(entryDate, 'entryDate');
  if (!isOperationalLedgerEnabled(database)) {
    throw new HttpError(409, 'Operational ledger is disabled until mappings are approved.', {
      apiCode: 'LEDGER_OPERATIONAL_DISABLED',
    });
  }
  return database.transaction(() => {
    const order = database.prepare(`
      SELECT id, order_code, status FROM workshop_orders
      WHERE id = ? AND deleted_at IS NULL
    `).get(orderId);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (!['ready', 'delivered'].includes(order.status)) {
      throw new HttpError(409, 'Material cost can only be released after the workshop order is ready.');
    }
    const amountCents = materialCostCents(orderId, database);
    if (amountCents < 1) throw new HttpError(409, 'Workshop order has no positive unreleased material cost.');
    const entry = postOperationalLedgerEvent({
      eventKey: 'production_cost_release',
      sourceId: orderId,
      sourceKey: 'production_cost_release:workshop_order:' + orderId,
      entryDate: date,
      description: 'ترحيل تكلفة خامات أمر التشغيل ' + order.order_code,
      actorId,
      amounts: { amountCents },
    }, database);
    if (!entry?.idempotent) {
      recordAudit({
        database,
        actorId,
        action: 'release_workshop_material_cost',
        entityType: 'workshop_order',
        entityId: orderId,
        newValues: { order_code: order.order_code, material_cost_cents: amountCents, journal_entry_id: entry.id },
      });
    }
    return entry;
  })();
}
