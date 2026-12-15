import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DomainError } from './api-errors.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const V3_ROOT = resolve(MODULE_DIR, '../..');
const FONT_PATH = resolve(V3_ROOT, 'assets/fonts/NotoNaskhArabic-Regular.ttf');
const BROWSER_PATH = resolve(V3_ROOT, '.tools/playwright-browsers');
const MAX_PDF_BYTES = 30 * 1024 * 1024;

process.env.PLAYWRIGHT_BROWSERS_PATH = BROWSER_PATH;

function fail(code, status, message) {
  throw new DomainError(code, status, message);
}

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

export async function loadArabicFont() {
  const font = await readFile(FONT_PATH).catch(() => null);
  if (!font?.length) fail('DOCUMENT_FONT_MISSING', 503, 'خط المستندات العربي مش متاح في بيئة V3 دي.');
  return font;
}

export function formatArabicDateTime(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Intl.DateTimeFormat('ar-EG', {
    calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Cairo'
  }).format(date);
}

export function formatArabicDate(value) {
  if (!value) return '';
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00.000Z`);
    if (Number.isFinite(date.getTime())) {
      return new Intl.DateTimeFormat('ar-EG', {
        calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit', timeZone: 'UTC'
      }).format(date);
    }
  }
  return formatArabicDateTime(value).split('،')[0];
}

export async function renderArabicHtmlToPdf(html, { errorCode = 'DOCUMENT_PDF_FAILED', maxBytes = MAX_PDF_BYTES } = {}) {
  if (typeof html !== 'string' || !html.trim()) throw new TypeError('html document is required');
  let browser;
  try {
    const { chromium } = await import('playwright');
    browser = await chromium.launch({ headless: true, args: ['--disable-background-networking', '--disable-extensions', '--disable-sync'] });
    const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: 'block' });
    await context.route('**/*', (route) => {
      const url = route.request().url();
      return url === 'about:blank' || url.startsWith('data:') ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: 'load' });
    const bytes = await page.pdf({ format: 'A4', printBackground: true, displayHeaderFooter: false, preferCSSPageSize: true });
    await context.close();
    if (!Buffer.isBuffer(bytes) || bytes.length < 100 || bytes.length > maxBytes || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      fail(errorCode, 500, 'ملف PDF الناتج لم يجتز فحص سلامة الملف.');
    }
    return bytes;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    fail(errorCode, 503, 'تعذر توليد PDF محليًا. تأكد من تثبيت محرك Chromium الخاص بـMADAR V3.');
  } finally {
    await browser?.close().catch(() => {});
  }
}

export function wrapArabicDocumentHtml({ title, fontBase64, body, extraCss = '' }) {
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'">
<title>${escapeHtml(title)}</title><style>
@font-face{font-family:MadarNaskh;src:url(data:font/ttf;base64,${fontBase64}) format('truetype');font-weight:400;font-display:block}
@page{size:A4;margin:14mm}
*{box-sizing:border-box}html{direction:rtl}body{font-family:MadarNaskh,Arial,sans-serif;color:#17253a;font-size:11pt;line-height:1.55;margin:0;print-color-adjust:exact;-webkit-print-color-adjust:exact}
h1,h2,h3,p{margin:0 0 7px}h1{font-size:22pt;color:#102642}h2{font-size:15pt;color:#135b58;border-bottom:2px solid #d5e5e2;padding-bottom:5px;margin:0 0 12px}
.ltr{direction:ltr;unicode-bidi:isolate;display:inline-block;text-align:left}.muted{color:#5b6d82;font-size:9.5pt}
.doc-header{display:flex;justify-content:space-between;align-items:flex-start;gap:12px;border:1px solid #dbe5ed;border-radius:12px;padding:14px;margin-bottom:14px;background:#f4f8fa}
.brand{font-size:15pt;color:#135b58;font-weight:700}.doc-total{font-size:18pt;color:#102642;font-weight:700}
table{width:100%;border-collapse:collapse;margin:10px 0 14px}th,td{border:1px solid #dbe5ed;padding:7px 8px;text-align:right;vertical-align:top}
th{background:#eef5f4;color:#135b58}td.num,th.num{direction:ltr;text-align:left;white-space:nowrap}
.summary{display:grid;grid-template-columns:1fr 1fr;gap:8px 16px;margin:10px 0}
.summary div{display:flex;justify-content:space-between;border-bottom:1px dashed #dbe5ed;padding:4px 0}
.summary .grand{font-weight:700;color:#102642;border-bottom:2px solid #135b58}
.badge{display:inline-block;border-radius:999px;padding:2px 9px;background:#e8f2ef;color:#135b58;font-size:9pt}
.footer{margin-top:18px;border-top:1px solid #dbe5ed;padding-top:8px;color:#5b6d82;font-size:9pt}
${extraCss}
</style></head><body>${body}</body></html>`;
}
