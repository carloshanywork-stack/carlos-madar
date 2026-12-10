import { pgExecutor, withTransaction } from '../../database/neon-executor.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, nonNegativeInteger, optionalText, positiveId, requireObject } from '../http.js';
import { OPERATIONAL_LEDGER_EVENTS } from './operational-ledger.service.js';
import { postJournalEntryNeon } from './neon-ledger.js';

/**
 * Neon PostgreSQL port of `finance/operational-ledger.service.js`.
 *
 * The event catalogue is imported from the SQLite implementation so both
 * database paths always post the same accounting events. Only the persistence
 * layer below it differs.
 */

const SETTING_KEY = 'operational_ledger_enabled';
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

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

async function establishedAccountMapping(executor, lineKey) {
  return executor.queryOne(`
    SELECT mapping.account_id, mapping.approved, account.active
    FROM account_mappings mapping
    LEFT JOIN accounts account ON account.id = mapping.account_id
    WHERE mapping.mapping_key = $1
  `, [lineKey]);
}

async function readMapping(executor, eventKey, lineKey, effectiveDate) {
  const row = await executor.queryOne(`
    SELECT mapping.id, mapping.account_id, mapping.effective_from,
      mapping.approval_source, mapping.approved,
      account.code AS account_code, account.name AS account_name, account.active AS account_active
    FROM ledger_event_account_mappings mapping
    LEFT JOIN accounts account ON account.id = mapping.account_id
    WHERE mapping.event_key = $1 AND mapping.line_key = $2 AND mapping.effective_from <= $3
    ORDER BY mapping.effective_from DESC, mapping.id DESC
    LIMIT 1
  `, [eventKey, lineKey, effectiveDate]);
  if (!row) return null;
  const established = lineKey === 'treasury_cash' ? await establishedAccountMapping(executor, lineKey) : null;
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

async function resolveMapping(executor, eventKey, line, effectiveDate) {
  const mapping = await readMapping(executor, eventKey, line.key, effectiveDate);
  if (!mapping?.approved) {
    throw new HttpError(409,
      'Ledger mapping for ' + eventKey + '/' + line.key + ' is missing or unapproved.',
      { apiCode: 'LEDGER_ACCOUNT_NOT_CONFIGURED', details: { eventKey, lineKey: line.key } });
  }
  return mapping;
}

export async function isOperationalLedgerEnabledNeon(executor = pgExecutor) {
  const row = await executor.queryOne('SELECT value FROM settings WHERE key = $1', [SETTING_KEY]);
  return row?.value === '1';
}

export async function listOperationalLedgerConfigurationNeon(executor = pgExecutor, effectiveDate = today()) {
  const date = assertDate(effectiveDate, 'effectiveDate');
  const mappings = [];
  for (const event of OPERATIONAL_LEDGER_EVENTS) {
    for (const line of event.lines) {
      const current = await readMapping(executor, event.key, line.key, date);
      mappings.push({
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
      });
    }
  }
  const accounts = await executor.query(`
    SELECT id, code, name, account_type
    FROM accounts WHERE active = 1
    ORDER BY code, id
  `);
  const missingMappings = mappings
    .filter((mapping) => mapping.status !== 'approved')
    .map((mapping) => ({ eventKey: mapping.eventKey, lineKey: mapping.lineKey }));
  return {
    enabled: await isOperationalLedgerEnabledNeon(executor),
    effectiveDate: date,
    readyToEnable: missingMappings.length === 0,
    missingMappings,
    mappings,
    accounts: accounts.map((account) => ({ ...account, id: Number(account.id) })),
  };
}

export async function saveOperationalLedgerMappingNeon(input, actorId = null, executor = pgExecutor) {
  const body = requireObject(input);
  const allowed = ['eventKey', 'lineKey', 'accountId', 'effectiveFrom', 'approvalSource'];
  const unknown = Object.keys(body).find((key) => !allowed.includes(key));
  if (unknown) throw new HttpError(400, `Unsupported field: ${unknown}.`);
  const { event, line } = lineDefinition(body.eventKey, body.lineKey);
  const eventKey = event.key;
  const effectiveFrom = assertDate(body.effectiveFrom);
  const accountId = body.accountId === undefined || body.accountId === null || body.accountId === ''
    ? null
    : positiveId(body.accountId, 'accountId');
  const approvalSource = optionalText(body.approvalSource, 'approvalSource', { maxLength: 500 });

  return withTransaction(executor, async (tx) => {
    if (accountId !== null && !await tx.queryOne('SELECT 1 AS present FROM accounts WHERE id = $1 AND active = 1', [accountId])) {
      throw new HttpError(400, 'accountId must reference an active chart-of-accounts entry.');
    }
    if (line.key === 'treasury_cash' && accountId !== null) {
      const established = await establishedAccountMapping(tx, line.key);
      if (established?.approved === 1 && established.active === 1
          && Number(established.account_id) !== accountId) {
        throw new HttpError(409, 'Operational cash events must reuse the approved treasury_cash account mapping.');
      }
    }
    const approved = accountId !== null && approvalSource ? 1 : 0;
    const previous = await tx.queryOne(`
      SELECT id, account_id, effective_from, approval_source, approved
      FROM ledger_event_account_mappings
      WHERE event_key = $1 AND line_key = $2 AND effective_from = $3
    `, [eventKey, line.key, effectiveFrom]) ?? null;
    await tx.execute(`
      INSERT INTO ledger_event_account_mappings
        (event_key, line_key, side, account_id, effective_from, approval_source, approved, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      ON CONFLICT (event_key, line_key, effective_from) DO UPDATE SET
        side = excluded.side,
        account_id = excluded.account_id,
        approval_source = excluded.approval_source,
        approved = excluded.approved,
        updated_by = excluded.updated_by,
        updated_at = NOW()
    `, [eventKey, line.key, line.side, accountId, effectiveFrom, approvalSource ?? null, approved, actorId]);
    const saved = await tx.queryOne(`
      SELECT mapping.*, account.code AS account_code, account.name AS account_name
      FROM ledger_event_account_mappings mapping
      LEFT JOIN accounts account ON account.id = mapping.account_id
      WHERE event_key = $1 AND line_key = $2 AND effective_from = $3
    `, [eventKey, line.key, effectiveFrom]);
    await recordAuditAsync({
      tx,
      actorId,
      action: 'operational_ledger_mapping_update',
      entityType: 'ledger_event_account_mapping',
      entityId: Number(saved.id),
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
  });
}

export async function setOperationalLedgerEnabledNeon(enabled, actorId = null, executor = pgExecutor) {
  if (typeof enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean.');
  return withTransaction(executor, async (tx) => {
    const before = await isOperationalLedgerEnabledNeon(tx);
    if (enabled) {
      const configuration = await listOperationalLedgerConfigurationNeon(tx, today());
      if (!configuration.readyToEnable) {
        throw new HttpError(409, 'Operational ledger cannot be enabled until every event mapping has an account and approval source.', {
          apiCode: 'LEDGER_MAPPINGS_INCOMPLETE',
          details: { missingMappings: configuration.missingMappings },
        });
      }
    }
    await tx.execute(`
      INSERT INTO settings (key, value) VALUES ($1, $2)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value
    `, [SETTING_KEY, enabled ? '1' : '0']);
    await recordAuditAsync({
      tx,
      actorId,
      action: 'operational_ledger_toggle',
      entityType: 'setting',
      entityId: SETTING_KEY,
      oldValues: { enabled: before },
      newValues: { enabled },
    });
    return { enabled };
  });
}

export async function assertOperationalLedgerEventReadyNeon(eventKey, entryDate, executor = pgExecutor) {
  if (!await isOperationalLedgerEnabledNeon(executor)) return false;
  const date = assertDate(entryDate, 'entryDate');
  const event = eventDefinition(eventKey);
  for (const line of event.lines) await resolveMapping(executor, event.key, line, date);
  return true;
}

export async function postOperationalLedgerEventNeon({
  eventKey,
  sourceId,
  sourceKey,
  entryDate = today(),
  description = '',
  actorId = null,
  amounts = {},
}, executor = pgExecutor) {
  if (!await isOperationalLedgerEnabledNeon(executor)) return null;
  const date = assertDate(entryDate, 'entryDate');
  const event = eventDefinition(eventKey);
  const resolved = [];
  for (const line of event.lines) {
    resolved.push({ line, mapping: await resolveMapping(executor, event.key, line, date) });
  }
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
  return postJournalEntryNeon({
    sourceType: event.key,
    sourceId,
    sourceKey: sourceKey ?? (event.key + ':' + String(sourceId)),
    entryDate: date,
    description: description || event.label,
    actorId,
    lines: journalLines,
  }, executor);
}

async function materialCostCents(orderId, executor) {
  const movements = await executor.query(`
    SELECT kind, quantity, COALESCE(unit_cost_cents, 0) AS unit_cost_cents
    FROM inventory_movements
    WHERE source_type = 'workshop_order' AND source_id = $1
      AND kind IN ('issue', 'return', 'offcut_return')
    ORDER BY id
  `, [String(orderId)]);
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

export async function listPendingWorkshopMaterialCostNeon(executor = pgExecutor) {
  const orders = await executor.query(`
    SELECT id, order_code, status
    FROM workshop_orders
    WHERE status IN ('ready', 'delivered') AND deleted_at IS NULL
    ORDER BY updated_at DESC, id DESC
  `);
  const pending = [];
  for (const order of orders) {
    const cost = await materialCostCents(order.id, executor);
    const released = Boolean(await executor.queryOne(`
      SELECT 1 AS present FROM journal_entries
      WHERE source_key = $1 AND source_type = 'production_cost_release'
    `, ['production_cost_release:workshop_order:' + order.id]));
    if (cost > 0 && !released) {
      pending.push({
        id: Number(order.id),
        orderCode: order.order_code,
        status: order.status,
        materialCostCents: cost,
        released: false,
      });
    }
  }
  return pending;
}

export async function releaseWorkshopMaterialCostNeon(
  orderIdValue,
  { entryDate = today(), actorId = null } = {},
  executor = pgExecutor,
) {
  const orderId = positiveId(orderIdValue, 'orderId');
  const date = assertDate(entryDate, 'entryDate');
  if (!await isOperationalLedgerEnabledNeon(executor)) {
    throw new HttpError(409, 'Operational ledger is disabled until mappings are approved.', {
      apiCode: 'LEDGER_OPERATIONAL_DISABLED',
    });
  }
  return withTransaction(executor, async (tx) => {
    const order = await tx.queryOne(`
      SELECT id, order_code, status FROM workshop_orders
      WHERE id = $1 AND deleted_at IS NULL
    `, [orderId]);
    if (!order) throw new HttpError(404, 'Workshop order was not found.');
    if (!['ready', 'delivered'].includes(order.status)) {
      throw new HttpError(409, 'Material cost can only be released after the workshop order is ready.');
    }
    const amountCents = await materialCostCents(orderId, tx);
    if (amountCents < 1) throw new HttpError(409, 'Workshop order has no positive unreleased material cost.');
    const entry = await postOperationalLedgerEventNeon({
      eventKey: 'production_cost_release',
      sourceId: orderId,
      sourceKey: 'production_cost_release:workshop_order:' + orderId,
      entryDate: date,
      description: 'ترحيل تكلفة خامات أمر التشغيل ' + order.order_code,
      actorId,
      amounts: { amountCents },
    }, tx);
    if (!entry?.idempotent) {
      await recordAuditAsync({
        tx,
        actorId,
        action: 'release_workshop_material_cost',
        entityType: 'workshop_order',
        entityId: orderId,
        newValues: { order_code: order.order_code, material_cost_cents: amountCents, journal_entry_id: entry.id },
      });
    }
    return entry;
  });
}
