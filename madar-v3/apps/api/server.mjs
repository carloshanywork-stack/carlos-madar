import { createServer } from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { DomainError, toApiError } from '../../src/core/api-errors.mjs';
import { readLocalConfig, resolveV3Path } from '../../src/safety/boundaries.mjs';

const MAX_REQUEST_BYTES = 1024 * 1024;
const UUID_PATH_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const WEB_ASSETS = Object.freeze({
  '/': ['apps/web/index.html', 'text/html; charset=utf-8'],
  '/index.html': ['apps/web/index.html', 'text/html; charset=utf-8'],
  '/assets/app.css': ['apps/web/assets/app.css', 'text/css; charset=utf-8'],
  '/assets/app.mjs': ['apps/web/assets/app.mjs', 'text/javascript; charset=utf-8'],
  '/assets/gps-track-presentation.mjs': ['apps/web/assets/gps-track-presentation.mjs', 'text/javascript; charset=utf-8']
});

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  });
  response.end(body);
}

function sendFileChunk(response, result) {
  response.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': result.bytes.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-disposition': 'attachment; filename="madar-v3-file.bin"',
    'file-transfer-offset': String(result.transfer.completedBytes),
    'file-transfer-state': result.transfer.state
  });
  response.end(result.bytes);
}

function sendReportArtifact(response, artifact) {
  const bytes = Buffer.isBuffer(artifact?.bytes) ? artifact.bytes : Buffer.from(artifact?.bytes ?? []);
  const isPdf = artifact?.reportKind === 'pdf';
  const contentType = isPdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
  const extension = isPdf ? 'pdf' : 'pptx';
  const filename = `MADAR-V3-${artifact.month}-v${artifact.version}.${extension}`;
  response.writeHead(200, {
    'content-type': contentType,
    'content-length': bytes.length,
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-disposition': `attachment; filename="${filename}"`
  });
  response.end(bytes);
}

function sendReportPhotoPreview(response, image) {
  if (!Buffer.isBuffer(image?.bytes) || image.bytes.length === 0 || !/^image\/(jpeg|png|webp)$/.test(image?.mimeType ?? '')) {
    throw new DomainError('REPORT_PHOTO_PREVIEW_FAILED', 500, 'استجابة معاينة الصورة غير صالحة.');
  }
  response.writeHead(200, {
    'content-type': image.mimeType,
    'content-length': image.bytes.length,
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-disposition': 'inline; filename="madar-v3-report-photo"'
  });
  response.end(image.bytes);
}

function sendInvoicePdf(response, artifact) {
  const bytes = Buffer.isBuffer(artifact?.bytes) ? artifact.bytes : Buffer.from(artifact?.bytes ?? []);
  if (bytes.length < 100 || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
    throw new DomainError('SALES_INVOICE_PDF_INVALID', 500, 'ملف PDF الناتج غير صالح.');
  }
  const safeNumber = String(artifact.documentNumber ?? 'invoice').replace(/[^A-Za-z0-9._-]/g, '_');
  response.writeHead(200, {
    'content-type': 'application/pdf',
    'content-length': bytes.length,
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-disposition': `inline; filename="MADAR-V3-${safeNumber}.pdf"`
  });
  response.end(bytes);
}

function sendPayrollArtifact(response, artifact, format) {
  const bytes = Buffer.isBuffer(artifact?.bytes) ? artifact.bytes : Buffer.from(artifact?.bytes ?? []);
  const safeName = String(artifact?.filename ?? `payroll.${format}`).replace(/[^A-Za-z0-9._-]/g, '_');
  if (format === 'pdf') {
    if (bytes.length < 100 || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new DomainError('PAYROLL_PDF_INVALID', 500, 'ملف PDF الناتج غير صالح.');
    }
    response.writeHead(200, {
      'content-type': 'application/pdf',
      'content-length': bytes.length,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-disposition': `inline; filename="MADAR-V3-${safeName}"`
    });
  } else {
    if (bytes.length < 100 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
      throw new DomainError('PAYROLL_XLSX_INVALID', 500, 'ملف Excel الناتج غير صالح.');
    }
    response.writeHead(200, {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-length': bytes.length,
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      'content-disposition': `attachment; filename="MADAR-V3-${safeName}"`
    });
  }
  response.end(bytes);
}

async function readJsonBody(request) {
  const contentType = request.headers?.['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/json') throw new DomainError('JSON_REQUIRED', 415, 'ابعت الطلب بصيغة JSON.');
  const declaredLength = Number(request.headers?.['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
    throw new DomainError('REQUEST_TOO_LARGE', 413, 'حجم الطلب أكبر من الحد المسموح.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_REQUEST_BYTES) throw new DomainError('REQUEST_TOO_LARGE', 413, 'حجم الطلب أكبر من الحد المسموح.');
    chunks.push(bytes);
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  } catch {
    throw new DomainError('INVALID_JSON', 400, 'محتوى الطلب مش JSON صالح.');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DomainError('INVALID_REQUEST', 400, 'محتوى الطلب مش بصيغة صالحة.');
  }
  return parsed;
}

async function readFileChunk(request) {
  const contentType = request.headers?.['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
  if (contentType !== 'application/octet-stream') throw new DomainError('BINARY_REQUIRED', 415, 'جزء الملف لازم يتبعت كبيانات ثنائية.');
  const declaredLength = Number(request.headers?.['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > 256 * 1024) throw new DomainError('FILE_CHUNK_INVALID', 413, 'حجم جزء الرفع أكبر من 256 كيلوبايت.');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 256 * 1024) throw new DomainError('FILE_CHUNK_INVALID', 413, 'حجم جزء الرفع أكبر من 256 كيلوبايت.');
    chunks.push(bytes);
  }
  if (size === 0) throw new DomainError('FILE_CHUNK_INVALID', 400, 'جزء الرفع فاضي.');
  return Buffer.concat(chunks, size);
}

export function createApiHandler(env = process.env, integrations = {}) {
  readLocalConfig(env);
  return async (request, response) => {
    if (request.method === 'GET' && request.url === '/api/v3/health') {
      const body = JSON.stringify({
        product: 'MADAR V3',
        status: 'local-test',
        database: 'disabled',
        externalConnections: 'disabled'
      });
      response.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store'
      });
      response.end(body);
      return;
    }
    if (request.method === 'POST' && request.url?.startsWith('/api/v3/pricing/calculate')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/pricing/calculate' || url.searchParams.size > 0) {
          throw new DomainError('INVALID_PRICING_ROUTE', 400, 'مسار حاسبة التسعير مش صالح.');
        }
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.calculateWorkshopPrice !== 'function') {
          throw new DomainError('PRICING_NOT_CONFIGURED', 503, 'حاسبة التسعير مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.calculateWorkshopPrice(principal, await readJsonBody(request)));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'POST' && (request.url?.startsWith('/api/v3/pricing/packaging-estimate') || request.url?.startsWith('/api/v3/pricing/quotes'))) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.searchParams.size > 0) throw new DomainError('INVALID_PRICING_ROUTE', 400, 'مسار التسعير مش صالح.');
        const principal = typeof integrations.resolvePrincipal === 'function' ? await integrations.resolvePrincipal(request) : null;
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const body = await readJsonBody(request);
        if (url.pathname === '/api/v3/pricing/packaging-estimate') {
          if (typeof integrations.estimatePackaging !== 'function') throw new DomainError('PRICING_NOT_CONFIGURED', 503, 'حاسبة التغليف مش متاحة في بيئة V3 دي.');
          sendJson(response, 200, await integrations.estimatePackaging(principal, body));
        } else if (url.pathname === '/api/v3/pricing/quotes') {
          if (typeof integrations.saveWorkshopQuotePricing !== 'function') throw new DomainError('PRICING_NOT_CONFIGURED', 503, 'حفظ نسخة التسعير مش متاح في بيئة V3 دي.');
          sendJson(response, 201, await integrations.saveWorkshopQuotePricing(principal, body));
        } else {
          throw new DomainError('INVALID_PRICING_ROUTE', 400, 'مسار التسعير مش صالح.');
        }
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/pricing/quotes/')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        const match = new RegExp(`^/api/v3/pricing/quotes/(${UUID_PATH_RE})/reference-changes$`, 'i').exec(url.pathname);
        if (!match || url.searchParams.size > 0) throw new DomainError('INVALID_PRICING_ROUTE', 400, 'مسار مقارنة السعر المرجعي مش صالح.');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.previewQuoteReferenceChanges !== 'function') {
          throw new DomainError('PRICING_NOT_CONFIGURED', 503, 'مقارنة السعر المرجعي مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.previewQuoteReferenceChanges(principal, match[1]));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/sales/customers/')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        const match = new RegExp(`^/api/v3/sales/customers/(${UUID_PATH_RE})/statement(/pdf)?$`, 'i').exec(url.pathname);
        if (!match || url.searchParams.size > 0) throw new DomainError('INVALID_SALES_ROUTE', 400, 'مسار كشف حساب البيع مش صالح.');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listCustomerSalesStatement !== 'function') {
          throw new DomainError('SALES_NOT_CONFIGURED', 503, 'كشف حساب البيع مش متاح في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        if (match[2]) {
          if (typeof integrations.renderCustomerSalesStatementPdf !== 'function') {
            throw new DomainError('SALES_NOT_CONFIGURED', 503, 'PDF كشف الحساب غير متاح في بيئة V3 دي.');
          }
          const artifact = await integrations.renderCustomerSalesStatementPdf(principal, match[1]);
          sendInvoicePdf(response, { ...artifact, documentNumber: `statement-${match[1]}` });
        } else {
          sendJson(response, 200, await integrations.listCustomerSalesStatement(principal, match[1]));
        }
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/sales/overdue')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/sales/overdue'
            || [...url.searchParams.keys()].some((key) => key !== 'limit')
            || url.searchParams.getAll('limit').length > 1) {
          throw new DomainError('INVALID_SALES_ROUTE', 400, 'مسار المتأخرات غير صالح.');
        }
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listOverdueSalesInvoices !== 'function') {
          throw new DomainError('SALES_NOT_CONFIGURED', 503, 'قائمة المتأخرات غير متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.listOverdueSalesInvoices(principal, {
          limit: url.searchParams.get('limit') ?? '100'
        }));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.url?.startsWith('/api/v3/admin/emergency/')) {
      try {
        if (typeof integrations.resolvePrincipal !== 'function') {
          throw new DomainError('EMERGENCY_NOT_CONFIGURED', 503, 'خدمة وضع الطوارئ مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const url = new URL(request.url, 'http://127.0.0.1');
        if (request.method === 'GET' && url.pathname === '/api/v3/admin/emergency/status') {
          if (typeof integrations.getEmergencyStatus !== 'function') throw new DomainError('EMERGENCY_NOT_CONFIGURED', 503, 'خدمة وضع الطوارئ مش متاحة.');
          sendJson(response, 200, integrations.getEmergencyStatus(principal));
        } else if (request.method === 'POST' && url.pathname === '/api/v3/admin/emergency/heartbeat') {
          if (typeof integrations.registerEmergencyHeartbeat !== 'function') throw new DomainError('EMERGENCY_NOT_CONFIGURED', 503, 'خدمة وضع الطوارئ مش متاحة.');
          const body = await readJsonBody(request);
          sendJson(response, 200, integrations.registerEmergencyHeartbeat(principal, body));
        } else if (request.method === 'POST' && url.pathname === '/api/v3/admin/emergency/reconcile') {
          if (typeof integrations.planEmergencyReconciliation !== 'function') throw new DomainError('EMERGENCY_NOT_CONFIGURED', 503, 'خدمة وضع الطوارئ مش متاحة.');
          const body = await readJsonBody(request);
          sendJson(response, 200, integrations.planEmergencyReconciliation(principal, body));
        } else {
          throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        }
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/admin/health-center')) {
      try {
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.getSystemHealthCenter !== 'function') {
          throw new DomainError('HEALTH_CENTER_NOT_CONFIGURED', 503, 'مركز صحة النظام مش متاح في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.getSystemHealthCenter(principal));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/dashboard/overview')) {
      try {
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.getDashboardOverview !== 'function') {
          throw new DomainError('DASHBOARD_NOT_CONFIGURED', 503, 'ملخص لوحة القيادة مش متاح في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.getDashboardOverview(principal));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/sales/clients')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/sales/clients' || url.searchParams.size > 0) {
          throw new DomainError('INVALID_SALES_ROUTE', 400, 'مسار قائمة عملاء البيع مش صالح.');
        }
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listSalesClients !== 'function') {
          throw new DomainError('SALES_NOT_CONFIGURED', 503, 'قائمة عملاء البيع مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.listSalesClients(principal));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/sales/quotations')) {
      try {
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listQuotationsOverview !== 'function') {
          throw new DomainError('QUOTATIONS_NOT_CONFIGURED', 503, 'قائمة عروض الأسعار مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const url = new URL(request.url, 'http://127.0.0.1');
        sendJson(response, 200, await integrations.listQuotationsOverview(principal, {
          status: url.searchParams.get('status') ?? '',
          limit: url.searchParams.get('limit') ?? 50
        }));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/sales/invoices/')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        const pdfMatch = new RegExp(`^/api/v3/sales/invoices/(${UUID_PATH_RE})/pdf$`, 'i').exec(url.pathname);
        const documentMatch = new RegExp(`^/api/v3/sales/invoices/(${UUID_PATH_RE})/document$`, 'i').exec(url.pathname);
        const versionsMatch = new RegExp(`^/api/v3/sales/invoices/(${UUID_PATH_RE})/versions$`, 'i').exec(url.pathname);
        const match = pdfMatch ?? documentMatch ?? versionsMatch;
        if (!match || (versionsMatch && url.searchParams.size > 0)
            || (!versionsMatch && [...url.searchParams.keys()].some((key) => key !== 'version'))
            || url.searchParams.getAll('version').length > 1
            || (!versionsMatch && url.searchParams.has('version') && !/^[1-9]\d{0,8}$/.test(url.searchParams.get('version')))) {
          throw new DomainError('INVALID_SALES_ROUTE', 400, 'مسار تحميل فاتورة البيع مش صالح.');
        }
        if (typeof integrations.resolvePrincipal !== 'function'
            || (pdfMatch && typeof integrations.renderSalesInvoicePdf !== 'function')
            || (documentMatch && typeof integrations.getSalesInvoiceDocument !== 'function')
            || (versionsMatch && typeof integrations.listSalesInvoiceVersions !== 'function')) {
          throw new DomainError('SALES_NOT_CONFIGURED', 503, 'ملف فاتورة البيع مش متاح في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const version = url.searchParams.has('version') ? Number(url.searchParams.get('version')) : undefined;
        if (versionsMatch) sendJson(response, 200, await integrations.listSalesInvoiceVersions(principal, match[1]));
        else if (documentMatch) sendJson(response, 200, await integrations.getSalesInvoiceDocument(principal, match[1], version));
        else sendInvoicePdf(response, await integrations.renderSalesInvoicePdf(principal, match[1], version));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'POST' && request.url?.startsWith('/api/v3/sales/invoices/')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        const match = new RegExp(`^/api/v3/sales/invoices/(${UUID_PATH_RE})/resend$`, 'i').exec(url.pathname);
        if (!match || url.searchParams.size > 0) throw new DomainError('INVALID_SALES_ROUTE', 400, 'مسار إعادة إرسال فاتورة البيع مش صالح.');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.recordManualInvoiceResend !== 'function') {
          throw new DomainError('SALES_NOT_CONFIGURED', 503, 'إعادة إرسال الفاتورة مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.recordManualInvoiceResend(principal, match[1]));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/sales/invoices')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listSalesInvoicesOverview !== 'function') {
          throw new DomainError('SALES_NOT_CONFIGURED', 503, 'قائمة الفواتير مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.listSalesInvoicesOverview(principal, {
          status: url.searchParams.get('status') ?? '',
          limit: url.searchParams.get('limit') ?? '50'
        }));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/payroll/overview')) {
      try {
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listPayrollOverview !== 'function') {
          throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'بيانات الرواتب مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.listPayrollOverview(principal));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/payroll/')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (typeof integrations.resolvePrincipal !== 'function') {
          throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'بيانات الرواتب مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const monthRe = '[0-9]{4}-(0[1-9]|1[0-2])';
        const runReportMatch = new RegExp(`^/api/v3/payroll/runs/(${UUID_PATH_RE})/report$`, 'i').exec(url.pathname);
        const runReportPdfMatch = new RegExp(`^/api/v3/payroll/runs/(${UUID_PATH_RE})/report/pdf$`, 'i').exec(url.pathname);
        const runReportXlsxMatch = new RegExp(`^/api/v3/payroll/runs/(${UUID_PATH_RE})/report/xlsx$`, 'i').exec(url.pathname);
        const employeeFileMatch = new RegExp(`^/api/v3/payroll/employees/(${UUID_PATH_RE})/file$`, 'i').exec(url.pathname);
        const payslipMatch = new RegExp(`^/api/v3/payroll/employees/(${UUID_PATH_RE})/payslips/(${monthRe})$`, 'i').exec(url.pathname);
        const payslipPdfMatch = new RegExp(`^/api/v3/payroll/employees/(${UUID_PATH_RE})/payslips/(${monthRe})/pdf$`, 'i').exec(url.pathname);
        const payslipXlsxMatch = new RegExp(`^/api/v3/payroll/employees/(${UUID_PATH_RE})/payslips/(${monthRe})/xlsx$`, 'i').exec(url.pathname);
        if (runReportMatch || runReportPdfMatch || runReportXlsxMatch) {
          if (url.searchParams.size > 0) throw new DomainError('INVALID_PAYROLL_ROUTE', 400, 'مسار تقرير الرواتب غير صالح.');
          const runId = (runReportMatch ?? runReportPdfMatch ?? runReportXlsxMatch)[1];
          if (runReportMatch) {
            if (typeof integrations.getPayrollRunReport !== 'function') throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'تقرير الرواتب مش متاح في بيئة V3 دي.');
            sendJson(response, 200, await integrations.getPayrollRunReport(principal, runId));
          } else if (runReportPdfMatch) {
            if (typeof integrations.renderPayrollRunPdf !== 'function') throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'تقرير الرواتب PDF مش متاح في بيئة V3 دي.');
            sendPayrollArtifact(response, await integrations.renderPayrollRunPdf(principal, runId), 'pdf');
          } else {
            if (typeof integrations.exportPayrollRunExcel !== 'function') throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'تقرير الرواتب Excel مش متاح في بيئة V3 دي.');
            sendPayrollArtifact(response, await integrations.exportPayrollRunExcel(principal, runId), 'xlsx');
          }
        } else if (employeeFileMatch) {
          if (url.searchParams.size > 0) throw new DomainError('INVALID_PAYROLL_ROUTE', 400, 'مسار ملف الموظف غير صالح.');
          if (typeof integrations.getPayrollEmployeeFile !== 'function') throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'ملف الموظف مش متاح في بيئة V3 دي.');
          sendJson(response, 200, await integrations.getPayrollEmployeeFile(principal, employeeFileMatch[1]));
        } else if (payslipMatch || payslipPdfMatch || payslipXlsxMatch) {
          if (url.searchParams.size > 0) throw new DomainError('INVALID_PAYROLL_ROUTE', 400, 'مسار كشف راتب الموظف غير صالح.');
          const match = payslipMatch ?? payslipPdfMatch ?? payslipXlsxMatch;
          const employeeId = match[1];
          const month = match[2];
          if (payslipMatch) {
            if (typeof integrations.getPayrollPayslip !== 'function') throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'كشف راتب الموظف مش متاح في بيئة V3 دي.');
            sendJson(response, 200, await integrations.getPayrollPayslip(principal, employeeId, month));
          } else if (payslipPdfMatch) {
            if (typeof integrations.renderPayrollPayslipPdf !== 'function') throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'كشف راتب الموظف PDF مش متاح في بيئة V3 دي.');
            sendPayrollArtifact(response, await integrations.renderPayrollPayslipPdf(principal, employeeId, month), 'pdf');
          } else {
            if (typeof integrations.exportPayrollPayslipExcel !== 'function') throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'كشف راتب الموظف Excel مش متاح في بيئة V3 دي.');
            sendPayrollArtifact(response, await integrations.exportPayrollPayslipExcel(principal, employeeId, month), 'xlsx');
          }
        } else if (url.pathname === '/api/v3/payroll/cost-centers' || url.pathname === '/api/v3/payroll/cost-centers/pdf' || url.pathname === '/api/v3/payroll/cost-centers/xlsx') {
          if ([...url.searchParams.keys()].some((key) => key !== 'month') || url.searchParams.getAll('month').length > 1) {
            throw new DomainError('INVALID_PAYROLL_ROUTE', 400, 'فلاتر تقرير مراكز التكلفة غير صالحة.');
          }
          const month = url.searchParams.get('month') || undefined;
          if (url.pathname === '/api/v3/payroll/cost-centers') {
            if (typeof integrations.getPayrollCostCenterReport !== 'function') throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'تقرير مراكز التكلفة مش متاح في بيئة V3 دي.');
            sendJson(response, 200, await integrations.getPayrollCostCenterReport(principal, { month }));
          } else if (url.pathname.endsWith('/pdf')) {
            if (typeof integrations.renderPayrollCostCenterPdf !== 'function') throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'تقرير مراكز التكلفة PDF مش متاح في بيئة V3 دي.');
            sendPayrollArtifact(response, await integrations.renderPayrollCostCenterPdf(principal, { month }), 'pdf');
          } else {
            if (typeof integrations.exportPayrollCostCenterExcel !== 'function') throw new DomainError('PAYROLL_NOT_CONFIGURED', 503, 'تقرير مراكز التكلفة Excel مش متاح في بيئة V3 دي.');
            sendPayrollArtifact(response, await integrations.exportPayrollCostCenterExcel(principal, { month }), 'xlsx');
          }
        } else {
          throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        }
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/treasury/overview')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.getTreasuryOverview !== 'function') {
          throw new DomainError('TREASURY_NOT_CONFIGURED', 503, 'ملخص الخزنة مش متاح في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.getTreasuryOverview(principal, {
          limit: url.searchParams.get('limit') ?? '50'
        }));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/finance/profitability')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/finance/profitability'
            || [...url.searchParams.keys()].some((key) => !['fromMonth', 'toMonth', 'workshopOrderId'].includes(key))
            || ['fromMonth', 'toMonth', 'workshopOrderId'].some((key) => url.searchParams.getAll(key).length > 1)) {
          throw new DomainError('INVALID_FINANCE_REPORT_ROUTE', 400, 'مسار أو فلاتر تقرير الربحية غير صالحة.');
        }
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.getFinanceProfitabilityReport !== 'function') {
          throw new DomainError('FINANCE_REPORT_NOT_CONFIGURED', 503, 'تقرير الربحية غير متاح في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.getFinanceProfitabilityReport(principal, {
          fromMonth: url.searchParams.get('fromMonth') ?? undefined,
          toMonth: url.searchParams.get('toMonth') ?? undefined,
          workshopOrderId: url.searchParams.get('workshopOrderId') ?? undefined
        }));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/workshop/extra-costs')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/workshop/extra-costs') {
          throw new DomainError('INVALID_WORKSHOP_ROUTE', 400, 'مسار مصروفات الورشة الإضافية مش صالح.');
        }
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listWorkshopExtraCosts !== 'function') {
          throw new DomainError('WORKSHOP_NOT_CONFIGURED', 503, 'مصروفات الورشة الإضافية مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.listWorkshopExtraCosts(principal, {
          limit: url.searchParams.get('limit') ?? '100'
        }));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/workshop/orders/admin')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listWorkshopOrdersAdmin !== 'function') {
          throw new DomainError('WORKSHOP_NOT_CONFIGURED', 503, 'قائمة أوامر الورشة مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.listWorkshopOrdersAdmin(principal, {
          status: url.searchParams.get('status') ?? '',
          limit: url.searchParams.get('limit') ?? '50'
        }));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/workshop/orders')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/workshop/orders' || url.searchParams.size > 0) {
          throw new DomainError('INVALID_WORKSHOP_ROUTE', 400, 'مسار قائمة أوامر الورشة مش صالح.');
        }
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listWorkerOrders !== 'function') {
          throw new DomainError('WORKSHOP_NOT_CONFIGURED', 503, 'قائمة أوامر الورشة مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, { orders: await integrations.listWorkerOrders(principal) });
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'POST' && request.url?.startsWith('/api/v3/workshop/cut-plans/propose')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/workshop/cut-plans/propose' || url.searchParams.size > 0) {
          throw new DomainError('INVALID_CUT_PLAN_ROUTE', 400, 'مسار اقتراح الرص مش صالح.');
        }
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.proposeWorkshopCutPlan !== 'function') {
          throw new DomainError('CUT_PLAN_NOT_CONFIGURED', 503, 'اقتراح الرص مش متاح في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.proposeWorkshopCutPlan(principal, await readJsonBody(request)));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url === '/api/v3/setup/status') {
      try {
        if (typeof integrations.getFirstAdminSetupStatus !== 'function') {
          throw new DomainError('SETUP_NOT_CONFIGURED', 503, 'تهيئة أول أدمن مش متاحة في بيئة الاختبار المحلية.');
        }
        sendJson(response, 200, await integrations.getFirstAdminSetupStatus());
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/api/v3/setup/admin') {
      try {
        const body = await readJsonBody(request);
        if (typeof integrations.createFirstAdmin !== 'function') {
          throw new DomainError('SETUP_NOT_CONFIGURED', 503, 'تهيئة أول أدمن مش متاحة في بيئة الاختبار المحلية.');
        }
        sendJson(response, 201, await integrations.createFirstAdmin(body));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && Object.hasOwn(WEB_ASSETS, request.url)) {
      try {
        const [relativePath, contentType] = WEB_ASSETS[request.url];
        const content = await readFile(resolveV3Path(relativePath));
        response.writeHead(200, {
          'content-type': contentType,
          'content-length': content.length,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer',
          'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
        });
        response.end(content);
      } catch {
        sendJson(response, 500, { error: 'web_asset_unavailable' });
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/api/v3/auth/sessions') {
      try {
        const body = await readJsonBody(request);
        if (typeof integrations.createSession !== 'function') {
          throw new DomainError('AUTH_NOT_CONFIGURED', 503, 'خدمة الدخول مش متاحة في بيئة الاختبار المحلية.');
        }
        sendJson(response, 200, await integrations.createSession(body));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/api/v3/auth/logout') {
      try {
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.revokeSession !== 'function') {
          throw new DomainError('AUTH_NOT_CONFIGURED', 503, 'خدمة الدخول مش متاحة في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.revokeSession(principal));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url === '/api/v3/auth/me') {
      try {
        if (typeof integrations.resolvePrincipal !== 'function') {
          throw new DomainError('AUTH_NOT_CONFIGURED', 503, 'خدمة الدخول مش متاحة في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, {
          profile: {
            userId: principal.userId,
            deviceId: principal.deviceId,
            appCode: principal.appCode,
            role: principal.role,
            permissionCodes: principal.permissionCodes
          }
        });
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'POST' && request.url === '/api/v3/sync/push') {
      try {
        const body = await readJsonBody(request);
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.dispatchOperations !== 'function') {
          throw new DomainError('SYNC_NOT_CONFIGURED', 503, 'خدمة المزامنة مش متاحة في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const result = await integrations.dispatchOperations(principal, body.operations);
        sendJson(response, 200, result);
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/sync/operations/')) {
      try {
        const match = new RegExp('^/api/v3/sync/operations/(' + UUID_PATH_RE + ')$', 'i').exec(request.url);
        if (!match) throw new DomainError('INVALID_OPERATION_ID', 400, 'معرّف العملية غير صالح.');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.getOperationReceipt !== 'function') {
          throw new DomainError('SYNC_NOT_CONFIGURED', 503, 'خدمة المزامنة مش متاحة في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const receipt = await integrations.getOperationReceipt(principal, match[1]);
        if (!receipt) throw new DomainError('OPERATION_RECEIPT_NOT_FOUND', 404, 'إيصال العملية مش موجود على الجهاز ده.');
        sendJson(response, 200, { receipt });
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/sync/pull')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/sync/pull') throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.pullOperationOutcomes !== 'function') {
          throw new DomainError('SYNC_NOT_CONFIGURED', 503, 'خدمة المزامنة مش متاحة في بيئة الاختبار المحلية.');
        }
        const filters = {};
        for (const name of ['cursor', 'limit']) {
          const values = url.searchParams.getAll(name);
          if (values.length > 1) throw new DomainError('INVALID_SYNC_PULL_FILTER', 400, 'مؤشر أو حد صفحة المزامنة غير صالح.');
          if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
        }
        for (const name of url.searchParams.keys()) {
          if (!['cursor', 'limit'].includes(name)) throw new DomainError('INVALID_SYNC_PULL_FILTER', 400, 'مؤشر أو حد صفحة المزامنة غير صالح.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.pullOperationOutcomes(principal, filters));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.url?.startsWith('/api/v3/admin/employees/options')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (request.method !== 'GET' || url.pathname !== '/api/v3/admin/employees/options') {
          throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        }
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listLinkableEmployees !== 'function') {
          throw new DomainError('ADMIN_EMPLOYEES_NOT_CONFIGURED', 503, 'قائمة الموظفين غير متاحة في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const filters = {};
        for (const name of ['cursor', 'limit', 'search']) {
          const values = url.searchParams.getAll(name);
          if (values.length > 1) throw new DomainError('INVALID_ADMIN_EMPLOYEE_FILTER', 400, 'فلتر الموظفين غير صالح.');
          if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
        }
        for (const name of url.searchParams.keys()) {
          if (!['cursor', 'limit', 'search'].includes(name)) {
            throw new DomainError('INVALID_ADMIN_EMPLOYEE_FILTER', 400, 'فلتر الموظفين غير صالح.');
          }
        }
        sendJson(response, 200, await integrations.listLinkableEmployees(principal, filters));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.url?.startsWith('/api/v3/admin/users')) {
      try {
        if (typeof integrations.resolvePrincipal !== 'function') {
          throw new DomainError('ADMIN_USERS_NOT_CONFIGURED', 503, 'إدارة الحسابات مش متاحة في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        if (request.method === 'GET') {
          const url = new URL(request.url, 'http://127.0.0.1');
          if (url.pathname !== '/api/v3/admin/users') throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
          if (typeof integrations.listAdminUsers !== 'function') {
            throw new DomainError('ADMIN_USERS_NOT_CONFIGURED', 503, 'إدارة الحسابات مش متاحة في بيئة الاختبار المحلية.');
          }
          const filters = {};
          for (const name of ['cursor', 'limit', 'status', 'role', 'search']) {
            const values = url.searchParams.getAll(name);
            if (values.length > 1) throw new DomainError('INVALID_ADMIN_USERS_FILTER', 400, 'فلتر الحسابات غير صالح.');
            if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
          }
          for (const name of url.searchParams.keys()) {
            if (!['cursor', 'limit', 'status', 'role', 'search'].includes(name)) {
              throw new DomainError('INVALID_ADMIN_USERS_FILTER', 400, 'فلتر الحسابات غير صالح.');
            }
          }
          sendJson(response, 200, await integrations.listAdminUsers(principal, filters));
        } else if (request.method === 'POST' && request.url === '/api/v3/admin/users') {
          if (typeof integrations.createAdminUser !== 'function') {
            throw new DomainError('ADMIN_USERS_NOT_CONFIGURED', 503, 'إدارة الحسابات مش متاحة في بيئة الاختبار المحلية.');
          }
          sendJson(response, 201, await integrations.createAdminUser(principal, await readJsonBody(request)));
        } else {
          const match = new RegExp('^/api/v3/admin/users/(' + UUID_PATH_RE + ')/status$', 'i').exec(request.url);
          if (request.method !== 'PATCH' || !match || typeof integrations.changeAdminUserStatus !== 'function') {
            throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
          }
          sendJson(response, 200, await integrations.changeAdminUserStatus(principal, match[1], await readJsonBody(request)));
        }
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.url?.startsWith('/api/v3/admin/devices')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (request.method !== 'GET' || url.pathname !== '/api/v3/admin/devices') {
          throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        }
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listAdminDevices !== 'function') {
          throw new DomainError('ADMIN_DEVICES_NOT_CONFIGURED', 503, 'إدارة الأجهزة مش متاحة في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const filters = {};
        for (const name of ['cursor', 'limit', 'status', 'appCode']) {
          const values = url.searchParams.getAll(name);
          if (values.length > 1) throw new DomainError('INVALID_ADMIN_DEVICES_FILTER', 400, 'فلتر الأجهزة غير صالح.');
          if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
        }
        for (const name of url.searchParams.keys()) {
          if (!['cursor', 'limit', 'status', 'appCode'].includes(name)) {
            throw new DomainError('INVALID_ADMIN_DEVICES_FILTER', 400, 'فلتر الأجهزة غير صالح.');
          }
        }
        sendJson(response, 200, await integrations.listAdminDevices(principal, filters));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }    if (request.url?.startsWith('/api/v3/admin/approvals')) {
      try {
        if (typeof integrations.resolvePrincipal !== 'function') {
          throw new DomainError('ADMIN_APPROVALS_NOT_CONFIGURED', 503, 'مراجعة الاعتمادات مش متاحة في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        if (request.method === 'GET') {
          const url = new URL(request.url, 'http://127.0.0.1');
          if (url.pathname !== '/api/v3/admin/approvals' || typeof integrations.listAdminApprovals !== 'function') {
            throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
          }
          const filters = {};
          for (const name of ['cursor', 'limit', 'state']) {
            const values = url.searchParams.getAll(name);
            if (values.length > 1) throw new DomainError('INVALID_APPROVAL_FILTER', 400, 'فلتر الاعتمادات غير صالح.');
            if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
          }
          for (const name of url.searchParams.keys()) {
            if (!['cursor', 'limit', 'state'].includes(name)) throw new DomainError('INVALID_APPROVAL_FILTER', 400, 'فلتر الاعتمادات غير صالح.');
          }
          sendJson(response, 200, await integrations.listAdminApprovals(principal, filters));
        } else {
          const match = new RegExp('^/api/v3/admin/approvals/(' + UUID_PATH_RE + ')/decision$', 'i').exec(request.url);
          if (request.method !== 'POST' || !match || typeof integrations.decideAdminApproval !== 'function') {
            throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
          }
          sendJson(response, 200, await integrations.decideAdminApproval(principal, match[1], await readJsonBody(request)));
        }
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.url?.startsWith('/api/v3/admin/conflicts')) {
      try {
        if (typeof integrations.resolvePrincipal !== 'function') {
          throw new DomainError('ADMIN_CONFLICTS_NOT_CONFIGURED', 503, 'مراجعة التعارضات مش متاحة في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        if (request.method === 'GET') {
          const url = new URL(request.url, 'http://127.0.0.1');
          if (url.pathname !== '/api/v3/admin/conflicts') throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
          if (typeof integrations.listAdminConflicts !== 'function') {
            throw new DomainError('ADMIN_CONFLICTS_NOT_CONFIGURED', 503, 'مراجعة التعارضات مش متاحة في بيئة الاختبار المحلية.');
          }
          const filters = {};
          for (const name of ['cursor', 'limit', 'state']) {
            const values = url.searchParams.getAll(name);
            if (values.length > 1) throw new DomainError('INVALID_CONFLICT_FILTER', 400, 'فلتر التعارضات غير صالح.');
            if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
          }
          for (const name of url.searchParams.keys()) {
            if (!['cursor', 'limit', 'state'].includes(name)) {
              throw new DomainError('INVALID_CONFLICT_FILTER', 400, 'فلتر التعارضات غير صالح.');
            }
          }
          sendJson(response, 200, await integrations.listAdminConflicts(principal, filters));
        } else {
          const match = new RegExp('^/api/v3/admin/conflicts/(' + UUID_PATH_RE + ')/decision$', 'i').exec(request.url);
          if (request.method !== 'POST' || !match || typeof integrations.decideAdminConflict !== 'function') {
            throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
          }
          sendJson(response, 200, await integrations.decideAdminConflict(principal, match[1], await readJsonBody(request)));
        }
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.url?.startsWith('/api/v3/admin/diagnostics')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (typeof integrations.resolvePrincipal !== 'function') {
          throw new DomainError('DIAGNOSTICS_NOT_CONFIGURED', 503, 'سجل التشخيص مش متاح في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        if (request.method === 'GET' && url.pathname === '/api/v3/admin/diagnostics') {
          if (typeof integrations.listAdminDiagnostics !== 'function') {
            throw new DomainError('DIAGNOSTICS_NOT_CONFIGURED', 503, 'سجل التشخيص مش متاح في بيئة الاختبار المحلية.');
          }
          const filters = {};
          for (const name of ['cursor', 'limit', 'status', 'appCode']) {
            const values = url.searchParams.getAll(name);
            if (values.length > 1) throw new DomainError('INVALID_DIAGNOSTIC_FILTER', 400, 'فلتر تقارير التشخيص غير صالح.');
            if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
          }
          for (const name of url.searchParams.keys()) {
            if (!['cursor', 'limit', 'status', 'appCode'].includes(name)) {
              throw new DomainError('INVALID_DIAGNOSTIC_FILTER', 400, 'فلتر تقارير التشخيص غير صالح.');
            }
          }
          sendJson(response, 200, await integrations.listAdminDiagnostics(principal, filters));
        } else if (request.method === 'POST' && url.pathname === '/api/v3/admin/diagnostics/import') {
          if (url.searchParams.size > 0 || typeof integrations.importAdminDiagnostic !== 'function') {
            throw new DomainError('DIAGNOSTICS_NOT_CONFIGURED', 503, 'استيراد تقارير التشخيص مش متاح في بيئة الاختبار المحلية.');
          }
          const result = await integrations.importAdminDiagnostic(principal, await readJsonBody(request));
          sendJson(response, result.duplicate ? 200 : 201, result);
        } else {
          const match = new RegExp('^/api/v3/admin/diagnostics/(' + UUID_PATH_RE + ')/status$', 'i').exec(url.pathname);
          if (request.method !== 'PATCH' || !match || url.searchParams.size > 0
              || typeof integrations.changeAdminDiagnosticStatus !== 'function') {
            throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
          }
          sendJson(response, 200, await integrations.changeAdminDiagnosticStatus(principal, match[1], await readJsonBody(request)));
        }
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.url?.startsWith('/api/v3/admin/releases')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (typeof integrations.resolvePrincipal !== 'function') {
          throw new DomainError('RELEASES_NOT_CONFIGURED', 503, 'إدارة الإصدارات مش متاحة في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        if (request.method === 'GET' && url.pathname === '/api/v3/admin/releases') {
          if (typeof integrations.listAdminReleases !== 'function') {
            throw new DomainError('RELEASES_NOT_CONFIGURED', 503, 'إدارة الإصدارات مش متاحة في بيئة الاختبار المحلية.');
          }
          const filters = {};
          for (const name of ['cursor', 'limit', 'status', 'appCode']) {
            const values = url.searchParams.getAll(name);
            if (values.length > 1) throw new DomainError('INVALID_RELEASE_FILTER', 400, 'فلتر سجل الإصدارات غير صالح.');
            if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
          }
          for (const name of url.searchParams.keys()) {
            if (!['cursor', 'limit', 'status', 'appCode'].includes(name)) {
              throw new DomainError('INVALID_RELEASE_FILTER', 400, 'فلتر سجل الإصدارات غير صالح.');
            }
          }
          sendJson(response, 200, await integrations.listAdminReleases(principal, filters));
        } else if (request.method === 'POST' && url.pathname === '/api/v3/admin/releases') {
          if (url.searchParams.size > 0) {
            throw new DomainError('INVALID_RELEASE_FILTER', 400, 'طلب إنشاء الإصدار لا يقبل فلاتر.');
          }
          if (typeof integrations.createAdminRelease !== 'function') {
            throw new DomainError('RELEASES_NOT_CONFIGURED', 503, 'إدارة الإصدارات مش متاحة في بيئة الاختبار المحلية.');
          }
          sendJson(response, 201, await integrations.createAdminRelease(principal, await readJsonBody(request)));
        } else {
          const match = new RegExp('^/api/v3/admin/releases/(' + UUID_PATH_RE + ')/status$', 'i').exec(url.pathname);
          if (request.method !== 'PATCH' || !match || url.searchParams.size > 0
              || typeof integrations.changeAdminReleaseStatus !== 'function') {
            throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
          }
          sendJson(response, 200, await integrations.changeAdminReleaseStatus(principal, match[1], await readJsonBody(request)));
        }
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/admin/audit')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/admin/audit') throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listAuditEvents !== 'function') {
          throw new DomainError('AUDIT_NOT_CONFIGURED', 503, 'سجل النشاط مش متاح في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const filters = {};
        for (const name of ['actorId', 'entityId', 'entityType', 'from', 'to', 'cursor', 'limit']) {
          const values = url.searchParams.getAll(name);
          if (values.length > 1) throw new DomainError('INVALID_AUDIT_FILTER', 400, 'فلتر سجل النشاط مش صالح.');
          if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
        }
        sendJson(response, 200, await integrations.listAuditEvents(principal, filters));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/maintenance/machines/')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        const match = new RegExp('^/api/v3/maintenance/machines/(' + UUID_PATH_RE + ')/history$', 'i').exec(url.pathname);
        if (!match) throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listMachineIdentityHistory !== 'function') {
          throw new DomainError('MACHINE_HISTORY_NOT_CONFIGURED', 503, 'تاريخ الماكينة مش متاح في بيئة الاختبار المحلية.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const filters = {};
        for (const name of ['cursor', 'limit']) {
          const values = url.searchParams.getAll(name);
          if (values.length > 1) throw new DomainError('INVALID_MACHINE_HISTORY_FILTER', 400, 'فلتر تاريخ الماكينة مش صالح.');
          if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
        }
        for (const name of url.searchParams.keys()) {
          if (!['cursor', 'limit'].includes(name)) throw new DomainError('INVALID_MACHINE_HISTORY_FILTER', 400, 'فلتر تاريخ الماكينة مش صالح.');
        }
        sendJson(response, 200, await integrations.listMachineIdentityHistory(principal, match[1], filters));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if ((request.method === 'GET' || request.method === 'POST') && request.url?.startsWith('/api/v3/maintenance/reports')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (typeof integrations.resolvePrincipal !== 'function') {
          throw new DomainError('REPORTS_NOT_CONFIGURED', 503, 'خدمة تقارير الصيانة مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        if (request.method === 'GET' && url.pathname === '/api/v3/maintenance/reports/photo-preview') {
          const fields = {};
          for (const name of ['clientId', 'month', 'fileId', 'sourceType', 'sourceId']) {
            const values = url.searchParams.getAll(name);
            if (values.length !== 1) throw new DomainError('REPORT_PHOTO_PREVIEW_FILTER_INVALID', 400, 'فلاتر معاينة الصورة ناقصة أو مكررة.');
            fields[name] = values[0];
          }
          if (url.searchParams.size !== 5 || [...url.searchParams.keys()].some((name) => !['clientId', 'month', 'fileId', 'sourceType', 'sourceId'].includes(name))) {
            throw new DomainError('REPORT_PHOTO_PREVIEW_FILTER_INVALID', 400, 'فلاتر معاينة الصورة غير مدعومة.');
          }
          if (typeof integrations.getMaintenanceReportPhotoPreview !== 'function') {
            throw new DomainError('REPORTS_NOT_CONFIGURED', 503, 'معاينة صور التقرير مش متاحة في بيئة V3 دي.');
          }
          sendReportPhotoPreview(response, await integrations.getMaintenanceReportPhotoPreview(principal, fields.clientId, fields.month, fields.fileId, fields.sourceType, fields.sourceId));
        } else if (request.method === 'GET' && url.pathname === '/api/v3/maintenance/reports/clients') {
          if (url.searchParams.size > 0) throw new DomainError('REPORT_FILTER_INVALID', 400, 'قائمة العملاء لا تقبل فلاتر إضافية.');
          if (typeof integrations.listMaintenanceReportClients !== 'function') {
            throw new DomainError('REPORTS_NOT_CONFIGURED', 503, 'قائمة عملاء تقارير الصيانة مش متاحة في بيئة V3 دي.');
          }
          sendJson(response, 200, { clients: await integrations.listMaintenanceReportClients(principal) });
        } else if (request.method === 'GET' && url.pathname === '/api/v3/maintenance/reports/candidates') {
          const clientIds = url.searchParams.getAll('clientId');
          const months = url.searchParams.getAll('month');
          if (url.searchParams.size !== 2 || clientIds.length !== 1 || months.length !== 1) {
            throw new DomainError('REPORT_FILTER_INVALID', 400, 'فلتر بيانات التقرير لازم يحتوي عميلًا وشهرًا مرة واحدة.');
          }
          if (typeof integrations.getMaintenanceReportCandidates !== 'function') {
            throw new DomainError('REPORTS_NOT_CONFIGURED', 503, 'بيانات التقرير الشهرية مش متاحة في بيئة V3 دي.');
          }
          sendJson(response, 200, await integrations.getMaintenanceReportCandidates(principal, clientIds[0], months[0]));
        } else if (request.method === 'POST' && url.pathname === '/api/v3/maintenance/reports') {
          if (url.searchParams.size > 0 || typeof integrations.createMaintenanceReportVersion !== 'function') {
            throw new DomainError('REPORTS_NOT_CONFIGURED', 503, 'إنشاء مسودة تقرير الصيانة مش متاح في بيئة V3 دي.');
          }
          const report = await integrations.createMaintenanceReportVersion(principal, await readJsonBody(request));
          sendJson(response, report.duplicate ? 200 : 201, report);
        } else if (request.method === 'GET' && url.pathname === '/api/v3/maintenance/reports') {
          if (typeof integrations.listMaintenanceReportVersions !== 'function') {
            throw new DomainError('REPORTS_NOT_CONFIGURED', 503, 'سجل تقارير الصيانة مش متاح في بيئة V3 دي.');
          }
          const fields = {};
          for (const name of ['clientId', 'month', 'reportKind']) {
            const values = url.searchParams.getAll(name);
            if (values.length > 1) throw new DomainError('REPORT_FILTER_INVALID', 400, 'فلتر سجل التقارير مكرر.');
            if (values.length === 1) fields[name] = values[0];
          }
          if ([...url.searchParams.keys()].some((name) => !['clientId', 'month', 'reportKind'].includes(name))) {
            throw new DomainError('REPORT_FILTER_INVALID', 400, 'فلتر سجل التقارير غير معروف.');
          }
          sendJson(response, 200, { reports: await integrations.listMaintenanceReportVersions(principal, fields.clientId, fields.month, fields.reportKind) });
        } else {
          const exportMatch = new RegExp('^/api/v3/maintenance/reports/(' + UUID_PATH_RE + ')/export$', 'i').exec(url.pathname);
          if (exportMatch) {
            const formats = url.searchParams.getAll('format');
            if (url.searchParams.size !== 1 || formats.length !== 1 || !['pdf', 'powerpoint'].includes(formats[0])) {
              throw new DomainError('REPORT_EXPORT_FILTER_INVALID', 400, 'طلب تنزيل التقرير لازم يحدد PDF أو PowerPoint مرة واحدة.');
            }
            if (typeof integrations.exportMaintenanceReport !== 'function') {
              throw new DomainError('REPORT_EXPORT_NOT_CONFIGURED', 503, 'تصدير ملفات تقارير الصيانة مش متاح في بيئة V3 دي.');
            }
            const artifact = await integrations.exportMaintenanceReport(principal, exportMatch[1], formats[0]);
            if (!artifact || artifact.reportKind !== formats[0]
                || !/^\d{4}-(0[1-9]|1[0-2])$/.test(artifact.month ?? '')
                || !Number.isSafeInteger(Number(artifact.version)) || Number(artifact.version) < 1) {
              throw new DomainError('REPORT_EXPORT_FAILED', 500, 'بيانات ملف التقرير الناتج غير مكتملة.');
            }
            sendReportArtifact(response, artifact);
          } else {
            const match = new RegExp('^/api/v3/maintenance/reports/(' + UUID_PATH_RE + ')$', 'i').exec(url.pathname);
            if (!match || url.searchParams.size > 0 || typeof integrations.getMaintenanceReportVersion !== 'function') {
              throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
            }
            sendJson(response, 200, await integrations.getMaintenanceReportVersion(principal, match[1]));
          }
        }
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/admin/gps/duty-sessions')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/admin/gps/duty-sessions') throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listDutyGpsPlayback !== 'function') {
          throw new DomainError('GPS_NOT_CONFIGURED', 503, 'قراءة سجل GPS مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const filters = {};
        for (const name of ['serviceDate', 'employeeId']) {
          const values = url.searchParams.getAll(name);
          if (values.length > 1) throw new DomainError('GPS_FILTER_INVALID', 400, 'فلتر سجل GPS مكرر.');
          if (values.length === 1) filters[name] = values[0];
        }
        if ([...url.searchParams.keys()].some((name) => !['serviceDate', 'employeeId'].includes(name))) {
          throw new DomainError('GPS_FILTER_INVALID', 400, 'فلتر سجل GPS غير معروف.');
        }
        sendJson(response, 200, await integrations.listDutyGpsPlayback(principal, filters));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/admin/gps/routes/propose')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/admin/gps/routes/propose' || typeof integrations.resolvePrincipal !== 'function'
            || typeof integrations.proposeRemainingMaintenanceRoute !== 'function') {
          throw new DomainError('ROUTE_PROPOSAL_NOT_CONFIGURED', 503, 'اقتراح مسار V3 مش متاح في البيئة دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const values = url.searchParams.getAll('dutySessionId');
        if (values.length !== 1 || [...url.searchParams.keys()].some((name) => name !== 'dutySessionId')) {
          throw new DomainError('ROUTE_FILTER_INVALID', 400, 'جلسة الدوام مطلوبة مرة واحدة فقط.');
        }
        sendJson(response, 200, await integrations.proposeRemainingMaintenanceRoute(principal, values[0]));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/inventory/overview')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/inventory/overview' || url.searchParams.size > 0) {
          throw new DomainError('INVALID_INVENTORY_FILTER', 400, 'المسار ده مش بيقبل فلاتر إضافية.');
        }
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.getInventoryOverview !== 'function') {
          throw new DomainError('INVENTORY_NOT_CONFIGURED', 503, 'قراءة المخزون والعهد مش متاحة في بيئة V3 دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.getInventoryOverview(principal));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/inventory/offcuts')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/inventory/offcuts') throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        const filters = {};
        for (const name of ['materialId', 'widthMm', 'lengthMm', 'thicknessMm', 'allowRotation']) {
          const values = url.searchParams.getAll(name);
          if (values.length > 1) throw new DomainError('INVALID_OFFCUT_FILTER', 400, 'فلاتر البواقي مش صالحة.');
          if (values.length === 1) filters[name] = name === 'allowRotation'
            ? values[0] === 'true' ? true : values[0] === 'false' ? false : undefined
            : values[0];
          if (values.length === 1 && name === 'allowRotation' && filters[name] === undefined) {
            throw new DomainError('INVALID_OFFCUT_FILTER', 400, 'اختيار الدوران لازم يكون true أو false.');
          }
        }
        for (const name of url.searchParams.keys()) {
          if (!['materialId', 'widthMm', 'lengthMm', 'thicknessMm', 'allowRotation'].includes(name)) {
            throw new DomainError('INVALID_OFFCUT_FILTER', 400, 'فلتر البواقي غير معروف.');
          }
        }
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.getOffcutCandidates !== 'function') {
          throw new DomainError('INVENTORY_NOT_CONFIGURED', 503, 'اقتراح بواقي المخزون مش متاح في البيئة دي.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.getOffcutCandidates(principal, filters));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/maintenance/directory')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/maintenance/directory') throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listMaintenanceDirectory !== 'function') {
          throw new DomainError('DIRECTORY_NOT_CONFIGURED', 503, 'دليل الصيانة مش متاح في بيئة الاختبار المحلية.');
        }
        const filters = {};
        for (const name of ['entity', 'clientId', 'areaId', 'search', 'cursor', 'limit']) {
          const values = url.searchParams.getAll(name);
          if (values.length > 1) throw new DomainError('INVALID_DIRECTORY_FILTER', 400, 'فلتر دليل الصيانة مش صالح.');
          if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
        }
        for (const name of url.searchParams.keys()) {
          if (!['entity', 'clientId', 'areaId', 'search', 'cursor', 'limit'].includes(name)) {
            throw new DomainError('INVALID_DIRECTORY_FILTER', 400, 'فلتر دليل الصيانة مش صالح.');
          }
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.listMaintenanceDirectory(principal, filters));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/api/v3/rep/maintenance-work')) {
      try {
        const url = new URL(request.url, 'http://127.0.0.1');
        if (url.pathname !== '/api/v3/rep/maintenance-work') throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        if (typeof integrations.resolvePrincipal !== 'function' || typeof integrations.listAssignedMaintenanceWork !== 'function') {
          throw new DomainError('MAINTENANCE_WORK_NOT_CONFIGURED', 503, 'قائمة مهام المندوب مش متاحة في بيئة V3 دي.');
        }
        const filters = {};
        for (const name of ['cursor', 'limit']) {
          const values = url.searchParams.getAll(name);
          if (values.length > 1) throw new DomainError('INVALID_ASSIGNED_WORK_FILTER', 400, 'فلتر مهام الصيانة غير صالح.');
          if (values.length === 1) filters[name] = name === 'limit' ? Number(values[0]) : values[0];
        }
        for (const name of url.searchParams.keys()) {
          if (!['cursor', 'limit'].includes(name)) throw new DomainError('INVALID_ASSIGNED_WORK_FILTER', 400, 'فلتر مهام الصيانة غير صالح.');
        }
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        sendJson(response, 200, await integrations.listAssignedMaintenanceWork(principal, filters));
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    if (request.url?.startsWith('/api/v3/files') || request.url?.startsWith('/api/v3/admin/files')) {
      try {
        if (typeof integrations.resolvePrincipal !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'خدمة الملفات مش متاحة في بيئة V3 دي.');
        const principal = await integrations.resolvePrincipal(request);
        if (!principal) throw new DomainError('UNAUTHENTICATED', 401, 'سجّل الدخول الأول.');
        const url = new URL(request.url, 'http://127.0.0.1');
        const transferMatch = new RegExp('^/api/v3/files/transfers/(' + UUID_PATH_RE + ')(?:/(chunks|complete))?$', 'i').exec(url.pathname);
        const downloadMatch = new RegExp('^/api/v3/files/downloads/(' + UUID_PATH_RE + ')(?:/chunks)?$', 'i').exec(url.pathname);
        const linkMatch = new RegExp('^/api/v3/files/(' + UUID_PATH_RE + ')/links$', 'i').exec(url.pathname);
        const linkActionMatch = new RegExp('^/api/v3/files/links/(' + UUID_PATH_RE + ')/detach$', 'i').exec(url.pathname);
        const restoreMatch = new RegExp('^/api/v3/admin/files/links/(' + UUID_PATH_RE + ')/restore$', 'i').exec(url.pathname);
        const fileScanMatch = new RegExp('^/api/v3/admin/files/(' + UUID_PATH_RE + ')/scan$', 'i').exec(url.pathname);
        const downloadFilterPath = url.pathname.startsWith('/api/v3/files/downloads/');
        const listedFilterPath = ['/api/v3/files/links', '/api/v3/admin/files/links/deleted', '/api/v3/admin/files/integrity', '/api/v3/admin/files/unlinked', '/api/v3/admin/files/pending-scan'].includes(url.pathname);
        if (!downloadFilterPath && !listedFilterPath && url.searchParams.size > 0) {
          throw new DomainError('INVALID_FILE_FILTER', 400, 'المسار ده مش بيقبل فلاتر إضافية.');
        }

        if (request.method === 'POST' && url.pathname === '/api/v3/files/transfers') {
          if (typeof integrations.createFileUploadTransfer !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'مخزن الملفات المشفّر مش متاح في بيئة V3 دي.');
          sendJson(response, 201, await integrations.createFileUploadTransfer(principal, await readJsonBody(request)));
        } else if (request.method === 'POST' && url.pathname === '/api/v3/files/downloads') {
          if (typeof integrations.createFileDownloadTransfer !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'تنزيل المرفقات مش متاح في بيئة V3 دي.');
          sendJson(response, 201, await integrations.createFileDownloadTransfer(principal, await readJsonBody(request)));
        } else if (request.method === 'GET' && downloadMatch && !url.pathname.endsWith('/chunks')) {
          if (typeof integrations.getFileDownloadTransfer !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'استكمال التنزيل مش متاح.');
          const entityType = url.searchParams.getAll('entityType');
          const entityId = url.searchParams.getAll('entityId');
          if (entityType.length !== 1 || entityId.length !== 1 || [...url.searchParams.keys()].some((name) => !['entityType', 'entityId'].includes(name))) {
            throw new DomainError('INVALID_FILE_FILTER', 400, 'بيانات الكيان مطلوبة مرة واحدة لاستكمال التنزيل.');
          }
          sendJson(response, 200, await integrations.getFileDownloadTransfer(principal, downloadMatch[1], entityType[0], entityId[0]));
        } else if (request.method === 'GET' && downloadMatch && url.pathname.endsWith('/chunks')) {
          if (typeof integrations.readFileDownloadChunk !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'تنزيل أجزاء المرفقات مش متاح.');
          const fields = {};
          for (const name of ['entityType', 'entityId', 'offset', 'size']) {
            const values = url.searchParams.getAll(name);
            if (values.length > 1) throw new DomainError('INVALID_FILE_FILTER', 400, 'فلتر جزء التنزيل مكرر.');
            if (values.length === 1) fields[name] = values[0];
          }
          if ([...url.searchParams.keys()].some((name) => !['entityType', 'entityId', 'offset', 'size'].includes(name))
              || !fields.entityType || !fields.entityId || fields.offset === undefined
              || !/^(0|[1-9][0-9]*)$/.test(fields.offset)
              || (fields.size !== undefined && !/^[1-9][0-9]*$/.test(fields.size))) {
            throw new DomainError('INVALID_FILE_FILTER', 400, 'موضع أو حجم جزء التنزيل غير صالح.');
          }
          const offset = Number(fields.offset);
          const size = fields.size === undefined ? undefined : Number(fields.size);
          if (!Number.isSafeInteger(offset) || (size !== undefined && !Number.isSafeInteger(size))) {
            throw new DomainError('INVALID_FILE_FILTER', 400, 'موضع أو حجم جزء التنزيل خارج الحد.');
          }
          const chunk = await integrations.readFileDownloadChunk(principal, downloadMatch[1], fields.entityType, fields.entityId, offset, size);
          sendFileChunk(response, chunk);
        } else if (request.method === 'GET' && transferMatch && !transferMatch[2]) {
          if (typeof integrations.getFileUploadTransfer !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'خدمة استكمال الرفع مش متاحة.');
          sendJson(response, 200, await integrations.getFileUploadTransfer(principal, transferMatch[1]));
        } else if (request.method === 'PUT' && transferMatch?.[2] === 'chunks') {
          if (typeof integrations.appendFileUploadChunk !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'خدمة استكمال الرفع مش متاحة.');
          const rawOffset = request.headers?.['upload-offset'];
          if (typeof rawOffset !== 'string' || !/^(0|[1-9][0-9]*)$/.test(rawOffset) || !Number.isSafeInteger(Number(rawOffset))) {
            throw new DomainError('FILE_CHUNK_OFFSET_INVALID', 400, 'موضع استكمال الملف غير صالح.');
          }
          const bytes = await readFileChunk(request);
          sendJson(response, 200, await integrations.appendFileUploadChunk(principal, transferMatch[1], Number(rawOffset), bytes));
        } else if (request.method === 'POST' && transferMatch?.[2] === 'complete') {
          if (typeof integrations.completeFileUploadTransfer !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'خدمة إنهاء الرفع مش متاحة.');
          sendJson(response, 200, await integrations.completeFileUploadTransfer(principal, transferMatch[1]));
        } else if (request.method === 'POST' && linkMatch) {
          if (typeof integrations.attachFileLink !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'خدمة ربط المرفقات مش متاحة.');
          sendJson(response, 201, await integrations.attachFileLink(principal, { ...await readJsonBody(request), fileId: linkMatch[1] }));
        } else if (request.method === 'GET' && url.pathname === '/api/v3/files/links') {
          if (typeof integrations.listFileLinks !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'خدمة قراءة المرفقات مش متاحة.');
          const filters = {};
          for (const name of ['entityType', 'entityId']) {
            const values = url.searchParams.getAll(name);
            if (values.length !== 1) throw new DomainError('INVALID_FILE_FILTER', 400, 'نوع الكيان ومعرّفه مطلوبان مرة واحدة.');
            filters[name] = values[0];
          }
          for (const name of url.searchParams.keys()) if (!['entityType', 'entityId'].includes(name)) throw new DomainError('INVALID_FILE_FILTER', 400, 'فلتر المرفق مش معروف.');
          sendJson(response, 200, { links: await integrations.listFileLinks(principal, filters.entityType, filters.entityId) });
        } else if (request.method === 'POST' && linkActionMatch) {
          if (typeof integrations.detachFileLink !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'خدمة سلة المرفقات مش متاحة.');
          const body = await readJsonBody(request);
          sendJson(response, 200, await integrations.detachFileLink(principal, linkActionMatch[1], body.operationId));
        } else if (request.method === 'GET' && url.pathname === '/api/v3/admin/files/links/deleted') {
          if (typeof integrations.previewDeletedFileLinks !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'معاينة استرجاع المرفقات مش متاحة.');
          const values = url.searchParams.getAll('limit');
          if (values.length > 1 || [...url.searchParams.keys()].some((name) => name !== 'limit')) throw new DomainError('INVALID_FILE_FILTER', 400, 'فلتر سلة المرفقات مش صالح.');
          const limit = values.length ? Number(values[0]) : undefined;
          sendJson(response, 200, { links: await integrations.previewDeletedFileLinks(principal, limit) });
        } else if (request.method === 'POST' && restoreMatch) {
          if (typeof integrations.restoreFileLink !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'استرجاع المرفق مش متاح.');
          const body = await readJsonBody(request);
          sendJson(response, 200, await integrations.restoreFileLink(principal, restoreMatch[1], body.operationId));
        } else if (request.method === 'GET' && url.pathname === '/api/v3/admin/files/integrity') {
          if (typeof integrations.listFileIntegrityIssues !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'مراجعة سلامة المرفقات مش متاحة.');
          const values = url.searchParams.getAll('limit');
          if (values.length > 1 || [...url.searchParams.keys()].some((name) => name !== 'limit')) throw new DomainError('INVALID_FILE_FILTER', 400, 'فلتر سلامة المرفقات مش صالح.');
          const limit = values.length ? Number(values[0]) : undefined;
          sendJson(response, 200, { issues: await integrations.listFileIntegrityIssues(principal, limit) });
        } else if (request.method === 'GET' && url.pathname === '/api/v3/admin/files/unlinked') {
          if (typeof integrations.previewUnlinkedFileRecords !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'معاينة سجلات الملفات غير المرتبطة مش متاحة.');
          const values = url.searchParams.getAll('limit');
          if (values.length > 1 || [...url.searchParams.keys()].some((name) => name !== 'limit')) throw new DomainError('INVALID_FILE_FILTER', 400, 'فلتر معاينة الملفات غير المرتبطة مش صالح.');
          const limit = values.length ? Number(values[0]) : undefined;
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
            throw new DomainError('INVALID_FILE_FILTER', 400, 'حد معاينة الملفات لازم يكون من 1 لـ100.');
          }
          sendJson(response, 200, { files: await integrations.previewUnlinkedFileRecords(principal, limit) });
        } else if (request.method === 'GET' && url.pathname === '/api/v3/admin/files/pending-scan') {
          if (typeof integrations.listPendingFileContentReviews !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'قائمة مراجعة الملفات مش متاحة.');
          const values = url.searchParams.getAll('limit');
          if (values.length > 1 || [...url.searchParams.keys()].some((name) => name !== 'limit')) throw new DomainError('INVALID_FILE_FILTER', 400, 'فلتر مراجعة الملفات مش صالح.');
          const limit = values.length ? Number(values[0]) : undefined;
          if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
            throw new DomainError('INVALID_FILE_FILTER', 400, 'حد قائمة مراجعة الملفات لازم يكون من 1 لـ100.');
          }
          sendJson(response, 200, { files: await integrations.listPendingFileContentReviews(principal, limit) });
        } else if (request.method === 'POST' && fileScanMatch) {
          if (typeof integrations.reviewPendingFileContent !== 'function') throw new DomainError('FILES_NOT_CONFIGURED', 503, 'مراجعة محتوى الملفات مش متاحة.');
          const body = await readJsonBody(request);
          if (Object.keys(body).length) throw new DomainError('INVALID_FILE_REVIEW', 400, 'طلب مراجعة الملف لا يقبل بيانات إضافية.');
          sendJson(response, 200, await integrations.reviewPendingFileContent(principal, fileScanMatch[1]));
        } else {
          throw new DomainError('NOT_FOUND', 404, 'المسار مش موجود.');
        }
      } catch (error) {
        const safe = toApiError(error, randomUUID());
        sendJson(response, safe.status, safe.body);
      }
      return;
    }
    sendJson(response, 404, { error: 'not_found' });
  };
}

export function createApiServer(env = process.env, integrations = {}) {
  return createServer(createApiHandler(env, integrations));
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : '';
const isDirectInvocation = invokedPath && pathToFileURL(invokedPath).href === import.meta.url;

if (isDirectInvocation) {
  if (!process.argv.includes('--start-local')) {
    process.stderr.write('Refusing to start without the explicit --start-local flag.\n');
    process.exitCode = 2;
  } else {
    void startLocalApi(process.argv.includes('--with-local-db')).catch((error) => {
      process.stderr.write('MADAR V3 local API failed to start: ' + (error?.code ?? 'LOCAL_START_FAILED') + '\n');
      process.exitCode = 1;
    });
  }
}

async function startLocalApi(withDatabase) {
  const config = readLocalConfig(process.env);
  let pool = null;
  let integrations = {};
  let fileStore = null;
  let transferStagingStore = null;
  let contentScanner = null;
  try {
  if (withDatabase) {
    const [{ openLocalV3Database }, { createPostgresTransactionAdapter }, { createV3ApiIntegrations }] = await Promise.all([
      import('../../src/db/local-runtime-database.mjs'),
      import('../../src/db/postgres-transaction-adapter.mjs'),
      import('./integrations.mjs')
    ]);
    const dbName = process.argv.includes('--demo-db') ? 'madar_v3_demo' : (process.env.MADAR_V3_LOCAL_DB_NAME || 'madar_v3_local');
    pool = await openLocalV3Database({ databaseName: dbName });
    if (process.platform === 'win32') {
      const [{ createWindowsDpapiFileKeyProvider }, { createEncryptedLocalFileStore }, { createEncryptedTransferStagingStore }, { createWindowsDefenderAmsiScanner }] = await Promise.all([
        import('../../src/files/windows-dpapi-file-key-provider.mjs'),
        import('../../src/files/encrypted-local-file-store.mjs'),
        import('../../src/files/encrypted-transfer-staging-store.mjs'),
        import('../../src/files/windows-defender-amsi-scanner.mjs')
      ]);
      const masterKey = await createWindowsDpapiFileKeyProvider()();
      try {
        const fileKey = createHmac('sha256', masterKey).update('MADAR-V3:file-content:v1').digest();
        const transferKey = createHmac('sha256', masterKey).update('MADAR-V3:file-transfer-staging:v1').digest();
        fileStore = createEncryptedLocalFileStore({ key: fileKey });
        transferStagingStore = createEncryptedTransferStagingStore({ key: transferKey });
        contentScanner = createWindowsDefenderAmsiScanner();
        fileKey.fill(0);
        transferKey.fill(0);
      } finally {
        masterKey.fill(0);
      }
    }
    integrations = createV3ApiIntegrations(createPostgresTransactionAdapter(pool), { fileStore, transferStagingStore, contentScanner });
  }
  } catch (error) {
    fileStore?.close();
    transferStagingStore?.close();
    contentScanner = null;
    await pool?.end();
    throw error;
  }
  const server = createApiServer(process.env, integrations);
  try {
    await new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(config.apiPort, config.host, resolveListen);
    });
  } catch (error) {
    fileStore?.close();
    transferStagingStore?.close();
    contentScanner = null;
    await pool?.end();
    throw error;
  }
  process.stdout.write('MADAR V3 local API listening on ' + config.host + ':' + config.apiPort
    + (withDatabase ? ' with the isolated local V3 database.\n' : '.\n'));
  const shutdown = () => server.close(async () => {
    fileStore?.close();
    transferStagingStore?.close();
    contentScanner = null;
    await pool?.end();
    process.exit(0);
  });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}




