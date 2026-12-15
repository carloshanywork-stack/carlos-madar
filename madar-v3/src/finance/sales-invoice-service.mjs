import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const INVOICE_INPUT_KEYS = new Set(['rangeId', 'number', 'invoiceDate', 'dueDate', 'clientId', 'items', 'discountPiasters', 'discountRateBps', 'taxRateBps']);
const AUTO_INVOICE_INPUT_KEYS = new Set(['invoiceDate', 'dueDate', 'clientId', 'items', 'discountPiasters', 'discountRateBps', 'taxRateBps']);
const PAYMENT_INPUT_KEYS = new Set(['clientId', 'receivedDate', 'amountPiasters', 'allocations']);

function invalid(code, field, message = 'بيانات فاتورة البيع محتاجة مراجعة.') {
  return new DomainError(code, 400, message, field ? { fieldNames: [field] } : undefined);
}

function requireAdmin(actor, { windows = false } = {}) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'finance.manage'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.deviceId ?? '')
      || !UUID_RE.test(actor.operationId ?? '') || !UUID_RE.test(actor.entityId ?? '')
      || (windows && actor.appCode !== 'windows')
      || (!windows && !['web', 'windows', 'admin-android'].includes(actor.appCode))) {
    throw new DomainError('FINANCE_FORBIDDEN', 403, 'إصدار فواتير البيع والتحصيل متاح للأدمن المعتمد فقط.');
  }
}

function assertKeys(input, keys, code) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !keys.has(key))) throw invalid(code, null);
}

function validDate(value, field) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) throw invalid('FINANCE_DATE_INVALID', field, 'التاريخ لازم يكون بصيغة YYYY-MM-DD.');
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value || value.startsWith('0000-')) {
    throw invalid('FINANCE_DATE_INVALID', field, 'التاريخ مش موجود في التقويم.');
  }
  return value;
}

function positiveInteger(value, field, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw invalid('SALES_AMOUNT_INVALID', field);
  return value;
}

function safeNumber(value, field) {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid('SALES_AMOUNT_INVALID', field);
  return Number(value);
}

function decimalQuantity(value, field) {
  const text = typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
  if (typeof text !== 'string' || !/^\d{1,10}(?:\.\d{1,4})?$/.test(text)) throw invalid('SALES_QUANTITY_INVALID', field);
  const [whole, fraction = ''] = text.split('.');
  const scaled = BigInt(whole) * 10_000n + BigInt(fraction.padEnd(4, '0'));
  if (scaled <= 0n || scaled > 9_999_999_999_999_999n) throw invalid('SALES_QUANTITY_INVALID', field);
  return { scaled, sql: `${whole}.${fraction.padEnd(4, '0')}` };
}

function roundMulDiv(value, rate) {
  return (value * rate + 5_000n) / 10_000n;
}

function formatRate(rateBps) {
  return `${Math.floor(rateBps / 10_000)}.${String(rateBps % 10_000).padStart(4, '0')}0`;
}

function requireAutoAdmin(actor) {
  if (!actor || actor.role !== 'admin' || actor.requiredPermission !== 'finance.manage'
      || !UUID_RE.test(actor.userId ?? '') || !UUID_RE.test(actor.deviceId ?? '')
      || !UUID_RE.test(actor.operationId ?? '')
      || !['web', 'windows', 'admin-android'].includes(actor.appCode)) {
    throw new DomainError('FINANCE_FORBIDDEN', 403, 'إصدار فواتير البيع التلقائي متاح للأدمن المالي المعتمد فقط.');
  }
}

function normalizeInvoice(request, { auto = false } = {}) {
  assertKeys(request, auto ? AUTO_INVOICE_INPUT_KEYS : INVOICE_INPUT_KEYS, 'SALES_INVOICE_INPUT_INVALID');
  if (auto) {
    if (!UUID_RE.test(request.clientId ?? '')) throw invalid('SALES_INVOICE_INPUT_INVALID', 'clientId');
  } else if (!UUID_RE.test(request.rangeId ?? '') || !UUID_RE.test(request.clientId ?? '')
      || typeof request.number !== 'string' || !/^\d{1,18}$/.test(request.number)
      || BigInt(request.number) < 1n || BigInt(request.number) > 9_223_372_036_854_775_807n) {
    throw invalid('SALES_INVOICE_INPUT_INVALID', 'rangeId');
  }
  const invoiceDate = validDate(request.invoiceDate, 'invoiceDate');
  const dueDate = request.dueDate === undefined || request.dueDate === null ? null : validDate(request.dueDate, 'dueDate');
  if (dueDate && dueDate < invoiceDate) throw invalid('SALES_DUE_DATE_INVALID', 'dueDate', 'تاريخ الاستحقاق ما ينفعش يسبق تاريخ الفاتورة.');
  if (!Array.isArray(request.items) || request.items.length < 1 || request.items.length > 100) throw invalid('SALES_ITEMS_INVALID', 'items');
  const items = request.items.map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).some((key) => !['description', 'quantity', 'unitPricePiasters'].includes(key))) throw invalid('SALES_ITEMS_INVALID', `items.${index}`);
    const description = typeof item.description === 'string' ? item.description.trim() : '';
    if (description.length < 1 || description.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(description)) throw invalid('SALES_ITEM_DESCRIPTION_INVALID', `items.${index}.description`);
    const quantity = decimalQuantity(item.quantity, `items.${index}.quantity`);
    const unitPricePiasters = positiveInteger(item.unitPricePiasters, `items.${index}.unitPricePiasters`, 9_000_000_000_000_000);
    const lineTotal = (quantity.scaled * BigInt(unitPricePiasters) + 5_000n) / 10_000n;
    if (lineTotal <= 0n) throw invalid('SALES_LINE_TOTAL_INVALID', `items.${index}`);
    return { description, quantity, unitPricePiasters, lineTotal };
  });
  const subtotal = items.reduce((sum, item) => sum + item.lineTotal, 0n);
  safeNumber(subtotal, 'items');
  const hasFixedDiscount = request.discountPiasters !== undefined;
  const hasRateDiscount = request.discountRateBps !== undefined;
  if (hasFixedDiscount && hasRateDiscount) throw invalid('SALES_DISCOUNT_INVALID', 'discountPiasters', 'اختار خصم مبلغ أو نسبة، مش الاتنين.');
  let discountRateBps = null;
  let discount = 0n;
  if (hasFixedDiscount) {
    if (!Number.isSafeInteger(request.discountPiasters) || request.discountPiasters < 0) throw invalid('SALES_DISCOUNT_INVALID', 'discountPiasters');
    discount = BigInt(request.discountPiasters);
  } else if (hasRateDiscount) {
    if (!Number.isSafeInteger(request.discountRateBps) || request.discountRateBps < 0 || request.discountRateBps > 10_000) throw invalid('SALES_DISCOUNT_INVALID', 'discountRateBps');
    discountRateBps = request.discountRateBps;
    discount = roundMulDiv(subtotal, BigInt(discountRateBps));
  }
  if (discount > subtotal) throw invalid('SALES_DISCOUNT_EXCEEDS_SUBTOTAL', 'discountPiasters', 'الخصم أكبر من قيمة الفاتورة قبل الضريبة.');
  let taxRateBps = null;
  if (request.taxRateBps !== undefined && request.taxRateBps !== null) {
    if (!Number.isSafeInteger(request.taxRateBps) || request.taxRateBps < 0 || request.taxRateBps > 10_000) throw invalid('SALES_TAX_RATE_INVALID', 'taxRateBps');
    taxRateBps = request.taxRateBps;
  }

  const allocations = items.map((item, index) => {
    const product = discount * item.lineTotal;
    const base = subtotal === 0n ? 0n : product / subtotal;
    const remainder = subtotal === 0n ? 0n : product % subtotal;
    return { index, base, remainder, net: item.lineTotal - base };
  });
  let remainingDiscount = discount - allocations.reduce((sum, item) => sum + item.base, 0n);
  for (const item of [...allocations].sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1)) {
    if (remainingDiscount === 0n) break;
    item.net -= 1n;
    remainingDiscount -= 1n;
  }
  const netSubtotal = subtotal - discount;
  const tax = taxRateBps === null ? 0n : allocations.reduce((sum, line) => sum + roundMulDiv(line.net, BigInt(taxRateBps)), 0n);
  const total = netSubtotal + tax;
  if (total <= 0n) throw invalid('SALES_TOTAL_INVALID', 'items', 'إجمالي الفاتورة لازم يكون أكبر من صفر.');
  safeNumber(total, 'items');
  return {
    invoiceDate, dueDate, clientId: request.clientId,
    ...(auto ? {} : { rangeId: request.rangeId, number: BigInt(request.number).toString() }),
    items, subtotal: safeNumber(subtotal, 'items'),
    discount: safeNumber(discount, 'discountPiasters'), discountRateBps,
    netSubtotal: safeNumber(netSubtotal, 'items'), tax: safeNumber(tax, 'taxRateBps'),
    taxRateBps, total: safeNumber(total, 'items'), itemNets: allocations.map((item) => safeNumber(item.net, `items.${item.index}`))
  };
}

async function openPeriod(tx, date) {
  const result = await tx.query("SELECT id FROM accounting_periods WHERE month=$1 AND status='open' FOR UPDATE", [date.slice(0, 7)]);
  if (!result.rows[0]) throw new DomainError('ACCOUNTING_PERIOD_CLOSED', 409, 'الفترة المحاسبية مقفولة أو مش موجودة.');
  return result.rows[0].id;
}

async function mappedAccount(tx, key, type) {
  const result = await tx.query(`
    SELECT a.id, a.account_type FROM account_mappings m JOIN accounts a ON a.id=m.account_id
    WHERE m.mapping_key=$1 AND m.approved=TRUE AND a.active=TRUE FOR SHARE OF m, a
  `, [key]);
  if (!result.rows[0] || result.rows[0].account_type !== type) throw new DomainError('FINANCE_ACCOUNT_MAPPING_REQUIRED', 409, 'تعيين حساب محاسبي معتمد مطلوب قبل الحركة.');
  return result.rows[0].id;
}

async function insertJournal(tx, { periodId, sourceType, sourceId, operationId, actor, description, lines }) {
  const debit = lines.reduce((sum, line) => sum + BigInt(line.debit), 0n);
  const credit = lines.reduce((sum, line) => sum + BigInt(line.credit), 0n);
  if (debit <= 0n || debit !== credit) throw new DomainError('JOURNAL_NOT_BALANCED', 409, 'القيد المالي مش متوازن؛ الحركة اتلغت.');
  const entryId = randomUUID();
  await tx.query(`
    INSERT INTO journal_entries (id, period_id, source_type, source_id, event_id, status, occurred_at, posted_at, posted_by, description)
    VALUES ($1,$2,$3,$4,$5,'posted',NOW(),NOW(),$6,$7)
  `, [entryId, periodId, sourceType, sourceId, operationId, actor.userId, description]);
  for (const line of lines) await tx.query(`
    INSERT INTO journal_lines (id, journal_entry_id, account_id, cost_center_id, debit_piasters, credit_piasters, description)
    VALUES ($1,$2,$3,NULL,$4,$5,$6)
  `, [randomUUID(), entryId, line.accountId, line.debit, line.credit, description]);
}

async function audit(tx, actor, action, entityType, afterData) {
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1,$2,$3,$4,$5,$6,$7,NOW(),$8::jsonb)
  `, [randomUUID(), actor.userId, actor.deviceId, actor.operationId, action, entityType, actor.entityId, JSON.stringify(afterData)]);
}

export async function issueSalesInvoice(tx, actor, request) {
  requireAdmin(actor, { windows: true });
  if (actor.entityType !== 'invoice') throw new DomainError('SALES_INVOICE_ENTITY_INVALID', 400, 'نوع العملية مش فاتورة بيع.');
  if (!tx || typeof tx.query !== 'function') throw new TypeError('sales invoice issuance requires a transaction query adapter');
  const invoice = normalizeInvoice(request);
  const year = Number(invoice.invoiceDate.slice(0, 4));
  if (year < 2000 || year > 2200) throw invalid('SALES_INVOICE_YEAR_INVALID', 'invoiceDate');
  const numberResult = await tx.query(`
    SELECT n.id, n.state, n.document_kind, n.year, n.number::text AS number, n.entity_id,
      r.device_id, r.allocated_by, r.revoked_at
    FROM issued_numbers n JOIN number_ranges r ON r.id=n.range_id
    WHERE n.range_id=$1 AND n.document_kind='invoice' AND n.year=$2 AND n.number=$3::bigint
      AND n.entity_id=$4 FOR UPDATE OF n, r
  `, [invoice.rangeId, year, invoice.number, actor.entityId]);
  const reserved = numberResult.rows[0];
  if (!reserved || reserved.state !== 'reserved' || reserved.device_id !== actor.deviceId
      || reserved.allocated_by !== actor.userId || reserved.revoked_at) {
    throw new DomainError('SALES_INVOICE_NUMBER_UNAVAILABLE', 409, 'الفاتورة محتاجة رقمًا محجوزًا ونشطًا على جهاز Windows الحالي.');
  }
  const client = await tx.query("SELECT id, name FROM clients WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE", [invoice.clientId]);
  if (!client.rows[0]) throw new DomainError('SALES_CLIENT_UNAVAILABLE', 409, 'العميل غير موجود أو غير نشط.');
  const periodId = await openPeriod(tx, invoice.invoiceDate);
  const receivable = await mappedAccount(tx, 'accounts_receivable', 'asset');
  const revenue = await mappedAccount(tx, 'sales_revenue', 'revenue');
  const taxPayable = invoice.tax > 0 ? await mappedAccount(tx, 'sales_tax_payable', 'liability') : null;
  const documentNumber = `INV-${year}-${invoice.number.padStart(4, '0')}`;
  const occurredAt = `(($11::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo')`;
  await tx.query(`
    INSERT INTO invoices (id, document_number, kind, client_id, status, subtotal_piasters, discount_piasters,
      discount_rate_bps, tax_piasters, total_piasters, due_date, created_at, created_by, issued_at, issued_by, version)
    VALUES ($1,$2,'sales',$3,'issued',$4,$5,$6,$7,$8,$9,${occurredAt},$10,${occurredAt},$10,1)
  `, [actor.entityId, documentNumber, invoice.clientId, invoice.subtotal, invoice.discount,
    invoice.discountRateBps, invoice.tax, invoice.total, invoice.dueDate, actor.userId, invoice.invoiceDate]);
  for (const [index, item] of invoice.items.entries()) await tx.query(`
    INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price_piasters, line_total_piasters, tax_rate, display_position)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
  `, [randomUUID(), actor.entityId, item.description, item.quantity.sql, item.unitPricePiasters,
    safeNumber(item.lineTotal, `items.${index}`), invoice.taxRateBps === null ? null : formatRate(invoice.taxRateBps), index]);
  const snapshot = {
    type: 'sales_invoice_issue_v1', operationId: actor.operationId, payloadHash: actor.payloadHash,
    documentNumber, invoiceDate: invoice.invoiceDate, dueDate: invoice.dueDate, clientId: invoice.clientId,
    numberRangeId: invoice.rangeId, number: invoice.number,
    subtotalPiasters: invoice.subtotal, discountPiasters: invoice.discount, discountRateBps: invoice.discountRateBps,
    taxPiasters: invoice.tax, taxRateBps: invoice.taxRateBps, totalPiasters: invoice.total,
    items: invoice.items.map((item) => ({ description: item.description, quantity: item.quantity.sql,
      unitPricePiasters: item.unitPricePiasters, lineTotalPiasters: safeNumber(item.lineTotal, 'items') }))
  };
  await tx.query(`
    INSERT INTO invoice_versions (id, invoice_id, version, snapshot, changed_by, changed_at, reason)
    VALUES ($1,$2,1,$3::jsonb,$4,NOW(),'sales invoice issued')
  `, [randomUUID(), actor.entityId, JSON.stringify(snapshot), actor.userId]);
  const lines = [
    { accountId: receivable, debit: invoice.total, credit: 0 },
    { accountId: revenue, debit: 0, credit: invoice.total - invoice.tax }
  ];
  if (invoice.tax > 0) lines.push({ accountId: taxPayable, debit: 0, credit: invoice.tax });
  await insertJournal(tx, { periodId, sourceType: 'sales_invoice', sourceId: actor.entityId,
    operationId: actor.operationId, actor, description: `Sales invoice ${documentNumber}`, lines });
  const numberUpdate = await tx.query("UPDATE issued_numbers SET state='issued' WHERE id=$1 AND state='reserved' RETURNING id", [reserved.id]);
  if (numberUpdate.rows.length !== 1) throw new DomainError('SALES_INVOICE_NUMBER_RACE', 409, 'حالة الرقم اتغيرت أثناء الإصدار؛ الفاتورة ما اتسجلتش.');
  await audit(tx, actor, 'sales.invoice.issued', 'invoice', {
    documentNumber, clientId: invoice.clientId, subtotalPiasters: invoice.subtotal,
    discountPiasters: invoice.discount, taxPiasters: invoice.tax, totalPiasters: invoice.total,
    numberRangeId: invoice.rangeId, number: invoice.number
  });
  const details = { status: 'applied', duplicate: false, invoiceId: actor.entityId,
    documentNumber, totalPiasters: invoice.total, entityVersion: 1 };
  return Object.freeze({ ...details, details });
}

export async function ensureWalkInClient(tx) {
  const existing = await tx.query("SELECT id FROM clients WHERE client_code='WALK-IN' AND deleted_at IS NULL LIMIT 1");
  if (existing.rows[0]) return existing.rows[0].id;
  const id = randomUUID();
  await tx.query(`
    INSERT INTO clients (id, client_code, name, name_ar, status, created_at, updated_at)
    VALUES ($1,'WALK-IN','عميل نقدي','عميل نقدي','active',NOW(),NOW())
  `, [id]);
  return id;
}

export async function issueDirectSalesInvoice(tx, actor, request) {
  requireAutoAdmin(actor);
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw invalid('SALES_INVOICE_INPUT_INVALID', null);
  }
  const allowed = new Set(['clientId', 'invoiceDate', 'dueDate', 'items', 'discountPiasters', 'discountRateBps', 'taxRateBps']);
  if (Object.keys(request).some((key) => !allowed.has(key))) {
    throw invalid('SALES_INVOICE_INPUT_INVALID', null);
  }
  let clientId = request.clientId;
  if (clientId === undefined || clientId === null || clientId === '') {
    clientId = await ensureWalkInClient(tx);
  } else if (!UUID_RE.test(clientId)) {
    throw invalid('SALES_INVOICE_INPUT_INVALID', 'clientId');
  }
  const invoice = await issueAutoNumberedSalesInvoice(tx, actor, { ...request, clientId }, {
    source: 'direct_sale',
    invoiceId: actor.entityId
  });
  const details = {
    status: 'applied',
    duplicate: invoice.duplicate === true,
    entityVersion: 1,
    invoiceId: invoice.invoiceId,
    documentNumber: invoice.documentNumber,
    totalPiasters: invoice.totalPiasters,
    clientId,
    invoicePdfPath: `/api/v3/sales/invoices/${invoice.invoiceId}/pdf`,
    linkage: invoice.linkage
  };
  return Object.freeze({ ...details, details });
}

export async function issueAdditionalSalesInvoice(tx, actor, request) {
  requireAutoAdmin(actor);
  if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some((key) => ![
        'sourceInvoiceId', 'invoiceDate', 'dueDate', 'items',
        'discountPiasters', 'discountRateBps', 'taxRateBps'
      ].includes(key))
      || !UUID_RE.test(request.sourceInvoiceId ?? '')) {
    throw invalid('SALES_ADDITIONAL_INVOICE_INPUT_INVALID', null);
  }
  if (!tx || typeof tx.query !== 'function') throw new TypeError('additional sales invoice requires a transaction query adapter');
  const sourceResult = await tx.query(`
    SELECT id,client_id,status,total_piasters::text AS total_piasters
    FROM invoices WHERE id=$1 AND kind='sales' AND deleted_at IS NULL FOR SHARE
  `, [request.sourceInvoiceId]);
  const source = sourceResult.rows[0];
  if (!source || source.status !== 'paid') {
    throw new DomainError('SALES_ADDITIONAL_INVOICE_REQUIRES_PAID_SOURCE', 409,
      'الفاتورة الإضافية مرتبطة بفاتورة أصلية مسددة بالكامل فقط.');
  }
  const collected = await tx.query(`
    SELECT COALESCE(SUM(a.amount_piasters),0)::text AS amount
    FROM payment_allocations a JOIN payments p ON p.id=a.payment_id AND p.status='posted'
    WHERE a.invoice_id=$1
  `, [source.id]);
  if (BigInt(collected.rows[0]?.amount ?? '0') < BigInt(source.total_piasters)) {
    throw new DomainError('SALES_ADDITIONAL_INVOICE_REQUIRES_PAID_SOURCE', 409,
      'الفاتورة الأصلية لا يظهر سدادها الكامل في سندات التحصيل.');
  }
  const issued = await issueAutoNumberedSalesInvoice(tx, actor, {
    invoiceDate: request.invoiceDate,
    dueDate: request.dueDate,
    clientId: source.client_id,
    items: request.items,
    discountPiasters: request.discountPiasters,
    discountRateBps: request.discountRateBps,
    taxRateBps: request.taxRateBps
  }, { source: 'direct_sale', relatedInvoiceId: source.id, invoiceId: actor.entityId });
  const details = {
    ...(issued.details ?? issued),
    additionalInvoice: true,
    sourceInvoiceId: source.id
  };
  return Object.freeze({ ...issued, additionalInvoice: true, sourceInvoiceId: source.id, details: Object.freeze(details) });
}

export async function revisePaidSalesInvoice(tx, actor, request) {
  requireAdmin(actor);
  if (actor.entityType !== 'invoice') throw new DomainError('SALES_INVOICE_ENTITY_INVALID', 400, 'نوع العملية مش فاتورة بيع.');
  if (!tx || typeof tx.query !== 'function') throw new TypeError('invoice revision requires a transaction query adapter');
  if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some((key) => !['reason', 'itemDescriptions'].includes(key))) {
    throw invalid('SALES_REVISION_INPUT_INVALID', null);
  }
  const reason = typeof request.reason === 'string' ? request.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(reason)) {
    throw invalid('SALES_REVISION_REASON_INVALID', 'reason');
  }
  if (!Array.isArray(request.itemDescriptions) || request.itemDescriptions.length < 1 || request.itemDescriptions.length > 100
      || request.itemDescriptions.some((value) => typeof value !== 'string' || value.trim().length < 1
        || value.trim().length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))) {
    throw invalid('SALES_REVISION_ITEMS_INVALID', 'itemDescriptions');
  }
  const invoiceResult = await tx.query(`
    SELECT id,status,version FROM invoices
    WHERE id=$1 AND kind='sales' AND deleted_at IS NULL FOR UPDATE
  `, [actor.entityId]);
  const invoice = invoiceResult.rows[0];
  if (!invoice || invoice.status !== 'paid') {
    throw new DomainError('SALES_REVISION_REQUIRES_PAID_SOURCE', 409,
      'الإصدار الموثق متاح بعد السداد الكامل فقط؛ استخدم الفاتورة الإضافية لتعديل الرصيد.');
  }
  const rows = await tx.query(`
    SELECT id,description,quantity::text AS quantity,unit_price_piasters::text AS unit_price_piasters,
      line_total_piasters::text AS line_total_piasters,tax_rate::text AS tax_rate,display_position
    FROM invoice_items WHERE invoice_id=$1 ORDER BY display_position,id
  `, [invoice.id]);
  if (rows.rows.length !== request.itemDescriptions.length) {
    throw invalid('SALES_REVISION_ITEMS_INVALID', 'itemDescriptions', 'عدد أو ترتيب البنود لا يطابق المستند الأصلي.');
  }
  const previous = await tx.query(`SELECT version,snapshot FROM invoice_versions
    WHERE invoice_id=$1 ORDER BY version DESC LIMIT 1`, [invoice.id]);
  const priorSnapshot = previous.rows[0]?.snapshot && typeof previous.rows[0].snapshot === 'object'
    ? previous.rows[0].snapshot : {};
  const before = rows.rows.map((row) => row.description);
  const after = request.itemDescriptions.map((value) => value.trim());
  if (before.every((value, index) => value === after[index])) {
    throw invalid('SALES_REVISION_NO_CHANGE', 'itemDescriptions', 'لا يوجد تغيير موثق على وصف البنود.');
  }
  const version = Number(previous.rows[0]?.version ?? 0) + 1;
  const entityVersion = Number(invoice.version) + 1;
  const snapshot = {
    ...priorSnapshot,
    items: rows.rows.map((row, index) => ({
      description: after[index], quantity: row.quantity,
      unitPricePiasters: Number(row.unit_price_piasters), lineTotalPiasters: Number(row.line_total_piasters)
    })),
    revision: {
      type: 'sales_invoice_document_revision_v1',
      version, operationId: actor.operationId, reason,
      beforeDescriptions: before, afterDescriptions: after,
      monetaryValuesUnchanged: true
    }
  };
  await tx.query(`INSERT INTO invoice_versions (id,invoice_id,version,snapshot,changed_by,changed_at,reason)
    VALUES ($1,$2,$3,$4::jsonb,$5,NOW(),$6)`,
  [randomUUID(), invoice.id, version, JSON.stringify(snapshot), actor.userId, reason]);
  await tx.query('UPDATE invoices SET version=$2 WHERE id=$1', [invoice.id, entityVersion]);
  await audit(tx, actor, 'sales.invoice.document_revised', 'invoice', {
    invoiceId: invoice.id, version, reason, beforeDescriptions: before,
    afterDescriptions: after, monetaryValuesUnchanged: true
  });
  const details = {
    status: 'applied', duplicate: false, invoiceId: invoice.id,
    version, reason, monetaryValuesUnchanged: true, entityVersion
  };
  return Object.freeze({ ...details, details });
}

function normalizeLinkage(linkage) {
  const source = typeof linkage?.source === 'string' && ['quotation_approval', 'extra_cost', 'direct_sale'].includes(linkage.source)
    ? linkage.source : 'quotation_approval';
  const out = { source };
  for (const key of ['quotationId', 'quoteVersionId', 'workOrderId', 'extraCostId', 'approvalId', 'relatedInvoiceId']) {
    if (UUID_RE.test(linkage?.[key] ?? '')) out[key] = linkage[key];
  }
  return Object.freeze(out);
}

async function findLinkedInvoice(tx, linkage) {
  if (!linkage.quoteVersionId) return null;
  const result = await tx.query(`
    SELECT i.id, i.document_number, i.total_piasters::text AS total_piasters
    FROM invoices i
    JOIN invoice_versions v ON v.invoice_id=i.id
    WHERE COALESCE(v.snapshot->'linkage'->>'quoteVersionId', v.snapshot->>'quoteVersionId')=$1::text
      AND COALESCE(v.snapshot->'linkage'->>'extraCostId', v.snapshot->>'extraCostId','')=$2::text
      AND i.deleted_at IS NULL
    ORDER BY v.version DESC LIMIT 1
  `, [linkage.quoteVersionId, linkage.extraCostId ?? '']);
  return result.rows[0] ?? null;
}

export async function issueAutoNumberedSalesInvoice(tx, actor, request, linkageInput = {}) {
  requireAutoAdmin(actor);
  if (!tx || typeof tx.query !== 'function') throw new TypeError('sales invoice issuance requires a transaction query adapter');
  const invoice = normalizeInvoice(request, { auto: true });
  const linkage = normalizeLinkage(linkageInput);
  const existingLinked = await findLinkedInvoice(tx, linkage);
  if (existingLinked) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_invoice_number:${Number(invoice.invoiceDate.slice(0, 4))}`]);
    return Object.freeze({
      status: 'applied', duplicate: true, invoiceId: existingLinked.id,
      documentNumber: existingLinked.document_number, totalPiasters: Number(existingLinked.total_piasters),
      entityVersion: 1, linkage
    });
  }
  const year = Number(invoice.invoiceDate.slice(0, 4));
  if (year < 2000 || year > 2200) throw invalid('SALES_INVOICE_YEAR_INVALID', 'invoiceDate');
  const client = await tx.query("SELECT id, name FROM clients WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE", [invoice.clientId]);
  if (!client.rows[0]) throw new DomainError('SALES_CLIENT_UNAVAILABLE', 409, 'العميل غير موجود أو غير نشط.');
  const periodId = await openPeriod(tx, invoice.invoiceDate);
  const receivable = await mappedAccount(tx, 'accounts_receivable', 'asset');
  const revenue = await mappedAccount(tx, 'sales_revenue', 'revenue');
  const taxPayable = invoice.tax > 0 ? await mappedAccount(tx, 'sales_tax_payable', 'liability') : null;

  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_invoice_number:${year}`]);
  const existingNumbers = await tx.query("SELECT document_number FROM invoices WHERE kind='sales' AND document_number LIKE $1", [`INV-${year}-%`]);
  let nextNumber = 1n;
  const prefix = `INV-${year}-`;
  for (const row of existingNumbers.rows) {
    const suffix = String(row.document_number).slice(prefix.length);
    if (/^\d+$/.test(suffix)) {
      const candidate = BigInt(suffix) + 1n;
      if (candidate > nextNumber) nextNumber = candidate;
    }
  }
  const bounds = await tx.query(`
    SELECT
      COALESCE((SELECT MAX(last_number) FROM number_ranges WHERE document_kind='invoice' AND year=$1),0)::text AS range_max,
      COALESCE((SELECT MAX(number) FROM issued_numbers WHERE document_kind='invoice' AND year=$1),0)::text AS issued_max
  `, [year]);
  const boundMax = BigInt(bounds.rows[0]?.range_max ?? '0') > BigInt(bounds.rows[0]?.issued_max ?? '0')
    ? BigInt(bounds.rows[0]?.range_max ?? '0') : BigInt(bounds.rows[0]?.issued_max ?? '0');
  if (boundMax + 1n > nextNumber) nextNumber = boundMax + 1n;
  const number = nextNumber.toString();
  const documentNumber = `INV-${year}-${number.padStart(4, '0')}`;
  const invoiceId = UUID_RE.test(linkageInput?.invoiceId ?? '') ? linkageInput.invoiceId : randomUUID();
  const occurredAt = `(($11::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo')`;
  await tx.query(`
    INSERT INTO invoices (id, document_number, kind, client_id, status, subtotal_piasters, discount_piasters,
      discount_rate_bps, tax_piasters, total_piasters, due_date, created_at, created_by, issued_at, issued_by, version)
    VALUES ($1,$2,'sales',$3,'issued',$4,$5,$6,$7,$8,$9,${occurredAt},$10,${occurredAt},$10,1)
  `, [invoiceId, documentNumber, invoice.clientId, invoice.subtotal, invoice.discount,
    invoice.discountRateBps, invoice.tax, invoice.total, invoice.dueDate, actor.userId, invoice.invoiceDate]);
  for (const [index, item] of invoice.items.entries()) await tx.query(`
    INSERT INTO invoice_items (id, invoice_id, description, quantity, unit_price_piasters, line_total_piasters, tax_rate, display_position)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
  `, [randomUUID(), invoiceId, item.description, item.quantity.sql, item.unitPricePiasters,
    safeNumber(item.lineTotal, `items.${index}`), invoice.taxRateBps === null ? null : formatRate(invoice.taxRateBps), index]);
  const snapshot = {
    type: 'sales_invoice_auto_v1', autoNumbered: true, operationId: actor.operationId,
    documentNumber, invoiceDate: invoice.invoiceDate, dueDate: invoice.dueDate, clientId: invoice.clientId,
    sequence: number, linkage,
    subtotalPiasters: invoice.subtotal, discountPiasters: invoice.discount, discountRateBps: invoice.discountRateBps,
    taxPiasters: invoice.tax, taxRateBps: invoice.taxRateBps, totalPiasters: invoice.total,
    items: invoice.items.map((item) => ({ description: item.description, quantity: item.quantity.sql,
      unitPricePiasters: item.unitPricePiasters, lineTotalPiasters: safeNumber(item.lineTotal, 'items') }))
  };
  await tx.query(`
    INSERT INTO invoice_versions (id, invoice_id, version, snapshot, changed_by, changed_at, reason)
    VALUES ($1,$2,1,$3::jsonb,$4,NOW(),'sales invoice issued automatically')
  `, [randomUUID(), invoiceId, JSON.stringify(snapshot), actor.userId]);
  const lines = [
    { accountId: receivable, debit: invoice.total, credit: 0 },
    { accountId: revenue, debit: 0, credit: invoice.total - invoice.tax }
  ];
  if (invoice.tax > 0) lines.push({ accountId: taxPayable, debit: 0, credit: invoice.tax });
  await insertJournal(tx, { periodId, sourceType: 'sales_invoice', sourceId: invoiceId,
    operationId: actor.operationId, actor, description: `Sales invoice ${documentNumber}`, lines });
  await tx.query(`
    INSERT INTO audit_log (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
    VALUES ($1,$2,$3,$4,$7,'invoice',$5,NOW(),$6::jsonb)
  `, [randomUUID(), actor.userId, actor.deviceId, actor.operationId, invoiceId, JSON.stringify({
    documentNumber, clientId: invoice.clientId, subtotalPiasters: invoice.subtotal,
    discountPiasters: invoice.discount, taxPiasters: invoice.tax, totalPiasters: invoice.total,
    autoNumbered: true, linkage
  }), linkage.relatedInvoiceId ? 'sales.invoice.additional_issued' : 'sales.invoice.issued']);
  const details = { status: 'applied', duplicate: false, invoiceId, documentNumber,
    totalPiasters: invoice.total, entityVersion: 1, linkage };
  return Object.freeze({ ...details, details });
}

function normalizePayment(request) {
  assertKeys(request, PAYMENT_INPUT_KEYS, 'SALES_PAYMENT_INPUT_INVALID');
  if (!UUID_RE.test(request.clientId ?? '') || !Array.isArray(request.allocations)
      || request.allocations.length < 1 || request.allocations.length > 50) throw invalid('SALES_PAYMENT_INPUT_INVALID', 'allocations');
  const receivedDate = validDate(request.receivedDate, 'receivedDate');
  const amountPiasters = positiveInteger(request.amountPiasters, 'amountPiasters', 9_000_000_000_000_000);
  const seen = new Set();
  const allocations = request.allocations.map((allocation, index) => {
    if (!allocation || typeof allocation !== 'object' || Array.isArray(allocation)
        || Object.keys(allocation).some((key) => !['invoiceId', 'amountPiasters'].includes(key))
        || !UUID_RE.test(allocation.invoiceId ?? '') || seen.has(allocation.invoiceId)) throw invalid('SALES_ALLOCATION_INVALID', `allocations.${index}`);
    seen.add(allocation.invoiceId);
    return { invoiceId: allocation.invoiceId, amountPiasters: positiveInteger(allocation.amountPiasters, `allocations.${index}.amountPiasters`) };
  });
  if (allocations.reduce((sum, allocation) => sum + BigInt(allocation.amountPiasters), 0n) !== BigInt(amountPiasters)) {
    throw invalid('SALES_ALLOCATION_TOTAL_MISMATCH', 'allocations', 'لازم توزيع السند يساوي المبلغ بالكامل.');
  }
  return { clientId: request.clientId, receivedDate, amountPiasters, allocations };
}

async function lockTreasury(tx) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['madar_v3_operating_treasury']);
}

export async function collectSalesPayment(tx, actor, request) {
  requireAdmin(actor);
  if (actor.entityType !== 'payment') throw new DomainError('SALES_PAYMENT_ENTITY_INVALID', 400, 'نوع العملية مش سند تحصيل.');
  if (!tx || typeof tx.query !== 'function') throw new TypeError('sales payment requires a transaction query adapter');
  const payment = normalizePayment(request);
  const invoiceIds = payment.allocations.map((item) => item.invoiceId).sort();
  const invoicesResult = await tx.query(`
    SELECT id, client_id, status, total_piasters::text AS total_piasters
    FROM invoices WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE
  `, [invoiceIds]);
  if (invoicesResult.rows.length !== invoiceIds.length) throw new DomainError('SALES_INVOICE_UNAVAILABLE', 409, 'فيه فاتورة مش موجودة أو مش متاحة للتحصيل.');
  const invoices = new Map(invoicesResult.rows.map((row) => [row.id, row]));
  if (invoicesResult.rows.some((row) => row.client_id !== payment.clientId || !['issued', 'partially_paid'].includes(row.status))) {
    throw new DomainError('SALES_INVOICE_UNAVAILABLE', 409, 'الفاتورة لازم تكون نشطة ومملوكة لنفس العميل.');
  }
  const paidResult = await tx.query(`
    SELECT a.invoice_id, COALESCE(SUM(a.amount_piasters),0)::text AS paid
    FROM payment_allocations a JOIN payments p ON p.id=a.payment_id AND p.status='posted'
    WHERE a.invoice_id=ANY($1::uuid[]) GROUP BY a.invoice_id
  `, [invoiceIds]);
  const paid = new Map(paidResult.rows.map((row) => [row.invoice_id, BigInt(row.paid)]));
  for (const allocation of payment.allocations) {
    const invoice = invoices.get(allocation.invoiceId);
    const remaining = BigInt(invoice.total_piasters) - (paid.get(invoice.id) ?? 0n);
    if (remaining <= 0n) {
      throw new DomainError('SALES_INVOICE_UNAVAILABLE', 409, 'الفاتورة مدفوعة أو زائدة التحصيل بالفعل.');
    }
  }
  await lockTreasury(tx);
  const periodId = await openPeriod(tx, payment.receivedDate);
  const cash = await mappedAccount(tx, 'treasury_cash', 'asset');
  const receivable = await mappedAccount(tx, 'accounts_receivable', 'asset');
  const paymentId = actor.entityId;
  const receiptId = randomUUID();
  const treasuryEntryId = randomUUID();
  await tx.query(`
    INSERT INTO treasury_entries (id, direction, kind, amount_piasters, source_type, source_id, operation_id, occurred_at, posted_by, status)
    VALUES ($1,'in','sales_payment',$2,'payment',$3,$4,(($5::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo'),$6,'posted')
  `, [treasuryEntryId, payment.amountPiasters, paymentId, actor.operationId, payment.receivedDate, actor.userId]);
  const receiptNumber = `REC-${paymentId}`;
  await tx.query(`
    INSERT INTO receipts (id, treasury_entry_id, document_number, payer, method, amount_piasters, received_at, received_by, operation_id)
    VALUES ($1,$2,$3,$4,'cash',$5,(($6::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo'),$7,$8)
  `, [receiptId, treasuryEntryId, receiptNumber, payment.clientId, payment.amountPiasters, payment.receivedDate, actor.userId, actor.operationId]);
  await tx.query(`
    INSERT INTO payments (id, client_id, method, amount_piasters, received_at, received_by, receipt_id, operation_id, status)
    VALUES ($1,$2,'cash',$3,(($4::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo'),$5,$6,$7,'posted')
  `, [paymentId, payment.clientId, payment.amountPiasters, payment.receivedDate, actor.userId, receiptId, actor.operationId]);
  for (const allocation of payment.allocations) {
    await tx.query(`
      INSERT INTO payment_allocations (id, payment_id, installment_id, invoice_id, amount_piasters, operation_id, created_at)
      VALUES ($1,$2,NULL,$3,$4,$5,NOW())
    `, [randomUUID(), paymentId, allocation.invoiceId, allocation.amountPiasters, randomUUID()]);
    const paidAfter = (paid.get(allocation.invoiceId) ?? 0n) + BigInt(allocation.amountPiasters);
    const invoice = invoices.get(allocation.invoiceId);
    const nextStatus = paidAfter >= BigInt(invoice.total_piasters) ? 'paid' : 'partially_paid';
    await tx.query('UPDATE invoices SET status=$2, version=version+1 WHERE id=$1', [allocation.invoiceId, nextStatus]);
  }
  await insertJournal(tx, { periodId, sourceType: 'sales_payment', sourceId: paymentId,
    operationId: actor.operationId, actor, description: `Cash receipt ${receiptNumber}`, lines: [
      { accountId: cash, debit: payment.amountPiasters, credit: 0 },
      { accountId: receivable, debit: 0, credit: payment.amountPiasters }
    ] });
  await audit(tx, actor, 'sales.payment.collected', 'payment', {
    clientId: payment.clientId, amountPiasters: payment.amountPiasters,
    receiptNumber, allocations: payment.allocations
  });
  const details = { status: 'applied', duplicate: false, paymentId, receiptId, receiptNumber,
    amountPiasters: payment.amountPiasters, entityVersion: 1 };
  return Object.freeze({ ...details, details });
}

export async function cancelSalesInvoice(tx, actor, request) {
  requireAdmin(actor);
  if (actor.entityType !== 'invoice') throw new DomainError('SALES_INVOICE_ENTITY_INVALID', 400, 'نوع العملية مش فاتورة بيع.');
  if (!tx || typeof tx.query !== 'function') throw new TypeError('sales invoice cancellation requires a transaction query adapter');
  if (!request || typeof request !== 'object' || Array.isArray(request)
      || Object.keys(request).some((key) => !['cancellationDate', 'refundedPiasters', 'reason'].includes(key))) {
    throw invalid('SALES_CANCEL_INPUT_INVALID', null);
  }
  const cancellationDate = validDate(request.cancellationDate, 'cancellationDate');
  const refundedPiasters = request.refundedPiasters;
  if (!Number.isSafeInteger(refundedPiasters) || refundedPiasters < 0 || refundedPiasters > 9_000_000_000_000_000) {
    throw invalid('SALES_REFUND_AMOUNT_INVALID', 'refundedPiasters');
  }
  const reason = typeof request.reason === 'string' ? request.reason.trim() : '';
  if (reason.length < 3 || reason.length > 500 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(reason)) {
    throw invalid('SALES_CANCEL_REASON_INVALID', 'reason');
  }
  const invoiceId = actor.entityId;
  const invoiceResult = await tx.query(`
    SELECT id,client_id,status,total_piasters::text AS total_piasters,
      subtotal_piasters::text AS subtotal_piasters,
      discount_piasters::text AS discount_piasters,tax_piasters::text AS tax_piasters,version
    FROM invoices WHERE id=$1 AND kind='sales' AND deleted_at IS NULL FOR UPDATE
  `, [invoiceId]);
  const invoice = invoiceResult.rows[0];
  if (!invoice || !['issued', 'partially_paid', 'paid'].includes(invoice.status)) {
    throw new DomainError('SALES_INVOICE_UNAVAILABLE', 409, 'الفاتورة غير متاحة للإلغاء أو سبق إلغاؤها.');
  }
  if (BigInt(invoice.tax_piasters) !== 0n) {
    throw new DomainError('SALES_CANCEL_TAX_REVIEW_REQUIRED', 409,
      'إلغاء فاتورة بها ضريبة موقوف حتى اعتماد معالجة الضريبة في إشعار الإلغاء.');
  }
  const paidResult = await tx.query(`
    SELECT COALESCE(SUM(a.amount_piasters),0)::text AS paid
    FROM payment_allocations a JOIN payments p ON p.id=a.payment_id AND p.status='posted'
    WHERE a.invoice_id=$1
  `, [invoiceId]);
  const paid = BigInt(paidResult.rows[0]?.paid ?? '0');
  if (BigInt(refundedPiasters) > paid) {
    throw new DomainError('SALES_REFUND_EXCEEDS_RECEIPTS', 409, 'المردود النقدي أكبر من المقبوض فعليًا على الفاتورة.');
  }
  const retainedPiasters = paid - BigInt(refundedPiasters);
  const journal = await tx.query(`
    SELECT id,period_id FROM journal_entries
    WHERE source_type='sales_invoice' AND source_id=$1 AND status='posted'
    ORDER BY posted_at DESC LIMIT 1 FOR UPDATE
  `, [invoiceId]);
  if (!journal.rows[0]) throw new DomainError('SALES_INVOICE_JOURNAL_MISSING', 409, 'قيد الفاتورة المنشور مش موجود؛ الإلغاء موقوف للمراجعة.');
  const originalLines = await tx.query(`
    SELECT account_id,cost_center_id,debit_piasters::text AS debit_piasters,
      credit_piasters::text AS credit_piasters,description
    FROM journal_lines WHERE journal_entry_id=$1 ORDER BY id
  `, [journal.rows[0].id]);
  if (originalLines.rows.length === 0) throw new DomainError('SALES_INVOICE_JOURNAL_MISSING', 409, 'تفاصيل قيد الفاتورة مش موجودة.');
  const originalSnapshot = await tx.query(`
    SELECT snapshot FROM invoice_versions WHERE invoice_id=$1 ORDER BY version DESC LIMIT 1
  `, [invoiceId]);
  const snapshot = originalSnapshot.rows[0]?.snapshot && typeof originalSnapshot.rows[0].snapshot === 'object'
    ? originalSnapshot.rows[0].snapshot : {};
  const linkage = snapshot.linkage && typeof snapshot.linkage === 'object' ? snapshot.linkage : {};
  let actualCostPiasters = 0n;
  let orderProfitImpactPiasters = retainedPiasters - (BigInt(invoice.subtotal_piasters) - BigInt(invoice.discount_piasters));
  let workshopOrderId = UUID_RE.test(linkage.workOrderId ?? '') ? linkage.workOrderId : null;
  if (workshopOrderId) {
    const cost = await tx.query(`
      SELECT COALESCE((SELECT SUM(amount_piasters) FROM workshop_material_cost_allocations
        WHERE workshop_order_id=$1 AND status='posted'),0)
        + COALESCE((SELECT SUM(amount_piasters) FROM order_extra_costs
          WHERE workshop_order_id=$1 AND approved_by IS NOT NULL),0) AS cost
    `, [workshopOrderId]);
    actualCostPiasters = BigInt(cost.rows[0]?.cost ?? '0');
  }
  if (refundedPiasters > 0) await lockTreasury(tx);
  const periodId = await openPeriod(tx, cancellationDate);
  const receivable = await mappedAccount(tx, 'accounts_receivable', 'asset');
  const cash = refundedPiasters > 0 ? await mappedAccount(tx, 'treasury_cash', 'asset') : null;
  const revenue = retainedPiasters > 0n ? await mappedAccount(tx, 'sales_revenue', 'revenue') : null;
  if (refundedPiasters > 0) {
    const balance = await tx.query(`
      SELECT COALESCE(SUM(CASE WHEN direction='in' THEN amount_piasters ELSE -amount_piasters END),0)::text AS balance
      FROM treasury_entries WHERE status='posted'
    `);
    if (BigInt(balance.rows[0].balance) < BigInt(refundedPiasters)) {
      throw new DomainError('TREASURY_INSUFFICIENT', 409, 'رصيد الخزنة لا يغطي المبلغ المردود.');
    }
  }
  const reversalId = randomUUID();
  await tx.query(`
    INSERT INTO journal_entries (id,period_id,source_type,source_id,event_id,status,occurred_at,posted_at,posted_by,reversal_of,description)
    VALUES ($1,$2,'sales_invoice_cancel',$3,$4,'posted',NOW(),NOW(),$5,$6,$7)
  `, [reversalId, periodId, invoiceId, actor.operationId, actor.userId, journal.rows[0].id,
    `Cancel sales invoice ${invoiceId}; reverse issued invoice`]);
  for (const line of originalLines.rows) {
    await tx.query(`
      INSERT INTO journal_lines (id,journal_entry_id,account_id,cost_center_id,debit_piasters,credit_piasters,description)
      VALUES ($1,$2,$3,$4,$5,$6,$7)
    `, [randomUUID(), reversalId, line.account_id, line.cost_center_id, line.credit_piasters, line.debit_piasters,
      `Reversal: ${line.description ?? ''}`]);
  }
  if (refundedPiasters > 0) {
    const treasuryEntryId = randomUUID();
    await tx.query(`
      INSERT INTO treasury_entries (id,direction,kind,amount_piasters,source_type,source_id,operation_id,occurred_at,posted_by,status)
      VALUES ($1,'out','sales_refund',$2,'sales_invoice_cancel',$3,$4,
        (($5::date::timestamp + time '12:00') AT TIME ZONE 'Africa/Cairo'),$6,'posted')
    `, [treasuryEntryId, refundedPiasters, invoiceId, actor.operationId, cancellationDate, actor.userId]);
    await insertJournal(tx, { periodId, sourceType: 'sales_invoice_refund', sourceId: invoiceId,
      operationId: randomUUID(), actor, description: `Refund for sales invoice ${invoiceId}`, lines: [
        { accountId: receivable, debit: refundedPiasters, credit: 0 },
        { accountId: cash, debit: 0, credit: refundedPiasters }
      ] });
  }
  if (retainedPiasters > 0n) {
    await insertJournal(tx, { periodId, sourceType: 'sales_invoice_retained_cancellation', sourceId: invoiceId,
      operationId: randomUUID(), actor, description: `Retained amount on cancelled sales invoice ${invoiceId}`, lines: [
        { accountId: receivable, debit: safeNumber(retainedPiasters, 'retainedPiasters'), credit: 0 },
        { accountId: revenue, debit: 0, credit: safeNumber(retainedPiasters, 'retainedPiasters') }
      ] });
  }
  const cancelSnapshot = {
    ...snapshot,
    cancellation: {
      type: 'sales_invoice_cancel_v1', operationId: actor.operationId, reason,
      cancellationDate, refundedPiasters: Number(refundedPiasters),
      retainedPiasters: safeNumber(retainedPiasters, 'retainedPiasters'),
      actualCostPiasters: safeNumber(actualCostPiasters, 'actualCostPiasters'),
      workshopOrderId,
      orderProfitImpactPiasters: safeNumber(orderProfitImpactPiasters < 0n ? -orderProfitImpactPiasters : orderProfitImpactPiasters, 'orderProfitImpactPiasters')
        * (orderProfitImpactPiasters < 0n ? -1 : 1)
    }
  };
  const documentVersion = Number(originalSnapshot.rows[0]?.version ?? 1) + 1;
  const entityVersion = Number(invoice.version) + 1;
  cancelSnapshot.cancellation.documentVersion = documentVersion;
  await tx.query(`INSERT INTO invoice_versions (id,invoice_id,version,snapshot,changed_by,changed_at,reason)
    VALUES ($1,$2,$3,$4::jsonb,$5,NOW(),$6)`,
  [randomUUID(), invoiceId, documentVersion, JSON.stringify(cancelSnapshot), actor.userId, reason]);
  await tx.query(`UPDATE invoices SET status='cancelled',version=$2 WHERE id=$1`, [invoiceId, entityVersion]);
  await audit(tx, actor, 'sales.invoice.cancelled', 'invoice', {
    invoiceId, documentVersion, refundedPiasters, retainedPiasters: safeNumber(retainedPiasters, 'retainedPiasters'),
    actualCostPiasters: safeNumber(actualCostPiasters, 'actualCostPiasters'), workshopOrderId,
    orderProfitImpactPiasters: Number(cancelSnapshot.cancellation.orderProfitImpactPiasters),
    reason, reversalJournalId: reversalId
  });
  const details = {
    status: 'applied', duplicate: false, invoiceId, entityVersion, documentVersion,
    refundedPiasters, retainedPiasters: safeNumber(retainedPiasters, 'retainedPiasters'),
    actualCostPiasters: safeNumber(actualCostPiasters, 'actualCostPiasters'),
    workshopOrderId, orderProfitImpactPiasters: cancelSnapshot.cancellation.orderProfitImpactPiasters,
    reversalJournalId: reversalId
  };
  return Object.freeze({ ...details, details });
}

export async function listSalesClients(db, principal) {
  if (!principal || principal.role !== 'admin'
      || !Array.isArray(principal.permissionCodes)
      || (!principal.permissionCodes.includes('finance.manage') && !principal.permissionCodes.includes('users.manage'))) {
    throw new DomainError('FINANCE_FORBIDDEN', 403, 'قائمة عملاء البيع متاحة للأدمن المالي المعتمد فقط.');
  }
  const result = await db.query(`
    SELECT id, client_code AS code, COALESCE(name_ar, name) AS name, phone
    FROM clients
    WHERE deleted_at IS NULL AND status='active'
    ORDER BY client_code ASC
    LIMIT 200
  `);
  return Object.freeze({ clients: Object.freeze(result.rows) });
}

export async function listCustomerSalesStatement(db, principal, clientId) {
  if (!principal || principal.role !== 'admin' || !Array.isArray(principal.permissionCodes)
      || !principal.permissionCodes.includes('finance.manage') || !UUID_RE.test(clientId ?? '')) {
    throw new DomainError('FINANCE_FORBIDDEN', 403, 'كشف حساب البيع متاح للأدمن المالي فقط.');
  }
  if (!db || typeof db.query !== 'function') throw new TypeError('sales statement requires a database query adapter');
  const clientResult = await db.query("SELECT id, name, name_ar, phone FROM clients WHERE id=$1 AND status<>'deleted' AND deleted_at IS NULL", [clientId]);
  if (!clientResult.rows[0]) throw new DomainError('SALES_CLIENT_UNAVAILABLE', 404, 'العميل مش موجود.');
  const invoicesResult = await db.query(`
    SELECT i.id, i.document_number, i.status, i.subtotal_piasters::text AS subtotal_piasters,
      i.discount_piasters::text AS discount_piasters, i.tax_piasters::text AS tax_piasters,
      i.total_piasters::text AS total_piasters, i.due_date::text AS due_date, i.issued_at,
      (SELECT v.snapshot->'cancellation' FROM invoice_versions v
        WHERE v.invoice_id=i.id AND v.snapshot ? 'cancellation'
        ORDER BY v.version DESC LIMIT 1) AS cancellation,
      COALESCE(SUM(a.amount_piasters) FILTER (WHERE p.status='posted'),0)::text AS paid_piasters
    FROM invoices i LEFT JOIN payment_allocations a ON a.invoice_id=i.id
      LEFT JOIN payments p ON p.id=a.payment_id
    WHERE i.client_id=$1 AND i.kind='sales' AND i.deleted_at IS NULL
    GROUP BY i.id ORDER BY i.issued_at DESC, i.document_number
  `, [clientId]);
  const invoices = invoicesResult.rows.map((row) => ({
    id: row.id, documentNumber: row.document_number,
    status: row.status === 'cancelled' ? 'cancelled'
      : BigInt(row.paid_piasters) > BigInt(row.total_piasters) ? 'overpaid' : row.status,
    subtotalPiasters: Number(row.subtotal_piasters), discountPiasters: Number(row.discount_piasters),
    taxPiasters: Number(row.tax_piasters),
    totalPiasters: row.cancellation ? Number(row.cancellation.retainedPiasters) : Number(row.total_piasters),
    originalTotalPiasters: Number(row.total_piasters),
    refundedPiasters: Number(row.cancellation?.refundedPiasters ?? 0),
    paidPiasters: Math.max(0, Number(row.paid_piasters) - Number(row.cancellation?.refundedPiasters ?? 0)),
    remainingPiasters: row.status === 'cancelled' ? 0
      : Number(row.total_piasters) - Number(row.paid_piasters),
    cancellation: row.cancellation ?? null,
    dueDate: row.due_date, issuedAt: row.issued_at
  }));
  const paymentResult = await db.query(`
    SELECT activity.* FROM (
      SELECT p.id, r.document_number AS receipt_number, p.amount_piasters::text AS amount_piasters,
        p.received_at, p.status, 'receipt'::text AS activity_kind,
        COALESCE(jsonb_agg(jsonb_build_object('invoiceId',a.invoice_id,'amountPiasters',a.amount_piasters::text))
          FILTER (WHERE a.id IS NOT NULL), '[]'::jsonb) AS allocations
      FROM payments p JOIN receipts r ON r.id=p.receipt_id
        LEFT JOIN payment_allocations a ON a.payment_id=p.id
      WHERE p.client_id=$1 GROUP BY p.id,r.document_number
      UNION ALL
      SELECT te.id,NULL,te.amount_piasters::text,te.occurred_at,te.status,'refund'::text,
        jsonb_build_array(jsonb_build_object('invoiceId',i.id,'amountPiasters',te.amount_piasters::text))
      FROM treasury_entries te JOIN invoices i ON i.id=te.source_id
      WHERE te.source_type='sales_invoice_cancel' AND te.kind='sales_refund'
        AND i.client_id=$1 AND i.kind='sales' AND i.deleted_at IS NULL
    ) activity ORDER BY activity.received_at DESC,activity.id
  `, [clientId]);
  const payments = paymentResult.rows.map((row) => ({ id: row.id, receiptNumber: row.receipt_number,
    activityKind: row.activity_kind, amountPiasters: Number(row.amount_piasters), receivedAt: row.received_at,
    status: row.status, allocations: row.allocations }));
  const filesResult = await db.query(`
    SELECT l.id AS link_id, l.entity_id AS invoice_id, l.file_id, l.role, l.display_position,
      f.display_name, f.byte_size::text AS byte_size, f.sha256, f.scan_state, l.created_at,
      EXISTS (SELECT 1 FROM file_locations fl WHERE fl.file_id=f.id
        AND fl.status='verified' AND fl.verified_sha256=f.sha256) AS location_verified
    FROM file_links l JOIN files f ON f.id=l.file_id
    WHERE l.entity_type='sales_invoice'
      AND l.entity_id=ANY($1::uuid[]) AND l.deleted_at IS NULL
    ORDER BY l.entity_id,l.display_position,l.created_at,l.id
  `, [invoices.map((row) => row.id)]);
  const files = filesResult.rows.map((row) => Object.freeze({
    invoiceId: row.invoice_id,
    linkId: row.link_id,
    fileId: row.file_id,
    role: row.role,
    displayPosition: Number(row.display_position),
    displayName: row.display_name,
    byteSize: Number(row.byte_size),
    sha256: row.sha256,
    scanState: row.scan_state,
    createdAt: row.created_at,
    downloadable: row.scan_state === 'accepted' && row.location_verified === true
  }));
  return Object.freeze({ client: clientResult.rows[0], invoices: Object.freeze(invoices), payments: Object.freeze(payments),
    files: Object.freeze(files), balancePiasters: invoices.reduce((sum, row) => sum + row.remainingPiasters, 0) });
}

export async function listOverdueSalesInvoices(db, principal, { limit = 100 } = {}) {
  if (!principal || principal.role !== 'admin' || !Array.isArray(principal.permissionCodes)
      || !principal.permissionCodes.includes('finance.manage')) {
    throw new DomainError('FINANCE_FORBIDDEN', 403, 'متابعة المتأخرات متاحة للأدمن المالي فقط.');
  }
  if (Object.keys({ limit }).some((key) => key !== 'limit') || !Number.isInteger(Number(limit)) || Number(limit) < 1 || Number(limit) > 200) {
    throw new DomainError('SALES_OVERDUE_FILTER_INVALID', 400, 'حد نتائج المتأخرات غير صالح.');
  }
  const result = await db.query(`
    SELECT i.id, i.document_number, i.client_id, COALESCE(c.name_ar,c.name) AS client_name,
      i.total_piasters::text AS total_piasters, i.due_date::text AS due_date,
      COALESCE(SUM(a.amount_piasters) FILTER (WHERE p.status='posted'),0)::text AS paid_piasters,
      (i.due_date < (NOW() AT TIME ZONE 'Africa/Cairo')::date) AS overdue
    FROM invoices i
    JOIN clients c ON c.id=i.client_id
    LEFT JOIN payment_allocations a ON a.invoice_id=i.id
    LEFT JOIN payments p ON p.id=a.payment_id
    WHERE i.kind='sales' AND i.deleted_at IS NULL
      AND i.status IN ('issued','partially_paid') AND i.due_date IS NOT NULL
      AND i.due_date < (NOW() AT TIME ZONE 'Africa/Cairo')::date
    GROUP BY i.id,c.name,c.name_ar
    HAVING i.total_piasters > COALESCE(SUM(a.amount_piasters) FILTER (WHERE p.status='posted'),0)
    ORDER BY i.due_date ASC,i.document_number
    LIMIT $1
  `, [Number(limit)]);
  const invoices = result.rows.map((row) => {
    const totalPiasters = Number(row.total_piasters);
    const paidPiasters = Number(row.paid_piasters);
    return Object.freeze({
      id: row.id, documentNumber: row.document_number, clientId: row.client_id,
      clientName: row.client_name, dueDate: row.due_date, totalPiasters,
      paidPiasters, remainingPiasters: totalPiasters - paidPiasters, overdue: row.overdue
    });
  });
  return Object.freeze({ invoices: Object.freeze(invoices), count: invoices.length, generatedAt: new Date().toISOString() });
}

export async function generateOverdueSalesReminders(tx, actor, request) {
  requireAutoAdmin(actor);
  assertKeys(request, new Set(), 'SALES_REMINDER_INPUT_INVALID');
  if (!tx || typeof tx.query !== 'function') throw new TypeError('sales reminders require a transaction query adapter');
  await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['madar_v3_sales_overdue_reminders']);
  const overdue = await tx.query(`
    SELECT i.id,i.due_date::text AS due_date
    FROM invoices i
    WHERE i.kind='sales' AND i.deleted_at IS NULL
      AND i.status IN ('issued','partially_paid')
      AND i.due_date < (NOW() AT TIME ZONE 'Africa/Cairo')::date
      AND i.total_piasters > COALESCE((
        SELECT SUM(a.amount_piasters) FROM payment_allocations a
        JOIN payments p ON p.id=a.payment_id AND p.status='posted'
        WHERE a.invoice_id=i.id
      ),0)
      AND NOT EXISTS (
        SELECT 1 FROM reminders r
        WHERE r.invoice_id=i.id AND r.due_rule='overdue_once_v1' AND r.status<>'cancelled'
      )
    ORDER BY i.due_date,i.document_number
    LIMIT 200
    FOR UPDATE OF i
  `);
  for (const row of overdue.rows) {
    await tx.query(`
      INSERT INTO reminders (id,invoice_id,installment_id,due_rule,due_at,generated_at,status,operation_id)
      VALUES ($1,$2,NULL,'overdue_once_v1',
        (($3::date + 1)::timestamp + time '09:00') AT TIME ZONE 'Africa/Cairo',
        NOW(),'generated',$4)
    `, [randomUUID(), row.id, row.due_date, randomUUID()]);
  }
  const details = {
    status: 'applied',
    duplicate: false,
    generatedCount: overdue.rows.length,
    invoiceIds: overdue.rows.map((row) => row.id),
    externalNotificationsSent: false
  };
  await audit(tx, actor, 'sales.overdue.reminders.generated', 'sales_reminder_batch', details);
  return Object.freeze({ ...details, details });
}
