import { query as defaultQuery } from '../../database/neon-connection.js';
import { ensureNeonSchema } from '../../database/neon-init.js';

/**
 * Neon PostgreSQL port of `operations/tasks.js`.
 *
 * The work queue is read-only and assembled from authoritative business
 * records. Each query is scoped by role exactly like the SQLite implementation.
 */

function toIsoString(value) {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function mapTasks(rows, source, sourceLabel, href) {
  return rows.map((row) => ({
    id: `${source}:${row.id}`,
    source,
    sourceLabel,
    sourceId: Number(row.id),
    title: row.title,
    status: row.status,
    updatedAt: toIsoString(row.updated_at ?? row.created_at),
    href: href(row),
  }));
}

export async function getOperationsTasksNeon(user, runQuery = defaultQuery) {
  await ensureNeonSchema();
  const role = user?.role;
  const isAdmin = role === 'admin';
  const tasks = [];

  if (isAdmin || role === 'sales') {
    tasks.push(...mapTasks(await runQuery(`SELECT id, quotation_code AS title, status, updated_at
      FROM product_quotations WHERE deleted_at IS NULL AND status = 'pending_approval'
      ORDER BY created_at, id LIMIT 100`), 'quotation', 'عرض سعر', () => '/workshop'));
  }

  if (isAdmin || role === 'operations' || role === 'supervisor') {
    tasks.push(...mapTasks(await runQuery(`SELECT order_record.id, order_record.order_code AS title,
        order_record.status, order_record.updated_at
      FROM workshop_orders order_record
      WHERE order_record.deleted_at IS NULL AND order_record.status = 'ready'
      ORDER BY order_record.updated_at, order_record.id LIMIT 100`),
    'workshop_ready', 'تسليم ورشة', (row) => `/workshop/${row.id}`));
    tasks.push(...mapTasks(await runQuery(`SELECT id, order_code AS title, status, updated_at
      FROM maintenance_orders WHERE deleted_at IS NULL AND status = 'review'
      ORDER BY updated_at, id LIMIT 100`), 'maintenance_review', 'مراجعة صيانة', () => '/maintenance'));
  }

  if (isAdmin || ['finance', 'accountant'].includes(role)) {
    tasks.push(...mapTasks(await runQuery(`SELECT id, code AS title, payment_status AS status, created_at
      FROM invoices WHERE deleted_at IS NULL AND status = 'approved' AND remaining_cents > 0
      ORDER BY created_at, id LIMIT 100`), 'invoice_settlement', 'تسوية فاتورة', () => '/finance'));
    tasks.push(...mapTasks(await runQuery(`SELECT id, month_year AS title, status, finalized_at AS updated_at
      FROM payroll_runs WHERE status = 'finalized' AND disbursed_at IS NULL
      ORDER BY month_year LIMIT 100`), 'payroll_disbursement', 'صرف رواتب', () => '/accounting'));
  }

  if (isAdmin || ['purchasing', 'operations'].includes(role)) {
    tasks.push(...mapTasks(await runQuery(`SELECT id, request_code AS title, status, created_at
      FROM purchase_requests WHERE status = 'draft'
      ORDER BY created_at, id LIMIT 100`), 'purchase_request', 'طلب توريد', () => '/workshop'));
    tasks.push(...mapTasks(await runQuery(`SELECT id, po_code AS title, status, created_at
      FROM purchase_orders WHERE status = 'draft'
      ORDER BY created_at, id LIMIT 100`), 'purchase_order', 'أمر شراء', () => '/workshop'));
  }

  if (isAdmin || role === 'operations') {
    tasks.push(...mapTasks(await runQuery(`SELECT id, order_code AS title, status, updated_at
      FROM maintenance_orders WHERE deleted_at IS NULL AND status = 'in_progress'
      ORDER BY updated_at, id LIMIT 100`), 'maintenance_active', 'عمل صيانة', () => '/maintenance'));
  }

  if (role === 'technician' && user?.id) {
    const employee = await runQuery(
      `SELECT id FROM employees WHERE user_id = $1 AND active = 1 AND deleted_at IS NULL`,
      [user.id],
    );
    if (employee[0]) {
      tasks.push(...mapTasks(await runQuery(`SELECT order_record.id, order_record.order_code AS title,
          order_record.status, order_record.updated_at
        FROM workshop_orders order_record
        JOIN workshop_order_technicians assigned ON assigned.order_id = order_record.id
        WHERE assigned.employee_id = $1
          AND order_record.deleted_at IS NULL AND order_record.status = 'in_production'
        ORDER BY order_record.target_delivery_date, order_record.id LIMIT 100`, [employee[0].id]),
      'technician_workshop', 'مهمة ورشة', (row) => `/workshop/${row.id}`));
    }
  }

  return tasks.sort((left, right) => String(left.updatedAt ?? '').localeCompare(String(right.updatedAt ?? '')));
}
