import { DomainError } from '../core/api-errors.mjs';

export async function listPayrollOverview(db, principal) {
  if (!principal?.userId) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
  const perms = new Set(principal.permissionCodes ?? principal.permissions ?? []);
  if (!perms.has('payroll.manage') && !perms.has('users.manage')) {
    throw new DomainError('FORBIDDEN', 403, 'الرواتب والسُلف متاحة للإدارة فقط.');
  }

  const runs = await db.query(`
    SELECT r.id, r.month, r.status, r.prepared_at, r.approved_at,
           COUNT(l.id)::int AS line_count,
           COALESCE(SUM(l.net_piasters), 0)::bigint AS total_net_piasters,
           COALESCE((SELECT SUM(p.paid_piasters) FROM payroll_payments p JOIN payroll_lines pl ON pl.id = p.payroll_line_id WHERE pl.payroll_run_id = r.id), 0)::bigint AS total_paid_piasters
    FROM payroll_runs r
    LEFT JOIN payroll_lines l ON l.payroll_run_id = r.id
    GROUP BY r.id
    ORDER BY r.month DESC
    LIMIT 24
  `);

  const advances = await db.query(`
    SELECT a.id, a.employee_id, e.full_name AS employee_name, a.issued_piasters AS principal_piasters, COALESCE(a.reason, 'active') AS status, a.issued_at
    FROM advances a
    LEFT JOIN employees e ON e.id = a.employee_id
    ORDER BY a.issued_at DESC
    LIMIT 30
  `);

  const employees = await db.query(`
    SELECT id, employee_code, full_name, status
    FROM employees
    WHERE deleted_at IS NULL AND status = 'active'
    ORDER BY full_name ASC
    LIMIT 100
  `);

  return Object.freeze({
    runs: runs.rows.map((r) => ({
      ...r,
      total_net_piasters: Number(r.total_net_piasters ?? 0),
      total_paid_piasters: Number(r.total_paid_piasters ?? 0)
    })),
    advances: advances.rows,
    employees: employees.rows
  });
}