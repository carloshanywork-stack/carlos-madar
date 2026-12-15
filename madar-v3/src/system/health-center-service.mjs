import { DomainError } from '../core/api-errors.mjs';

function assertAdminHealthAccess(principal) {
  if (!principal?.userId) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
  const perms = new Set(principal.permissionCodes ?? principal.permissions ?? []);
  if (!perms.has('users.manage') && !perms.has('diagnostics.read') && !perms.has('conflicts.manage')) {
    throw new DomainError('FORBIDDEN', 403, 'مركز صحة النظام متاح للإدارة فقط.');
  }
}

export async function getSystemHealthCenter(db, principal) {
  assertAdminHealthAccess(principal);
  const startedAt = Date.now();
  const dbCheck = await db.query('SELECT current_database() AS database_name, NOW() AS server_time');
  const dbLatencyMs = Date.now() - startedAt;

  let schemaState = null;
  try {
    const s = await db.query('SELECT version, fingerprint, applied_at FROM madar_v3_local_schema_state WHERE id = 1');
    schemaState = s.rows[0] ?? null;
  } catch {
    schemaState = null;
  }

  const countsResult = await db.query(`
    SELECT
      (SELECT COUNT(*)::int FROM users WHERE deleted_at IS NULL) AS users,
      (SELECT COUNT(*)::int FROM devices WHERE revoked_at IS NULL) AS devices,
      (SELECT COUNT(*)::int FROM clients WHERE deleted_at IS NULL) AS clients,
      (SELECT COUNT(*)::int FROM areas WHERE deleted_at IS NULL) AS areas,
      (SELECT COUNT(*)::int FROM machines WHERE deleted_at IS NULL) AS machines,
      (SELECT COUNT(*)::int FROM maintenance_cycles) AS maintenance_cycles,
      (SELECT COUNT(*)::int FROM maintenance_cards WHERE deleted_at IS NULL) AS maintenance_cards,
      (SELECT COUNT(*)::int FROM visits) AS visits,
      (SELECT COUNT(*)::int FROM invoices WHERE deleted_at IS NULL) AS invoices,
      (SELECT COUNT(*)::int FROM treasury_entries WHERE status = 'posted') AS treasury_entries,
      (SELECT COUNT(*)::int FROM workshop_orders) AS workshop_orders,
      (SELECT COUNT(*)::int FROM sync_operations) AS sync_operations,
      (SELECT COUNT(*)::int FROM conflicts WHERE state = 'pending') AS pending_conflicts,
      (SELECT COUNT(*)::int FROM approval_requests WHERE state = 'pending') AS pending_approvals,
      (SELECT COUNT(*)::int FROM diagnostics WHERE status = 'new') AS open_diagnostics,
      (SELECT COUNT(*)::int FROM files WHERE scan_state = 'pending') AS pending_file_scans
  `);

  const integrityResult = await db.query(`
    SELECT
      (SELECT COUNT(*)::int FROM (
        SELECT journal_entry_id
        FROM journal_lines
        GROUP BY journal_entry_id
        HAVING COALESCE(SUM(debit_piasters), 0) <> COALESCE(SUM(credit_piasters), 0)
      ) u) AS unbalanced_journals,
      (SELECT COUNT(*)::int FROM sessions WHERE revoked_at IS NULL AND expires_at < NOW()) AS expired_active_sessions,
      (SELECT COUNT(*)::int FROM maintenance_cards c WHERE c.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM machines m WHERE m.id = c.machine_id)) AS orphan_cards
  `);

  const counts = countsResult.rows[0] ?? {};
  const integrity = integrityResult.rows[0] ?? {};
  const checks = Object.freeze([
    {
      id: 'db_connectivity',
      label: 'اتصال قاعدة بيانات V3 المعزولة',
      status: dbLatencyMs < 1500 ? 'ok' : 'warning',
      detail: `${dbCheck.rows[0]?.database_name ?? 'unknown'} · ${dbLatencyMs}ms`
    },
    {
      id: 'journal_balance',
      label: 'توازن القيود المحاسبية',
      status: (integrity.unbalanced_journals ?? 0) === 0 ? 'ok' : 'critical',
      detail: `قيود غير متوازنة: ${integrity.unbalanced_journals ?? 0}`
    },
    {
      id: 'orphan_cards',
      label: 'سلامة ربط كروت الصيانة بالماكينات',
      status: (integrity.orphan_cards ?? 0) === 0 ? 'ok' : 'warning',
      detail: `كروت بدون ماكينة: ${integrity.orphan_cards ?? 0}`
    },
    {
      id: 'sync_conflicts',
      label: 'التعارضات وطلبات الاعتماد المعلقة',
      status: ((counts.pending_conflicts ?? 0) + (counts.pending_approvals ?? 0)) === 0 ? 'ok' : 'warning',
      detail: `تعارضات: ${counts.pending_conflicts ?? 0} · اعتمادات: ${counts.pending_approvals ?? 0}`
    },
    {
      id: 'file_scans',
      label: 'حالة فحص الملفات والمرفقات',
      status: (counts.pending_file_scans ?? 0) === 0 ? 'ok' : 'warning',
      detail: `ملفات بانتظار الفحص: ${counts.pending_file_scans ?? 0}`
    }
  ]);

  const overallStatus = checks.some((c) => c.status === 'critical')
    ? 'critical'
    : checks.some((c) => c.status === 'warning')
      ? 'warning'
      : 'healthy';

  return Object.freeze({
    status: overallStatus,
    mode: 'isolated-local-v3',
    externalMonitoring: 'disabled',
    checkedAt: new Date().toISOString(),
    database: {
      name: dbCheck.rows[0]?.database_name ?? null,
      latencyMs: dbLatencyMs,
      schemaVersion: schemaState?.version ?? null,
      schemaFingerprint: schemaState?.fingerprint ?? null,
      schemaAppliedAt: schemaState?.applied_at ?? null
    },
    counts,
    integrity,
    checks
  });
}
