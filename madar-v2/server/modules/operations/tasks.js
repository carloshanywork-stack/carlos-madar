import { db } from '../../database/connection.js';

function mapTasks(rows, source, sourceLabel, href) {
  return rows.map((row) => ({
    id: `${source}:${row.id}`,
    source,
    sourceLabel,
    sourceId: Number(row.id),
    title: row.title,
    status: row.status,
    updatedAt: row.updated_at ?? row.created_at ?? null,
    href: href(row),
  }));
}

/** Read-only work queue, assembled from authoritative business records. */
export function getOperationsTasks(user, database = db) {
  const role = user?.role;
  const isAdmin = role === 'admin';
  const tasks = [];

  if (isAdmin || role === 'sales') {
    tasks.push(...mapTasks(database.prepare(`SELECT id, quotation_code AS title, status, updated_at
      FROM product_quotations WHERE deleted_at IS NULL AND status = 'pending_approval'
      ORDER BY created_at, id LIMIT 100`).all(), 'quotation', 'عرض سعر', () => '/workshop'));
  }

  if (isAdmin || role === 'operations' || role === 'supervisor') {
    tasks.push(...mapTasks(database.prepare(`SELECT order_record.id, order_record.order_code AS title,
        order_record.status, order_record.updated_at
      FROM workshop_orders order_record
      WHERE order_record.deleted_at IS NULL AND order_record.status = 'ready'
      ORDER BY order_record.updated_at, order_record.id LIMIT 100`).all(),
    'workshop_ready', 'تسليم ورشة', (row) => `/workshop/${row.id}`));
    tasks.push(...mapTasks(database.prepare(`SELECT id, order_code AS title, status, updated_at
      FROM maintenance_orders WHERE deleted_at IS NULL AND status = 'review'
      ORDER BY updated_at, id LIMIT 100`).all(), 'maintenance_review', 'مراجعة صيانة', () => '/maintenance'));
  }

  if (isAdmin || ['finance', 'accountant'].includes(role)) {
    tasks.push(...mapTasks(database.prepare(`SELECT id, code AS title, payment_status AS status, created_at
      FROM invoices WHERE deleted_at IS NULL AND status = 'approved' AND remaining_cents > 0
      ORDER BY created_at, id LIMIT 100`).all(), 'invoice_settlement', 'تسوية فاتورة', () => '/finance'));
    tasks.push(...mapTasks(database.prepare(`SELECT id, month_year AS title, status, finalized_at AS updated_at
      FROM payroll_runs WHERE status = 'finalized' AND disbursed_at IS NULL
      ORDER BY month_year LIMIT 100`).all(), 'payroll_disbursement', 'صرف رواتب', () => '/accounting'));
  }

  if (isAdmin || ['purchasing', 'operations'].includes(role)) {
    tasks.push(...mapTasks(database.prepare(`SELECT id, request_code AS title, status, created_at
      FROM purchase_requests WHERE status = 'draft'
      ORDER BY created_at, id LIMIT 100`).all(), 'purchase_request', 'طلب توريد', () => '/workshop'));
    tasks.push(...mapTasks(database.prepare(`SELECT id, po_code AS title, status, created_at
      FROM purchase_orders WHERE status = 'draft'
      ORDER BY created_at, id LIMIT 100`).all(), 'purchase_order', 'أمر شراء', () => '/workshop'));
  }

  if (isAdmin || role === 'operations') {
    tasks.push(...mapTasks(database.prepare(`SELECT id, order_code AS title, status, updated_at
      FROM maintenance_orders WHERE deleted_at IS NULL AND status = 'in_progress'
      ORDER BY updated_at, id LIMIT 100`).all(), 'maintenance_active', 'عمل صيانة', () => '/maintenance'));
  }

  if (role === 'technician' && user?.id) {
    const employee = database.prepare(`SELECT id FROM employees WHERE user_id = ? AND active = 1 AND deleted_at IS NULL`).get(user.id);
    if (employee) tasks.push(...mapTasks(database.prepare(`SELECT order_record.id, order_record.order_code AS title,
        order_record.status, order_record.updated_at
      FROM workshop_orders order_record JOIN workshop_order_technicians assigned ON assigned.order_id = order_record.id
      WHERE assigned.employee_id = ? AND order_record.deleted_at IS NULL AND order_record.status = 'in_production'
      ORDER BY order_record.target_delivery_date, order_record.id LIMIT 100`).all(employee.id),
    'technician_workshop', 'مهمة ورشة', (row) => `/workshop/${row.id}`));
  }

  return tasks.sort((left, right) => String(left.updatedAt ?? '').localeCompare(String(right.updatedAt ?? '')));
}
