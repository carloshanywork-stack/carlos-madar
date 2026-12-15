import { DomainError } from '../core/api-errors.mjs';

function assertAuthenticated(principal) {
  if (!principal?.userId) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
}

function assertFinanceOrAdmin(principal) {
  assertAuthenticated(principal);
  const perms = new Set(principal.permissionCodes ?? principal.permissions ?? []);
  if (!perms.has('finance.manage') && !perms.has('users.manage')) {
    throw new DomainError('FORBIDDEN', 403, 'البيانات المالية متاحة للإدارة المالية فقط.');
  }
}

export async function getDashboardOverview(db, principal) {
  assertAuthenticated(principal);
  const perms = new Set(principal.permissionCodes ?? principal.permissions ?? []);
  const canSeeFinance = perms.has('finance.manage') || perms.has('users.manage');

  const ops = await db.query(`
    SELECT
      (SELECT COUNT(*)::int FROM clients WHERE deleted_at IS NULL) AS clients,
      (SELECT COUNT(*)::int FROM areas WHERE deleted_at IS NULL) AS areas,
      (SELECT COUNT(*)::int FROM sites) AS sites,
      (SELECT COUNT(*)::int FROM machines WHERE deleted_at IS NULL) AS machines,
      (SELECT COUNT(*)::int FROM maintenance_cycles WHERE status IN ('open', 'in_progress')) AS active_cycles,
      (SELECT COUNT(*)::int FROM maintenance_cards WHERE deleted_at IS NULL AND status IN ('pending', 'assigned', 'in_progress')) AS open_cards,
      (SELECT COUNT(*)::int FROM visits WHERE outcome = 'completed') AS completed_visits,
      (SELECT COUNT(*)::int FROM workshop_orders WHERE status = 'queued') AS wk_queued,
      (SELECT COUNT(*)::int FROM workshop_orders WHERE status = 'in_progress') AS wk_in_progress,
      (SELECT COUNT(*)::int FROM workshop_orders WHERE status = 'ready') AS wk_ready,
      (SELECT COUNT(*)::int FROM workshop_orders WHERE status = 'delivered') AS wk_delivered,
      (SELECT COUNT(*)::int FROM conflicts WHERE state = 'pending') AS pending_conflicts,
      (SELECT COUNT(*)::int FROM approval_requests WHERE state = 'pending') AS pending_approvals
  `);

  let finance = null;
  if (canSeeFinance) {
    const fin = await db.query(`
      SELECT
        (SELECT COUNT(*)::int FROM invoices WHERE deleted_at IS NULL) AS invoice_count,
        (SELECT COALESCE(SUM(total_piasters), 0)::bigint FROM invoices WHERE deleted_at IS NULL) AS invoice_total_piasters,
        (SELECT COALESCE(SUM(total_piasters), 0)::bigint FROM invoices WHERE deleted_at IS NULL AND status = 'paid') AS invoice_paid_piasters,
        (SELECT COALESCE(SUM(amount_piasters), 0)::bigint FROM treasury_entries WHERE status = 'posted' AND direction = 'in') AS treasury_in_piasters,
        (SELECT COALESCE(SUM(amount_piasters), 0)::bigint FROM treasury_entries WHERE status = 'posted' AND direction = 'out') AS treasury_out_piasters
    `);
    const row = fin.rows[0] ?? {};
    finance = {
      invoiceCount: row.invoice_count ?? 0,
      invoiceTotalPiasters: Number(row.invoice_total_piasters ?? 0),
      invoicePaidPiasters: Number(row.invoice_paid_piasters ?? 0),
      treasuryInPiasters: Number(row.treasury_in_piasters ?? 0),
      treasuryOutPiasters: Number(row.treasury_out_piasters ?? 0),
      treasuryNetPiasters: Number(row.treasury_in_piasters ?? 0) - Number(row.treasury_out_piasters ?? 0)
    };
  }

  return Object.freeze({
    operations: ops.rows[0] ?? {},
    finance,
    generatedAt: new Date().toISOString()
  });
}

export async function listSalesInvoicesOverview(db, principal, { status = '', limit = 50 } = {}) {
  assertFinanceOrAdmin(principal);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50));
  const allowed = new Set(['draft', 'pending_approval', 'issued', 'partially_paid', 'paid', 'overpaid', 'cancelled', 'reversed']);
  const params = [];
  let where = 'i.deleted_at IS NULL';
  if (status === 'overpaid') {
    where += ` AND i.status='paid' AND COALESCE(paid.amount_piasters,0)>i.total_piasters`;
  } else if (status && allowed.has(status)) {
    params.push(status);
    where += ` AND i.status = $${params.length}`;
  }
  params.push(safeLimit);
  const res = await db.query(`
     SELECT i.id, i.document_number, i.kind,
            CASE WHEN i.status='paid' AND COALESCE(paid.amount_piasters,0)>i.total_piasters THEN 'overpaid' ELSE i.status END AS status,
            i.currency,
           i.subtotal_piasters, i.discount_piasters, i.tax_piasters, i.total_piasters,
           i.due_date, i.issued_at, i.created_at,
           c.id AS client_id, c.name AS client_name, c.client_code,
            q.id AS quotation_id, q.display_number AS quotation_number,
            wo.id AS work_order_id, wo.display_number AS work_order_number,
            COALESCE(paid.amount_piasters,0)::text AS paid_piasters,
             (i.total_piasters-COALESCE(paid.amount_piasters,0))::text AS remaining_piasters,
            (COALESCE(v.snapshot->'linkage'->>'extraCostId', v.snapshot->>'extraCostId')) AS extra_cost_id
    FROM invoices i
    LEFT JOIN clients c ON c.id = i.client_id
    LEFT JOIN LATERAL (
      SELECT snapshot FROM invoice_versions WHERE invoice_id=i.id ORDER BY version DESC LIMIT 1
    ) v ON TRUE
    LEFT JOIN quotations q ON q.id = NULLIF(COALESCE(v.snapshot->'linkage'->>'quotationId', v.snapshot->>'quotationId'),'')::uuid
    LEFT JOIN workshop_orders wo ON wo.id = NULLIF(COALESCE(v.snapshot->'linkage'->>'workOrderId', v.snapshot->>'workOrderId'),'')::uuid
    LEFT JOIN LATERAL (
      SELECT SUM(pa.amount_piasters)::bigint AS amount_piasters
      FROM payment_allocations pa JOIN payments p ON p.id=pa.payment_id AND p.status='posted'
      WHERE pa.invoice_id=i.id
    ) paid ON TRUE
    WHERE ${where}
    ORDER BY i.created_at DESC, i.document_number DESC
    LIMIT $${params.length}
  `, params);
  return Object.freeze({ invoices: res.rows.map((row) => Object.freeze({
    ...row,
    invoice_pdf_path: `/api/v3/sales/invoices/${row.id}/pdf`
  })) });
}

export async function listWorkshopExtraCosts(db, principal, { limit = 100 } = {}) {
  assertAuthenticated(principal);
  const perms = new Set(principal.permissionCodes ?? principal.permissions ?? []);
  if (!perms.has('finance.manage') && !perms.has('users.manage') && !perms.has('workshop.production')) {
    throw new DomainError('FORBIDDEN', 403, 'مصروفات الورشة الإضافية متاحة للإدارة المعتمدة فقط.');
  }
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
  const res = await db.query(`
    SELECT oec.id, oec.workshop_order_id, wo.display_number AS work_order_number,
      wo.status AS work_order_status, q.id AS quotation_id, q.display_number AS quotation_number,
      q.client_id, c.name AS client_name, oec.category,
      oec.amount_piasters::text AS amount_piasters, oec.entered_by, e.full_name AS entered_by_name,
      oec.approved_by, oec.occurred_at,
      al.after_data AS distribution, inv.id AS additional_invoice_id, inv.document_number AS additional_invoice_number
    FROM order_extra_costs oec
    JOIN workshop_orders wo ON wo.id=oec.workshop_order_id
    JOIN quote_versions qv ON qv.id=wo.approved_quote_version_id
    JOIN quotations q ON q.id=qv.quotation_id
    LEFT JOIN clients c ON c.id=q.client_id
    LEFT JOIN employees e ON e.id=(SELECT employee_id FROM users WHERE id=oec.entered_by)
    LEFT JOIN LATERAL (
      SELECT after_data FROM audit_log
      WHERE entity_type='order_extra_cost' AND entity_id=oec.id AND action='workshop.extra-cost.approved'
      ORDER BY occurred_at DESC LIMIT 1
    ) al ON TRUE
    LEFT JOIN invoices inv ON inv.id = NULLIF(al.after_data->>'additionalInvoiceId','')::uuid
    ORDER BY (oec.approved_by IS NULL) DESC, oec.occurred_at DESC
    LIMIT $1
  `, [safeLimit]);
  const items = res.rows.map((row) => {
    const dist = row.distribution && typeof row.distribution === 'object' ? row.distribution : null;
    const amount = Number(row.amount_piasters);
    const customerShare = dist ? Number(dist.customerSharePiasters ?? 0) : null;
    const companyShare = dist ? Number(dist.companySharePiasters ?? amount - customerShare) : null;
    return Object.freeze({
      id: row.id, workshopOrderId: row.workshop_order_id, workOrderNumber: row.work_order_number,
      workOrderStatus: row.work_order_status, quotationId: row.quotation_id,
      quotationNumber: row.quotation_number, clientId: row.client_id, clientName: row.client_name,
      category: row.category, amountPiasters: amount, enteredBy: row.entered_by,
      enteredByName: row.entered_by_name, approved: Boolean(row.approved_by),
      approvedBy: row.approved_by, occurredAt: row.occurred_at,
      customerSharePiasters: customerShare, companySharePiasters: companyShare,
      profitImpactPiasters: dist ? Number(dist.profitImpactPiasters ?? -(companyShare ?? amount)) : null,
      chargeMode: dist?.chargeMode ?? null,
      additionalInvoiceId: row.additional_invoice_id,
      additionalInvoiceNumber: row.additional_invoice_number,
      additionalInvoicePdfPath: row.additional_invoice_id ? `/api/v3/sales/invoices/${row.additional_invoice_id}/pdf` : null
    });
  });
  return Object.freeze({ extraCosts: Object.freeze(items) });
}

export async function getTreasuryOverview(db, principal, { limit = 50 } = {}) {
  assertFinanceOrAdmin(principal);
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50));
  const totals = await db.query(`
    SELECT
      COALESCE(SUM(CASE WHEN direction = 'in' THEN amount_piasters ELSE 0 END), 0)::bigint AS total_in_piasters,
      COALESCE(SUM(CASE WHEN direction = 'out' THEN amount_piasters ELSE 0 END), 0)::bigint AS total_out_piasters,
      COUNT(*)::int AS total_entries
    FROM treasury_entries
    WHERE status = 'posted'
  `);
  const recent = await db.query(`
    SELECT id, direction, kind, amount_piasters, source_type, occurred_at, status
    FROM treasury_entries
    ORDER BY occurred_at DESC
    LIMIT $1
  `, [safeLimit]);
  const t = totals.rows[0] ?? {};
  return Object.freeze({
    totals: {
      totalInPiasters: Number(t.total_in_piasters ?? 0),
      totalOutPiasters: Number(t.total_out_piasters ?? 0),
      netPiasters: Number(t.total_in_piasters ?? 0) - Number(t.total_out_piasters ?? 0),
      totalEntries: t.total_entries ?? 0
    },
    entries: recent.rows
  });
}

export async function listWorkshopOrdersAdmin(db, principal, { status = '', limit = 50 } = {}) {
  assertAuthenticated(principal);
  const perms = new Set(principal.permissionCodes ?? principal.permissions ?? []);
  if (!perms.has('workshop.production') && !perms.has('users.manage') && !perms.has('finance.manage')) {
    throw new DomainError('FORBIDDEN', 403, 'قائمة أوامر الورشة مش متاحة لحسابك.');
  }
  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 50));
  const allowed = new Set(['approved', 'queued', 'in_progress', 'quality_review', 'ready', 'delivered', 'cancelled']);
  const params = [];
  let where = '1=1';
  if (status && allowed.has(status)) {
    params.push(status);
    where += ` AND w.status = $${params.length}`;
  }
  params.push(safeLimit);
  const res = await db.query(`
    SELECT w.id, w.display_number, w.status, w.accepted_scope, w.approved_at, w.version,
           e.full_name AS employee_name
    FROM workshop_orders w
    LEFT JOIN employees e ON e.id = w.responsible_employee_id
    WHERE ${where}
    ORDER BY w.approved_at DESC, w.display_number DESC
    LIMIT $${params.length}
  `, params);
  return Object.freeze({ orders: res.rows });
}
