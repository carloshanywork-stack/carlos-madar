import { pgExecutor, toIsoString } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { HttpError, positiveId } from '../http.js';

const MAINTENANCE_STATUSES = ['in_progress', 'review', 'archived'];
const ARCHIVE_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export async function listMaintenanceOrdersNeon(status, executor = pgExecutor, filters = {}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (!MAINTENANCE_STATUSES.includes(status)) {
    throw new HttpError(400, `status is required and must be one of: ${MAINTENANCE_STATUSES.join(', ')}.`);
  }
  const conditions = ['order_record.status = $1', 'order_record.deleted_at IS NULL'];
  const parameters = [status];
  if (filters.month !== undefined && filters.month !== null && filters.month !== '') {
    const month = String(filters.month).trim();
    if (!ARCHIVE_MONTH_PATTERN.test(month)) throw new HttpError(400, 'month must use YYYY-MM format.');
    parameters.push(month);
    conditions.push(`order_record.archive_month = $${parameters.length}`);
  }

  const orders = await executor.query(
    `SELECT order_record.id, order_record.order_code, order_record.client_id,
       client.code AS client_code, client.name AS client_name,
       order_record.status, order_record.notes, order_record.area, order_record.warranty_period_months,
       order_record.petty_cash_disbursed_cents, order_record.actual_expenses_cents,
       order_record.petty_cash_refund_cents, order_record.archived_at, order_record.archive_month,
       order_record.created_at, order_record.updated_at,
       (
         SELECT string_agg(DISTINCT m.area, ',')
         FROM maintenance_cards card
         JOIN machines m ON m.id = card.machine_id
         WHERE card.order_id = order_record.id
           AND card.deleted_at IS NULL
           AND m.area IS NOT NULL
           AND m.area != ''
       ) AS card_areas,
       (SELECT COUNT(*)::int FROM maintenance_cards card WHERE card.order_id = order_record.id AND card.deleted_at IS NULL) AS card_count,
       (SELECT COUNT(*)::int FROM maintenance_order_technicians assigned WHERE assigned.order_id = order_record.id) AS technician_count,
       (SELECT COUNT(*)::int FROM maintenance_order_reps assigned WHERE assigned.order_id = order_record.id) AS representative_count,
       (SELECT string_agg(actor_user.full_name, '، ')
         FROM maintenance_order_reps assigned JOIN users actor_user ON actor_user.id = assigned.user_id
         WHERE assigned.order_id = order_record.id) AS representative_names
     FROM maintenance_orders AS order_record
     JOIN clients AS client ON client.id = order_record.client_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY order_record.created_at DESC, order_record.id DESC`,
    parameters,
  );

  return orders.map((row) => {
    const { card_areas: cardAreas, ...order } = row;
    const areas = [...new Set([order.area, ...(cardAreas ?? '').split(',')]
      .map((area) => String(area ?? '').trim())
      .filter(Boolean))];
    return {
      ...order,
      id: Number(order.id),
      client_id: Number(order.client_id),
      petty_cash_disbursed_cents: Number(order.petty_cash_disbursed_cents ?? 0),
      actual_expenses_cents: Number(order.actual_expenses_cents ?? 0),
      petty_cash_refund_cents: Number(order.petty_cash_refund_cents ?? 0),
      card_count: Number(order.card_count ?? 0),
      technician_count: Number(order.technician_count ?? 0),
      representative_count: Number(order.representative_count ?? 0),
      archived_at: toIsoString(order.archived_at),
      created_at: toIsoString(order.created_at),
      updated_at: toIsoString(order.updated_at),
      areas,
      area_summary: areas.join(' • '),
    };
  });
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function getMaintenanceOrderNeon(orderId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const order = await executor.queryOne(
    `SELECT order_record.*, client.code AS client_code, client.name AS client_name,
       client.primary_color AS client_primary_color, client.secondary_color AS client_secondary_color,
       client.logo_path AS client_logo_path
     FROM maintenance_orders AS order_record
     JOIN clients AS client ON client.id = order_record.client_id
     WHERE order_record.id = $1 AND order_record.deleted_at IS NULL`,
    [id],
  );
  if (!order) throw new HttpError(404, 'Maintenance order was not found.');

  const [representatives, technicians, cardRows, allReasons] = await Promise.all([
    executor.query(
      `SELECT actor_user.id, actor_user.username, actor_user.full_name, actor_user.active, assigned.assigned_at
       FROM maintenance_order_reps assigned
       JOIN users actor_user ON actor_user.id = assigned.user_id
       WHERE assigned.order_id = $1
       ORDER BY lower(actor_user.full_name), actor_user.id`,
      [id],
    ),
    executor.query(
      `SELECT employee.id, employee.name, employee.job_title, employee.department
       FROM maintenance_order_technicians assigned
       JOIN employees employee ON employee.id = assigned.employee_id
       WHERE assigned.order_id = $1
       ORDER BY lower(employee.name), employee.id`,
      [id],
    ),
    executor.query(
      `SELECT card.*, m.code AS machine_code, m.name_ar AS machine_name_ar, m.name_en AS machine_name_en,
         m.area AS machine_area, m.latitude, m.longitude
       FROM maintenance_cards card
       JOIN machines m ON m.id = card.machine_id
       WHERE card.order_id = $1 AND card.deleted_at IS NULL
       ORDER BY card.id`,
      [id],
    ),
    executor.query('SELECT id, name FROM maintenance_reasons'),
  ]);

  const reasonMap = new Map(allReasons.map((r) => [Number(r.id), r.name]));
  const cards = cardRows.map((card) => {
    const reasonIds = parseJsonArray(card.reason_ids_json).map(Number);
    return {
      ...card,
      id: Number(card.id),
      order_id: Number(card.order_id),
      machine_id: Number(card.machine_id),
      before_photos: parseJsonArray(card.before_photos_json),
      after_photos: parseJsonArray(card.after_photos_json),
      reason_ids: reasonIds,
      reasons: reasonIds.map((rid) => reasonMap.get(rid)).filter(Boolean),
      follow_ups: [],
      structured_lines: [],
      rep_photos: [],
      archived_at: toIsoString(card.archived_at),
      created_at: toIsoString(card.created_at),
      updated_at: toIsoString(card.updated_at),
    };
  });

  return {
    ...order,
    id: Number(order.id),
    client_id: Number(order.client_id),
    petty_cash_disbursed_cents: Number(order.petty_cash_disbursed_cents ?? 0),
    actual_expenses_cents: Number(order.actual_expenses_cents ?? 0),
    petty_cash_refund_cents: Number(order.petty_cash_refund_cents ?? 0),
    archived_at: toIsoString(order.archived_at),
    created_at: toIsoString(order.created_at),
    updated_at: toIsoString(order.updated_at),
    representatives: representatives.map((r) => ({
      ...r,
      id: Number(r.id),
      active: Number(r.active ?? 0),
      assigned_at: toIsoString(r.assigned_at),
    })),
    technicians: technicians.map((t) => ({ ...t, id: Number(t.id) })),
    cards,
  };
}
