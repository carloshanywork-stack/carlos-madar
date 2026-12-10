import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, nonNegativeInteger, optionalText, positiveId, requireObject, requireText } from '../http.js';

/**
 * Neon PostgreSQL port of `finance/treasury.service.js`.
 *
 * Cash is the sum of the treasury entries: income adds and every other kind
 * subtracts. The balance is compared as BigInt so a treasury larger than
 * Number.MAX_SAFE_INTEGER can never round into a false "enough cash" answer.
 */

export const MAX_SAFE_CENTS = BigInt(Number.MAX_SAFE_INTEGER);

function toSafeCents(value, label = 'Cents total') {
  if (value > MAX_SAFE_CENTS || value < -MAX_SAFE_CENTS) {
    throw new HttpError(500, `${label} exceeds the safe integer-cents range.`);
  }
  return Number(value);
}

async function cashBalanceBigInt(executor) {
  const row = await executor.queryOne(`
    SELECT COALESCE(SUM(
      CASE kind WHEN 'income' THEN amount_cents ELSE -amount_cents END
    ), 0)::text AS balance_cents
    FROM treasury_entries
  `);
  return BigInt(row?.balance_cents ?? 0);
}

export async function getCashBalanceCentsNeon(executor = pgExecutor) {
  return toSafeCents(await cashBalanceBigInt(executor), 'Treasury balance');
}

export async function assertCashAvailableNeon(amountCents, executor = pgExecutor) {
  const amount = BigInt(nonNegativeInteger(amountCents, 'amountCents'));
  if ((await cashBalanceBigInt(executor)) < amount) {
    throw new HttpError(409, 'Insufficient treasury cash for this expense.');
  }
}

/** Insert a ledger row inside the caller's transaction so it commits with its business record. */
export async function insertTreasuryEntryNeon({
  executor = pgExecutor,
  kind,
  category,
  amountCents,
  invoiceId = null,
  maintenanceOrderId = null,
  employeeId = null,
  reference = null,
  notes = null,
  actorId = null,
}) {
  const row = await executor.queryOne(`
    INSERT INTO treasury_entries
      (kind, category, amount_cents, invoice_id, maintenance_order_id,
       employee_id, reference, notes, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    RETURNING id
  `, [
    kind,
    category,
    amountCents,
    invoiceId,
    maintenanceOrderId,
    employeeId,
    reference,
    notes,
    actorId,
  ]);
  return Number(row.id);
}

export async function listTreasuryEntriesNeon(executor = pgExecutor) {
  const rows = await executor.query(`
    SELECT entry.id, entry.kind, entry.category, entry.amount_cents,
      entry.invoice_id, invoice.code AS invoice_code,
      entry.maintenance_order_id, maintenance.order_code AS maintenance_order_code,
      invoice_workshop.order_code AS workshop_order_code,
      entry.employee_id, employee.name AS employee_name,
      entry.reference, entry.notes, entry.created_by,
      creator.full_name AS created_by_name, entry.created_at
    FROM treasury_entries entry
    LEFT JOIN invoices invoice ON invoice.id = entry.invoice_id
    LEFT JOIN maintenance_orders maintenance ON maintenance.id = entry.maintenance_order_id
    LEFT JOIN workshop_orders invoice_workshop ON invoice_workshop.id = invoice.workshop_order_id
    LEFT JOIN employees employee ON employee.id = entry.employee_id
    LEFT JOIN users creator ON creator.id = entry.created_by
    ORDER BY entry.created_at DESC, entry.id DESC
    LIMIT 100
  `);
  return rows.map((row) => ({ ...row, created_at: toIsoString(row.created_at) }));
}

export async function getTreasuryNeon(executor = pgExecutor) {
  return {
    cashBalanceCents: await getCashBalanceCentsNeon(executor),
    entries: await listTreasuryEntriesNeon(executor),
  };
}

export async function createTreasuryEntryNeon(input, actorId = null, executor = pgExecutor) {
  const body = requireObject(input);
  const allowed = ['kind', 'category', 'amountCents', 'employeeId', 'reference', 'notes'];
  const unknown = Object.keys(body).find((key) => !allowed.includes(key));
  if (unknown) throw new HttpError(400, `Unsupported field: ${unknown}.`);
  if (!['income', 'expense'].includes(body.kind)) {
    throw new HttpError(400, 'kind must be income or expense.');
  }
  const category = requireText(body.category, 'category', { maxLength: 200 });
  const amountCents = nonNegativeInteger(body.amountCents, 'amountCents');
  if (amountCents < 1) throw new HttpError(400, 'amountCents must be greater than zero.');
  const employeeId = body.employeeId === undefined || body.employeeId === null
    ? null
    : positiveId(body.employeeId, 'employeeId');
  const reference = optionalText(body.reference, 'reference', { maxLength: 300 });
  const notes = optionalText(body.notes, 'notes', { maxLength: 2000 });

  return withTransaction(executor, async (tx) => {
    if (employeeId !== null && !await tx.queryOne(`
      SELECT 1 AS present FROM employees WHERE id = $1 AND active = 1 AND deleted_at IS NULL
    `, [employeeId])) {
      throw new HttpError(404, 'Active employee was not found.');
    }
    if (body.kind === 'expense') await assertCashAvailableNeon(amountCents, tx);
    const id = await insertTreasuryEntryNeon({
      executor: tx,
      kind: body.kind,
      category,
      amountCents,
      employeeId,
      reference,
      notes,
      actorId,
    });
    await recordAuditAsync({
      tx,
      actorId,
      action: 'create',
      entityType: 'treasury_entry',
      entityId: id,
      newValues: {
        kind: body.kind,
        category,
        amount_cents: amountCents,
        employee_id: employeeId,
        reference,
        notes,
      },
    });
    return id;
  });
}
