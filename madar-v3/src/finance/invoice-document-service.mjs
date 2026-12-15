import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import {
  escapeHtml, formatArabicDate, formatArabicDateTime, loadArabicFont,
  renderArabicHtmlToPdf, wrapArabicDocumentHtml
} from '../core/document-pdf-service.mjs';
import { listCustomerSalesStatement } from './sales-invoice-service.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STATUS_LABELS = Object.freeze({
  draft: 'مسودة', pending_approval: 'بانتظار الاعتماد', issued: 'صادرة / غير مدفوعة',
  partially_paid: 'مدفوعة جزئيًا', paid: 'مدفوعة بالكامل', overpaid: 'زائدة التحصيل', cancelled: 'ملغاة', reversed: 'معكوسة'
});

function requireFinanceAdmin(principal) {
  if (!principal || principal.role !== 'admin') {
    throw new DomainError('FINANCE_FORBIDDEN', 403, 'مستندات البيع متاحة للأدمن المالي المعتمد فقط.');
  }
  const perms = new Set(principal.permissionCodes ?? principal.permissions ?? []);
  if (!perms.has('finance.manage') && !perms.has('users.manage')) {
    throw new DomainError('FINANCE_FORBIDDEN', 403, 'مستندات البيع متاحة للأدمن المالي المعتمد فقط.');
  }
}

function formatMoney(piasters) {
  const value = Number(piasters ?? 0) / 100;
  return `${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ج.م`;
}

function formatQuantity(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value ?? '');
  return Number.isInteger(num) ? String(num) : String(Number(num.toFixed(4)));
}

export async function getSalesInvoiceDocument(db, principal, invoiceId, requestedVersion) {
  requireFinanceAdmin(principal);
  if (!UUID_RE.test(invoiceId ?? '')) throw new DomainError('SALES_INVOICE_ID_INVALID', 400, 'معرّف الفاتورة غير صالح.');
  if (!db || typeof db.query !== 'function') throw new TypeError('invoice document requires a database query adapter');
  if (requestedVersion !== undefined && (!Number.isSafeInteger(requestedVersion) || requestedVersion < 1)) {
    throw new DomainError('SALES_INVOICE_VERSION_INVALID', 400, 'رقم إصدار الفاتورة غير صالح.');
  }
  const invoiceResult = await db.query(`
    SELECT i.id, i.document_number, i.kind, i.status, i.currency,
      i.subtotal_piasters::text AS subtotal_piasters, i.discount_piasters::text AS discount_piasters,
      i.tax_piasters::text AS tax_piasters, i.total_piasters::text AS total_piasters,
      i.due_date::text AS due_date, i.issued_at, i.created_at, i.version AS entity_version,
      c.id AS client_id, c.client_code, c.name AS client_name, c.name_ar AS client_name_ar, c.phone AS client_phone,
      v.version AS latest_version, v.snapshot AS latest_snapshot
    FROM invoices i
    LEFT JOIN clients c ON c.id=i.client_id
    LEFT JOIN LATERAL (
       SELECT version,snapshot FROM invoice_versions
       WHERE invoice_id=i.id AND ($2::integer IS NULL OR version=$2)
       ORDER BY version DESC LIMIT 1
    ) v ON TRUE
    WHERE i.id=$1 AND i.kind='sales' AND i.deleted_at IS NULL
  `, [invoiceId, requestedVersion ?? null]);
  const row = invoiceResult.rows[0];
  if (!row) throw new DomainError('SALES_INVOICE_NOT_FOUND', 404, 'الفاتورة مش موجودة.');
  const itemsResult = await db.query(`
    SELECT id, description, quantity::text AS quantity, unit_price_piasters::text AS unit_price_piasters,
      line_total_piasters::text AS line_total_piasters, tax_rate::text AS tax_rate, display_position
    FROM invoice_items WHERE invoice_id=$1 ORDER BY display_position ASC, id ASC
  `, [invoiceId]);
  const paidResult = await db.query(`
    SELECT COALESCE(SUM(a.amount_piasters),0)::text AS paid_piasters
    FROM payment_allocations a JOIN payments p ON p.id=a.payment_id AND p.status='posted'
    WHERE a.invoice_id=$1
  `, [invoiceId]);
  const snapshot = row.latest_snapshot && typeof row.latest_snapshot === 'object' ? row.latest_snapshot : {};
  if (!row.latest_snapshot) throw new DomainError('SALES_INVOICE_VERSION_NOT_FOUND', 404, 'إصدار الفاتورة المطلوب مش موجود.');
  const linkage = snapshot.linkage && typeof snapshot.linkage === 'object' ? snapshot.linkage : {};
  const total = Number(row.total_piasters);
  const paid = Number(paidResult.rows[0]?.paid_piasters ?? 0);
  const status = paid > total && row.status === 'paid' ? 'overpaid' : row.status;
  const revisionItems = snapshot.revision && Array.isArray(snapshot.items) ? snapshot.items : null;
  const items = itemsResult.rows.map((item, index) => Object.freeze({
    id: item.id, description: revisionItems?.[index]?.description ?? item.description, quantity: formatQuantity(item.quantity),
    unitPricePiasters: Number(item.unit_price_piasters), lineTotalPiasters: Number(item.line_total_piasters),
    taxRate: item.tax_rate
  }));
  return Object.freeze({
    id: row.id, documentNumber: row.document_number, kind: row.kind, status,
    entityVersion: Number(row.entity_version),
    statusLabel: STATUS_LABELS[status] ?? status, currency: row.currency,
    subtotalPiasters: Number(row.subtotal_piasters), discountPiasters: Number(row.discount_piasters),
    taxPiasters: Number(row.tax_piasters), totalPiasters: total, paidPiasters: paid,
    remainingPiasters: total - paid,
    dueDate: row.due_date, issuedAt: row.issued_at, createdAt: row.created_at,
    client: Object.freeze({
      id: row.client_id, code: row.client_code, name: row.client_name_ar || row.client_name,
      nameEn: row.client_name, phone: row.client_phone
    }),
    items: Object.freeze(items),
    linkage: Object.freeze({
      source: linkage.source ?? null, quotationId: linkage.quotationId ?? null,
      quoteVersionId: linkage.quoteVersionId ?? null, workOrderId: linkage.workOrderId ?? null,
      extraCostId: linkage.extraCostId ?? null, approvalId: linkage.approvalId ?? null,
      relatedInvoiceId: linkage.relatedInvoiceId ?? null
    }),
    cancellation: snapshot.cancellation && typeof snapshot.cancellation === 'object'
      ? Object.freeze({ ...snapshot.cancellation }) : null,
    revision: snapshot.revision && typeof snapshot.revision === 'object' ? Object.freeze({ ...snapshot.revision }) : null,
    versionNumber: Number(row.latest_version),
    autoNumbered: snapshot.autoNumbered === true
  });
}

export async function listSalesInvoiceVersions(db, principal, invoiceId) {
  requireFinanceAdmin(principal);
  if (!UUID_RE.test(invoiceId ?? '')) throw new DomainError('SALES_INVOICE_ID_INVALID', 400, 'معرّف الفاتورة غير صالح.');
  if (!db || typeof db.query !== 'function') throw new TypeError('invoice versions require a database query adapter');
  const invoice = await db.query("SELECT id FROM invoices WHERE id=$1 AND kind='sales' AND deleted_at IS NULL", [invoiceId]);
  if (!invoice.rows[0]) throw new DomainError('SALES_INVOICE_NOT_FOUND', 404, 'الفاتورة مش موجودة.');
  const result = await db.query(`
    SELECT version,reason,changed_at
    FROM invoice_versions WHERE invoice_id=$1
    ORDER BY version DESC
  `, [invoiceId]);
  return Object.freeze({
    invoiceId,
    versions: Object.freeze(result.rows.map((row) => Object.freeze({
      version: Number(row.version), reason: row.reason, changedAt: row.changed_at
    })))
  });
}

export async function buildSalesInvoiceHtml(invoice, options = {}) {
  const font = options.fontBase64 ? { toString: () => options.fontBase64 } : await loadArabicFont();
  const fontBase64 = typeof font === 'string' ? font : font.toString('base64');
  const rows = invoice.items.map((item, index) => `<tr>
    <td class="num">${index + 1}</td>
    <td>${escapeHtml(item.description)}</td>
    <td class="num">${escapeHtml(item.quantity)}</td>
    <td class="num">${escapeHtml(formatMoney(item.unitPricePiasters))}</td>
    <td class="num">${escapeHtml(formatMoney(item.lineTotalPiasters))}</td>
  </tr>`).join('');
  const body = `
    <header class="doc-header">
      <div>
        <div class="brand">MADAR V3 · مدار</div>
        <h1>فاتورة بيع</h1>
        <p class="muted">رقم المستند: <span class="ltr">${escapeHtml(invoice.documentNumber)}</span></p>
        <p class="muted">تاريخ الإصدار: ${escapeHtml(formatArabicDate(invoice.issuedAt ?? invoice.createdAt))}</p>
        ${invoice.revision ? `<p class="muted">إصدار مراجعة موثق: ${escapeHtml(invoice.versionNumber)} · ${escapeHtml(invoice.revision.reason)}</p>` : ''}
        ${invoice.dueDate ? `<p class="muted">تاريخ الاستحقاق: ${escapeHtml(formatArabicDate(invoice.dueDate))}</p>` : ''}
        <p><span class="badge">${escapeHtml(invoice.statusLabel)}</span>${invoice.autoNumbered ? ' <span class="badge">صادرة تلقائيًا من اعتماد عرض</span>' : ''}</p>
      </div>
      <div style="text-align:left">
        <p class="muted">الإجمالي</p>
        <p class="doc-total ltr">${escapeHtml(formatMoney(invoice.totalPiasters))}</p>
        <p class="muted">المدفوع: <span class="ltr">${escapeHtml(formatMoney(invoice.paidPiasters))}</span></p>
        <p class="muted">المتبقي: <span class="ltr">${escapeHtml(formatMoney(invoice.remainingPiasters))}</span></p>
      </div>
    </header>
    <section class="summary">
      <div><span>العميل</span><strong>${escapeHtml(invoice.client?.name || 'عميل نقدي')}</strong></div>
      <div><span>كود العميل</span><span class="ltr">${escapeHtml(invoice.client?.code || '—')}</span></div>
      ${invoice.client?.phone ? `<div><span>الهاتف</span><span class="ltr">${escapeHtml(invoice.client.phone)}</span></div>` : ''}
      ${invoice.linkage?.quotationId ? `<div><span>عرض السعر المرتبط</span><span class="ltr">${escapeHtml(invoice.linkage.quotationId)}</span></div>` : ''}
      ${invoice.linkage?.workOrderId ? `<div><span>أمر الورشة المرتبط</span><span class="ltr">${escapeHtml(invoice.linkage.workOrderId)}</span></div>` : ''}
    </section>
    <h2>بنود الفاتورة</h2>
    <table>
      <thead><tr><th class="num">#</th><th>الوصف</th><th class="num">الكمية</th><th class="num">سعر الوحدة</th><th class="num">الإجمالي</th></tr></thead>
      <tbody>${rows || '<tr><td colspan="5">لا توجد بنود.</td></tr>'}</tbody>
    </table>
    <section class="summary">
      <div><span>الإجمالي قبل الخصم</span><span class="ltr">${escapeHtml(formatMoney(invoice.subtotalPiasters))}</span></div>
      <div><span>الخصم</span><span class="ltr">${escapeHtml(formatMoney(invoice.discountPiasters))}</span></div>
      <div><span>الضريبة</span><span class="ltr">${escapeHtml(formatMoney(invoice.taxPiasters))}</span></div>
      <div class="grand"><span>الإجمالي النهائي</span><span class="ltr">${escapeHtml(formatMoney(invoice.totalPiasters))}</span></div>
      <div><span>المدفوع</span><span class="ltr">${escapeHtml(formatMoney(invoice.paidPiasters))}</span></div>
      <div><span>المتبقي</span><span class="ltr">${escapeHtml(formatMoney(invoice.remainingPiasters))}</span></div>
    </section>
    ${invoice.cancellation ? `<section class="summary">
      <h2>ملحق إلغاء موثق · ${escapeHtml(invoice.cancellation.type)}</h2>
      <div><span>تاريخ الإلغاء</span><span>${escapeHtml(formatArabicDate(invoice.cancellation.cancellationDate))}</span></div>
      <div><span>المبلغ المردود</span><span class="ltr">${escapeHtml(formatMoney(invoice.cancellation.refundedPiasters))}</span></div>
      <div><span>المحتفظ به</span><span class="ltr">${escapeHtml(formatMoney(invoice.cancellation.retainedPiasters))}</span></div>
      <div><span>التكلفة الفعلية المسجلة</span><span class="ltr">${escapeHtml(formatMoney(invoice.cancellation.actualCostPiasters))}</span></div>
      <div><span>سبب الإلغاء</span><span>${escapeHtml(invoice.cancellation.reason)}</span></div>
    </section>` : ''}
    <p class="footer">مستند صادر محليًا من MADAR V3 · تم توليده في ${escapeHtml(formatArabicDateTime(new Date().toISOString()))} · إعادة التوليد لا تنشئ فاتورة جديدة ولا تغيّر رقمها أو قيمتها.</p>`;
  return wrapArabicDocumentHtml({ title: `فاتورة بيع ${invoice.documentNumber}`, fontBase64, body });
}

export async function renderSalesInvoicePdf(db, principal, invoiceId, version) {
  const invoice = await getSalesInvoiceDocument(db, principal, invoiceId, version);
  const html = await buildSalesInvoiceHtml(invoice);
  const bytes = await renderArabicHtmlToPdf(html, { errorCode: 'SALES_INVOICE_PDF_FAILED' });
  return Object.freeze({ bytes, documentNumber: invoice.documentNumber, invoiceId: invoice.id });
}

export async function buildCustomerSalesStatementHtml(statement, options = {}) {
  const font = options.fontBase64 ? { toString: () => options.fontBase64 } : await loadArabicFont();
  const fontBase64 = typeof font === 'string' ? font : font.toString('base64');
  const invoices = statement.invoices ?? [];
  const payments = statement.payments ?? [];
  const files = statement.files ?? [];
  const invoiceRows = invoices.map((row) => `<tr>
    <td class="ltr">${escapeHtml(row.documentNumber)}</td><td>${escapeHtml(row.status)}</td>
    <td>${escapeHtml(formatArabicDate(row.issuedAt))}</td><td>${escapeHtml(row.dueDate ? formatArabicDate(row.dueDate) : '—')}</td>
    <td class="num">${escapeHtml(formatMoney(row.totalPiasters))}${row.cancellation ? `<br><small>الأصل: ${escapeHtml(formatMoney(row.originalTotalPiasters))}</small>` : ''}</td><td class="num">${escapeHtml(formatMoney(row.paidPiasters))}${row.refundedPiasters ? `<br><small>مردود: ${escapeHtml(formatMoney(row.refundedPiasters))}</small>` : ''}</td>
    <td class="num">${escapeHtml(formatMoney(row.remainingPiasters))}</td></tr>`).join('');
  const paymentRows = payments.map((row) => `<tr>
    <td class="ltr">${escapeHtml(row.receiptNumber || (row.activityKind === 'refund' ? 'مردود نقدي' : '—'))}</td><td>${escapeHtml(formatArabicDate(row.receivedAt))}</td>
    <td>${escapeHtml(row.activityKind === 'refund' ? 'استرداد نقدي' : 'تحصيل')} · ${escapeHtml(row.status)}</td><td class="num">${row.activityKind === 'refund' ? '−' : ''}${escapeHtml(formatMoney(row.amountPiasters))}</td>
    <td>${escapeHtml((row.allocations ?? []).map((item) => `${item.invoiceId}: ${formatMoney(item.amountPiasters)}`).join('، ') || 'غير موزع')}</td></tr>`).join('');
  const fileRows = files.map((row) => `<tr>
    <td class="ltr">${escapeHtml(row.displayName || row.fileId)}</td>
    <td class="ltr">${escapeHtml(invoices.find((invoice) => invoice.id === row.invoiceId)?.documentNumber || '—')}</td>
    <td>${escapeHtml(row.scanState)}</td>
    <td class="num">${escapeHtml(String(row.byteSize))}</td>
    <td class="ltr">${escapeHtml(row.sha256)}</td></tr>`).join('');
  const body = `
    <header class="doc-header"><div><div class="brand">MADAR V3 · مدار</div><h1>كشف حساب عميل</h1>
      <p>العميل: ${escapeHtml(statement.client?.name_ar || statement.client?.name || '—')}</p>
      <p class="ltr">تاريخ الإصدار: ${escapeHtml(formatArabicDateTime(new Date().toISOString()))}</p>
      </div><div><p>${statement.balancePiasters < 0 ? 'رصيد دائن للعميل' : 'الرصيد المستحق'}</p><p class="doc-total ltr">${escapeHtml(formatMoney(Math.abs(statement.balancePiasters)))}</p></div></header>
    <h2>الفواتير</h2><table><thead><tr><th>رقم المستند</th><th>الحالة</th><th>الإصدار</th><th>الاستحقاق</th><th>الإجمالي</th><th>المدفوع</th><th>المتبقي</th></tr></thead>
      <tbody>${invoiceRows || '<tr><td colspan="7">لا توجد فواتير.</td></tr>'}</tbody></table>
    <h2>التحصيلات وسندات القبض</h2><table><thead><tr><th>السند</th><th>التاريخ</th><th>الحالة</th><th>المبلغ</th><th>التوزيع</th></tr></thead>
      <tbody>${paymentRows || '<tr><td colspan="5">لا توجد تحصيلات.</td></tr>'}</tbody></table>
    <h2>ملفات الفواتير المرفقة</h2><table><thead><tr><th>اسم الملف</th><th>الفاتورة</th><th>فحص الملف</th><th>الحجم (بايت)</th><th>SHA-256</th></tr></thead>
      <tbody>${fileRows || '<tr><td colspan="5">لا توجد ملفات مرتبطة بفواتير العميل.</td></tr>'}</tbody></table>
    <p class="footer">كشف محلي للعرض والمراجعة؛ لا ينشئ حركة مالية ولا يرسل المستند تلقائيًا.</p>`;
  return wrapArabicDocumentHtml({ title: 'كشف حساب عميل', fontBase64, body });
}

export async function renderCustomerSalesStatementPdf(db, principal, clientId) {
  const statement = await listCustomerSalesStatement(db, principal, clientId);
  const html = await buildCustomerSalesStatementHtml(statement);
  const bytes = await renderArabicHtmlToPdf(html, { errorCode: 'SALES_STATEMENT_PDF_FAILED' });
  return Object.freeze({ bytes, clientId, invoiceCount: statement.invoices.length });
}

export async function recordManualInvoiceResend(db, principal, invoiceId) {
  requireFinanceAdmin(principal);
  if (!UUID_RE.test(invoiceId ?? '')) throw new DomainError('SALES_INVOICE_ID_INVALID', 400, 'معرّف الفاتورة غير صالح.');
  if (!db || typeof db.transaction !== 'function') throw new TypeError('invoice resend requires a transactional adapter');
  return db.transaction(async (tx) => {
    const found = await tx.query("SELECT id, document_number FROM invoices WHERE id=$1 AND kind='sales' AND deleted_at IS NULL", [invoiceId]);
    const invoice = found.rows[0];
    if (!invoice) throw new DomainError('SALES_INVOICE_NOT_FOUND', 404, 'الفاتورة مش موجودة.');
    const actorId = UUID_RE.test(principal.userId ?? '') ? principal.userId : null;
    const deviceId = UUID_RE.test(principal.deviceId ?? '') ? principal.deviceId : null;
    const pdfPath = `/api/v3/sales/invoices/${invoice.id}/pdf`;
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1,$2,$3,NULL,'sales.invoice.resent_manually','invoice',$4,NOW(),$5::jsonb)
    `, [randomUUID(), actorId, deviceId, invoice.id, JSON.stringify({
      documentNumber: invoice.document_number, pdfPath, channel: 'manual_local', externalSend: false
    })]);
    if (actorId) {
      await tx.query(`
        INSERT INTO notifications (id, recipient_user_id, app_code, event_type, payload, created_at, operation_id)
        VALUES ($1,$2,'web','sales.invoice.manual_resend_ready',$3::jsonb,NOW(),$4)
      `, [randomUUID(), actorId, JSON.stringify({ invoiceId: invoice.id, documentNumber: invoice.document_number, pdfPath }), randomUUID()]);
    }
    return Object.freeze({
      status: 'recorded', invoiceId: invoice.id, documentNumber: invoice.document_number,
      pdfPath, sentExternally: false, manualOnly: true
    });
  });
}
