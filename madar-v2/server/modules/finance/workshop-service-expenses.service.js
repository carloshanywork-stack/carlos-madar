import { createHash } from 'node:crypto';
import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import { HttpError, nonNegativeInteger, optionalText, positiveId, requireObject, requireText } from '../http.js';
import { assertCashAvailable, getCashBalanceCents, insertTreasuryEntry } from './treasury.service.js';

const CATEGORIES = Object.freeze(['finishing', 'transport', 'installation']);
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PAYROLL_CATEGORY = /(payroll|salary|wage|advance|settlement|رواتب|مرتبات|أجور|اجور|سلفة)/i;

function categoryValue(value) {
  const category = requireText(value, 'category', { maxLength: 30 });
  if (!CATEGORIES.includes(category)) throw new HttpError(400, 'Unsupported workshop service expense category.');
  return category;
}

function operationIdValue(value) {
  const operationId = requireText(value, 'operationId', { maxLength: 36 });
  if (!OPERATION_ID.test(operationId)) throw new HttpError(400, 'operationId must be a UUID v4.');
  return operationId;
}

function digest(payload) {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function assertOrder(orderId, database) {
  const order = database.prepare(`SELECT id, order_code, quotation_id FROM workshop_orders
    WHERE id = ? AND deleted_at IS NULL`).get(orderId);
  if (!order) throw new HttpError(404, 'Workshop order was not found.');
  if (!order.quotation_id) {
    throw new HttpError(409, 'Actual service expenses require an approved workshop cost-comparison snapshot.');
  }
  const snapshot = database.prepare(`SELECT payload_json FROM quotation_cut_snapshots
    WHERE quotation_id = ? AND kind = 'approval' ORDER BY version_number DESC LIMIT 1`).get(order.quotation_id);
  let algorithmVersion = '';
  try { algorithmVersion = JSON.parse(snapshot?.payload_json ?? '{}').algorithmVersion ?? ''; } catch { /* rejected below */ }
  if (!String(algorithmVersion).startsWith('workshop-cost-compare.')) {
    throw new HttpError(409, 'This workshop order has no approved cost-comparison snapshot for actual-cost closeout.');
  }
  return order;
}

function readReplay(database, { operationId, actorId, operationType, orderId, payloadHash }) {
  const previous = database.prepare(`SELECT actor_id, operation_type, workshop_order_id, payload_sha256, response_json
    FROM workshop_service_expense_operations WHERE operation_id = ?`).get(operationId);
  if (!previous) return null;
  if (previous.actor_id !== actorId || previous.operation_type !== operationType
      || previous.workshop_order_id !== orderId || previous.payload_sha256 !== payloadHash) {
    throw new HttpError(409, 'This operation identifier is already used for a different request.');
  }
  return JSON.parse(previous.response_json);
}

function saveOperation(database, { operationId, actorId, operationType, orderId, payloadHash, response }) {
  database.prepare(`INSERT INTO workshop_service_expense_operations
    (operation_id, actor_id, operation_type, workshop_order_id, payload_sha256, response_json)
    VALUES (?, ?, ?, ?, ?, ?)`).run(
    operationId, actorId, operationType, orderId, payloadHash, JSON.stringify(response),
  );
}

function audit(database, actorId, action, entityType, entityId, newValues, oldValues = null) {
  recordAudit({ database, actorId, action, entityType, entityId, oldValues, newValues });
}

function ensureNoActiveExpenseLink(database, orderId, category) {
  if (database.prepare(`SELECT 1 FROM workshop_service_expense_links
      WHERE workshop_order_id = ? AND category = ? AND reversed_at IS NULL LIMIT 1`).get(orderId, category)) {
    throw new HttpError(409, 'An actual expense is already linked to this category; a no-expense confirmation is not valid.');
  }
}

function revokeNoExpense(database, orderId, category, actorId, reason) {
  const confirmation = database.prepare(`SELECT id FROM workshop_service_no_expense_confirmations
    WHERE workshop_order_id = ? AND category = ? AND revoked_at IS NULL`).get(orderId, category);
  if (!confirmation) return null;
  database.prepare(`UPDATE workshop_service_no_expense_confirmations
    SET revoked_at = CURRENT_TIMESTAMP, revoked_by = ?, revocation_reason = ? WHERE id = ?`)
    .run(actorId, reason, confirmation.id);
  audit(database, actorId, 'revoke', 'workshop_service_no_expense', confirmation.id,
    { workshop_order_id: orderId, category, reason }, { active: true });
  return confirmation.id;
}

function addExpenseLink(database, { orderId, treasuryEntryId, category, actorId }) {
  const result = database.prepare(`INSERT INTO workshop_service_expense_links
    (workshop_order_id, treasury_entry_id, category, linked_by)
    VALUES (?, ?, ?, ?)`).run(orderId, treasuryEntryId, category, actorId);
  const linkId = Number(result.lastInsertRowid);
  revokeNoExpense(database, orderId, category, actorId, 'Replaced by a recorded actual service expense.');
  audit(database, actorId, 'link', 'workshop_service_expense_link', linkId,
    { workshop_order_id: orderId, treasury_entry_id: treasuryEntryId, category });
  return database.prepare(`SELECT link.id, link.workshop_order_id, link.treasury_entry_id, link.category,
      link.linked_by, link.created_at, entry.amount_cents, entry.reference, entry.notes
    FROM workshop_service_expense_links link JOIN treasury_entries entry ON entry.id = link.treasury_entry_id
    WHERE link.id = ?`).get(linkId);
}

function parseOperationRequest(input, actorId, operationType, allowedKeys) {
  const body = requireObject(input);
  const unknown = Object.keys(body).find((key) => !allowedKeys.includes(key));
  if (unknown) throw new HttpError(400, `Unsupported field: ${unknown}.`);
  const requestActor = positiveId(actorId, 'actorId');
  const orderId = positiveId(body.orderId, 'orderId');
  const operationId = operationIdValue(body.operationId);
  return { body, actorId: requestActor, orderId, operationId, operationType };
}

export function createWorkshopServiceExpense(input, actorId, database = db) {
  const parsed = parseOperationRequest(input, actorId, 'create_expense',
    ['operationId', 'orderId', 'category', 'amountCents', 'reference', 'notes']);
  const category = categoryValue(parsed.body.category);
  const amountCents = nonNegativeInteger(parsed.body.amountCents, 'amountCents');
  if (amountCents < 1) throw new HttpError(400, 'amountCents must be greater than zero.');
  const reference = optionalText(parsed.body.reference, 'reference', { maxLength: 300 });
  const notes = optionalText(parsed.body.notes, 'notes', { maxLength: 2000 });
  const payloadHash = digest({ operationType: parsed.operationType, orderId: parsed.orderId,
    category, amountCents, reference, notes });

  return database.transaction(() => {
    const replay = readReplay(database, { ...parsed, payloadHash });
    if (replay) return replay;
    assertOrder(parsed.orderId, database);
    assertCashAvailable(amountCents, database);
    const treasuryEntryId = insertTreasuryEntry({ database, kind: 'expense', category: `workshop-service:${category}`,
      amountCents, reference, notes, actorId: parsed.actorId });
    audit(database, parsed.actorId, 'create', 'treasury_entry', treasuryEntryId,
      { kind: 'expense', category: `workshop-service:${category}`, amount_cents: amountCents, reference, notes,
        workshop_order_id: parsed.orderId });
    const link = addExpenseLink(database, {
      orderId: parsed.orderId, treasuryEntryId, category, actorId: parsed.actorId,
    });
    const response = { link, entry: database.prepare('SELECT * FROM treasury_entries WHERE id = ?').get(treasuryEntryId),
      cashBalanceCents: getCashBalanceCents(database) };
    saveOperation(database, { ...parsed, payloadHash, response });
    return response;
  }).immediate();
}

export function linkExistingWorkshopServiceExpense(input, actorId, database = db) {
  const parsed = parseOperationRequest(input, actorId, 'link_existing',
    ['operationId', 'orderId', 'category', 'treasuryEntryId']);
  const category = categoryValue(parsed.body.category);
  const treasuryEntryId = positiveId(parsed.body.treasuryEntryId, 'treasuryEntryId');
  const payloadHash = digest({ operationType: parsed.operationType, orderId: parsed.orderId, category, treasuryEntryId });

  return database.transaction(() => {
    const replay = readReplay(database, { ...parsed, payloadHash });
    if (replay) return replay;
    assertOrder(parsed.orderId, database);
    const entry = database.prepare(`SELECT id, kind, amount_cents, invoice_id, maintenance_order_id,
        employee_id, category AS source_category, reference, notes, created_at
      FROM treasury_entries WHERE id = ?`).get(treasuryEntryId);
    if (!entry) throw new HttpError(404, 'Treasury expense was not found.');
    if (entry.kind !== 'expense' || entry.invoice_id !== null || entry.maintenance_order_id !== null
        || entry.employee_id !== null || PAYROLL_CATEGORY.test(entry.source_category)) {
      throw new HttpError(409, 'Only an unlinked direct cash expense can be attached; invoice payments, maintenance, and payroll are excluded.');
    }
    const alreadyLinked = database.prepare(`SELECT workshop_order_id FROM workshop_service_expense_links
      WHERE treasury_entry_id = ? AND reversed_at IS NULL`).get(treasuryEntryId);
    if (alreadyLinked) throw new HttpError(409, 'This treasury expense is already linked to a workshop order.');
    const link = addExpenseLink(database, { orderId: parsed.orderId, treasuryEntryId, category, actorId: parsed.actorId });
    audit(database, parsed.actorId, 'associate', 'treasury_entry', treasuryEntryId,
      { workshop_order_id: parsed.orderId, category });
    const response = { link, entry, cashBalanceCents: getCashBalanceCents(database) };
    saveOperation(database, { ...parsed, payloadHash, response });
    return response;
  }).immediate();
}

export function confirmNoWorkshopServiceExpense(input, actorId, database = db) {
  const parsed = parseOperationRequest(input, actorId, 'confirm_no_expense', ['operationId', 'orderId', 'category']);
  const category = categoryValue(parsed.body.category);
  const payloadHash = digest({ operationType: parsed.operationType, orderId: parsed.orderId, category });
  return database.transaction(() => {
    const replay = readReplay(database, { ...parsed, payloadHash });
    if (replay) return replay;
    assertOrder(parsed.orderId, database);
    ensureNoActiveExpenseLink(database, parsed.orderId, category);
    const previous = database.prepare(`SELECT id FROM workshop_service_no_expense_confirmations
      WHERE workshop_order_id = ? AND category = ? AND revoked_at IS NULL`).get(parsed.orderId, category);
    if (previous) throw new HttpError(409, 'No-expense status is already confirmed for this category.');
    const result = database.prepare(`INSERT INTO workshop_service_no_expense_confirmations
      (workshop_order_id, category, confirmed_by) VALUES (?, ?, ?)`).run(parsed.orderId, category, parsed.actorId);
    const confirmation = database.prepare('SELECT * FROM workshop_service_no_expense_confirmations WHERE id = ?')
      .get(Number(result.lastInsertRowid));
    audit(database, parsed.actorId, 'confirm', 'workshop_service_no_expense', confirmation.id,
      { workshop_order_id: parsed.orderId, category, amount_cents: 0 });
    const response = { confirmation };
    saveOperation(database, { ...parsed, payloadHash, response });
    return response;
  }).immediate();
}

export function reverseWorkshopServiceExpenseLink(linkIdInput, input, actorId, database = db) {
  const body = requireObject(input);
  const unknown = Object.keys(body).find((key) => !['operationId', 'reason'].includes(key));
  if (unknown) throw new HttpError(400, `Unsupported field: ${unknown}.`);
  const linkId = positiveId(linkIdInput, 'linkId');
  const reason = requireText(body.reason, 'reason', { maxLength: 500 });
  const link = database.prepare(`SELECT workshop_order_id FROM workshop_service_expense_links WHERE id = ?`).get(linkId);
  if (!link) throw new HttpError(404, 'Workshop service expense link was not found.');
  const parsed = parseOperationRequest({ operationId: body.operationId, orderId: link.workshop_order_id }, actorId,
    'reverse_link', ['operationId', 'orderId']);
  const payloadHash = digest({ operationType: parsed.operationType, orderId: parsed.orderId, linkId, reason });
  return database.transaction(() => {
    const replay = readReplay(database, { ...parsed, payloadHash });
    if (replay) return replay;
    const current = database.prepare(`SELECT * FROM workshop_service_expense_links WHERE id = ? AND reversed_at IS NULL`).get(linkId);
    if (!current) throw new HttpError(409, 'This expense link is already reversed.');
    database.prepare(`UPDATE workshop_service_expense_links SET reversed_at = CURRENT_TIMESTAMP,
      reversed_by = ?, reversal_reason = ? WHERE id = ?`).run(parsed.actorId, reason, linkId);
    audit(database, parsed.actorId, 'reverse', 'workshop_service_expense_link', linkId,
      { reason }, { workshop_order_id: current.workshop_order_id, treasury_entry_id: current.treasury_entry_id,
        category: current.category });
    const response = { reversed: true, linkId, orderId: parsed.orderId };
    saveOperation(database, { ...parsed, payloadHash, response });
    return response;
  }).immediate();
}

export function revokeNoWorkshopServiceExpenseConfirmation(confirmationIdInput, input, actorId, database = db) {
  const body = requireObject(input);
  const unknown = Object.keys(body).find((key) => !['operationId', 'reason'].includes(key));
  if (unknown) throw new HttpError(400, `Unsupported field: ${unknown}.`);
  const confirmationId = positiveId(confirmationIdInput, 'confirmationId');
  const reason = requireText(body.reason, 'reason', { maxLength: 500 });
  const confirmation = database.prepare(`SELECT workshop_order_id FROM workshop_service_no_expense_confirmations WHERE id = ?`).get(confirmationId);
  if (!confirmation) throw new HttpError(404, 'No-expense confirmation was not found.');
  const parsed = parseOperationRequest({ operationId: body.operationId, orderId: confirmation.workshop_order_id }, actorId,
    'revoke_no_expense', ['operationId', 'orderId']);
  const payloadHash = digest({ operationType: parsed.operationType, orderId: parsed.orderId, confirmationId, reason });
  return database.transaction(() => {
    const replay = readReplay(database, { ...parsed, payloadHash });
    if (replay) return replay;
    const current = database.prepare(`SELECT * FROM workshop_service_no_expense_confirmations
      WHERE id = ? AND revoked_at IS NULL`).get(confirmationId);
    if (!current) throw new HttpError(409, 'This no-expense confirmation is already revoked.');
    database.prepare(`UPDATE workshop_service_no_expense_confirmations SET revoked_at = CURRENT_TIMESTAMP,
      revoked_by = ?, revocation_reason = ? WHERE id = ?`).run(parsed.actorId, reason, confirmationId);
    audit(database, parsed.actorId, 'revoke', 'workshop_service_no_expense', confirmationId,
      { reason }, { workshop_order_id: current.workshop_order_id, category: current.category, active: true });
    const response = { revoked: true, confirmationId, orderId: parsed.orderId };
    saveOperation(database, { ...parsed, payloadHash, response });
    return response;
  }).immediate();
}

export function listUnlinkedWorkshopServiceExpenses(orderIdInput, database = db) {
  const orderId = positiveId(orderIdInput, 'orderId');
  assertOrder(orderId, database);
  return database.prepare(`SELECT entry.id, entry.category, entry.amount_cents, entry.reference, entry.notes,
      entry.created_at, creator.full_name AS created_by_name
    FROM treasury_entries entry
    LEFT JOIN users creator ON creator.id = entry.created_by
    WHERE entry.kind = 'expense' AND entry.invoice_id IS NULL AND entry.maintenance_order_id IS NULL
      AND entry.employee_id IS NULL AND lower(entry.category) NOT GLOB '*payroll*'
      AND lower(entry.category) NOT GLOB '*salary*' AND lower(entry.category) NOT GLOB '*wage*'
      AND lower(entry.category) NOT GLOB '*advance*' AND lower(entry.category) NOT GLOB '*settlement*'
      AND lower(entry.category) NOT GLOB '*رواتب*' AND lower(entry.category) NOT GLOB '*مرتبات*'
      AND lower(entry.category) NOT GLOB '*أجور*' AND lower(entry.category) NOT GLOB '*اجور*'
      AND lower(entry.category) NOT GLOB '*سلفة*'
      AND NOT EXISTS (SELECT 1 FROM workshop_service_expense_links link
        WHERE link.treasury_entry_id = entry.id AND link.reversed_at IS NULL)
    ORDER BY entry.created_at DESC, entry.id DESC LIMIT 100`).all();
}

export function getWorkshopServiceExpenseOperation(operationIdInput, actorIdInput, database = db) {
  const operationId = operationIdValue(operationIdInput);
  const actorId = positiveId(actorIdInput, 'actorId');
  const operation = database.prepare(`SELECT operation_type, workshop_order_id, response_json, created_at
    FROM workshop_service_expense_operations WHERE operation_id = ? AND actor_id = ?`).get(operationId, actorId);
  if (!operation) throw new HttpError(404, 'Workshop service expense operation was not found for this user.');
  return { operationId, ...operation, response: JSON.parse(operation.response_json) };
}
