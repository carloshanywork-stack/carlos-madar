import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import PptxGenJS from 'pptxgenjs';
import sharp from 'sharp';
import { DomainError } from '../core/api-errors.mjs';

const MODULE_DIR = dirname(fileURLToPath(import.meta.url));
const V3_ROOT = resolve(MODULE_DIR, '../..');
const FONT_PATH = resolve(V3_ROOT, 'assets/fonts/NotoNaskhArabic-Regular.ttf');
const BROWSER_PATH = resolve(V3_ROOT, '.tools/playwright-browsers');
const MAX_PHOTOS = 250;
const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_PHOTO_BYTES = 50 * 1024 * 1024;
const MAX_PIXELS = 20_000_000;
const MAX_PDF_BYTES = 80 * 1024 * 1024;
const MAX_POWERPOINT_CARDS = 1000;
const MAX_POWERPOINT_SLIDES = 1500;

process.env.PLAYWRIGHT_BROWSERS_PATH = BROWSER_PATH;
const { chromium } = await import('playwright');

function fail(code, status, message) {
  throw new DomainError(code, status, message);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function formatReportMonth(value) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return 'غير محدد';
  const date = new Date(`${value}-01T00:00:00.000Z`);
  return new Intl.DateTimeFormat('ar-EG', { calendar: 'gregory', numberingSystem: 'latn', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date);
}

function formatReportDateTime(value) {
  if (typeof value !== 'string' || !value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'غير محدد';
  return new Intl.DateTimeFormat('ar-EG', {
    calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Cairo'
  }).format(date);
}

function localizedEnum(value, labels) {
  return typeof value === 'string' && Object.hasOwn(labels, value) ? labels[value] : 'غير محدد';
}

const CARD_STATUS_LABELS = Object.freeze({
  pending: 'معلق', assigned: 'مُسند', in_progress: 'قيد التنفيذ', visited: 'تمت الزيارة',
  completed: 'مكتمل', deferred: 'مؤجل', cancelled: 'ملغي'
});
const VISIT_OUTCOME_LABELS = Object.freeze({
  completed: 'مكتملة', deferred: 'مؤجلة', no_access: 'تعذر الدخول', cancelled: 'ملغاة', in_progress: 'قيد التنفيذ'
});
const FOLLOW_UP_STATUS_LABELS = Object.freeze({
  pending_admin: 'بانتظار مراجعة الأدمن', scheduled: 'مجدولة', completed: 'مكتملة', cancelled: 'ملغاة'
});

function photoKey(photo) {
  return `${photo.fileId}:${photo.sourceType}:${photo.sourceId}`;
}

function collectPhotos(snapshot) {
  const photos = [];
  for (const area of snapshot?.areas ?? []) {
    for (const card of area.cards ?? []) photos.push(...(card.photos ?? []));
  }
  if (photos.length > MAX_PHOTOS) fail('REPORT_TOO_LARGE', 413, 'عدد الصور المختارة أكبر من حد التصدير الآمن.');
  return photos;
}

export async function prepareMaintenanceReportPhotos(snapshot, loadPhoto) {
  if (!snapshot || typeof loadPhoto !== 'function') throw new TypeError('report snapshot and photo loader are required');
  const prepared = new Map();
  let totalBytes = 0;
  for (const photo of collectPhotos(snapshot)) {
    const key = photoKey(photo);
    if (prepared.has(key)) continue;
    const source = await loadPhoto(photo);
    if (!Buffer.isBuffer(source) || source.length === 0 || source.length > 50 * 1024 * 1024) {
      fail('REPORT_PHOTO_INVALID', 422, 'في صورة مختارة حجمها أو محتواها غير صالح للتصدير.');
    }
    let normalized;
    try {
      const pipeline = sharp(source, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate();
      const meta = await pipeline.metadata();
      if (!meta.width || !meta.height || meta.width * meta.height > MAX_PIXELS) {
        fail('REPORT_PHOTO_INVALID', 422, 'أبعاد إحدى الصور المختارة أكبر من حد المعالجة الآمن.');
      }
      const result = await pipeline.resize(1800, 1800, { fit: 'inside', withoutEnlargement: true })
        .flatten({ background: '#ffffff' }).jpeg({ quality: 86, mozjpeg: true }).toBuffer({ resolveWithObject: true });
      normalized = result;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      fail('REPORT_PHOTO_INVALID', 422, 'تعذر تجهيز إحدى الصور المختارة للتقرير.');
    }
    if (normalized.data.length > MAX_PHOTO_BYTES || totalBytes + normalized.data.length > MAX_TOTAL_PHOTO_BYTES) {
      fail('REPORT_TOO_LARGE', 413, 'حجم الصور بعد تجهيزها أكبر من حد التصدير الآمن.');
    }
    totalBytes += normalized.data.length;
    prepared.set(key, Object.freeze({
      fileId: photo.fileId,
      mimeType: 'image/jpeg',
      bytes: normalized.data,
      width: normalized.info.width,
      height: normalized.info.height,
      dataUri: `data:image/jpeg;base64,${normalized.data.toString('base64')}`
    }));
  }
  return prepared;
}

export async function renderMaintenanceReportPhotoThumbnail(source) {
  if (!Buffer.isBuffer(source) || source.length === 0 || source.length > 50 * 1024 * 1024) {
    fail('REPORT_PHOTO_INVALID', 422, 'الصورة غير صالحة للمعاينة.');
  }
  try {
    const pipeline = sharp(source, { limitInputPixels: MAX_PIXELS, failOn: 'error' }).rotate();
    const meta = await pipeline.metadata();
    if (!meta.width || !meta.height || meta.width * meta.height > MAX_PIXELS) fail('REPORT_PHOTO_INVALID', 422, 'أبعاد الصورة أكبر من حد المعاينة الآمن.');
    const result = await pipeline.resize(800, 600, { fit: 'inside', withoutEnlargement: true })
      .flatten({ background: '#ffffff' }).jpeg({ quality: 64, mozjpeg: true }).toBuffer({ resolveWithObject: true });
    if (result.data.length > 1024 * 1024) fail('REPORT_PHOTO_INVALID', 422, 'حجم معاينة الصورة بعد التجهيز أكبر من الحد المسموح.');
    return Object.freeze({ bytes: result.data, mimeType: 'image/jpeg' });
  } catch (error) {
    if (error instanceof DomainError) throw error;
    fail('REPORT_PHOTO_INVALID', 422, 'تعذر تجهيز معاينة الصورة.');
  }
}

function inlineImage(photo, prepared) {
  const result = prepared.get(photoKey(photo));
  if (!result) fail('REPORT_PHOTO_NOT_READY', 409, 'صورة مختارة مش متاحة حاليًا للتقرير.');
  return result;
}

function formatCounts(snapshot) {
  const counts = snapshot.counts ?? {};
  const photos = (snapshot.areas ?? []).reduce((total, area) => total + (area.cards ?? []).reduce((cardTotal, card) => cardTotal + (card.photos ?? []).length, 0), 0);
  return `${Number(counts.areas ?? snapshot.areaCount ?? 0)} منطقة · ${Number(counts.cards ?? snapshot.cardCount ?? 0)} كارت · ${Number(counts.visits ?? snapshot.visitCount ?? 0)} زيارة · ${Number(counts.photos ?? photos)} صورة`;
}

function renderVisit(visit) {
  const when = [formatReportDateTime(visit.startedAt), formatReportDateTime(visit.endedAt)].filter(Boolean).join(' إلى ');
  return `<li><time>${escapeHtml(when || 'غير محدد')}</time><strong>${escapeHtml(localizedEnum(visit.outcome, VISIT_OUTCOME_LABELS))}</strong><p>${escapeHtml(visit.publicReason || 'بدون سبب عام')}</p></li>`;
}

function renderCard(card, prepared) {
  const photos = (card.photos ?? []).map((photo) => {
    const source = inlineImage(photo, prepared);
    return `<figure><img src="${source.dataUri}" alt="${escapeHtml(photo.role === 'before' ? 'صورة قبل الصيانة' : 'صورة بعد الصيانة')}"><figcaption>${escapeHtml(photo.role === 'before' ? 'قبل الصيانة' : 'بعد الصيانة')}</figcaption></figure>`;
  }).join('');
  const reasons = (card.publicReasons ?? []).map((item) => `<li>${escapeHtml(item.label)}</li>`).join('');
  const actions = (card.publicActions ?? []).map((item) => `<li>${escapeHtml(item.label)}</li>`).join('');
  const visits = (card.visits ?? []).map(renderVisit).join('');
  return `<article class="card">
    <h3><span class="ltr">${escapeHtml(card.machineCode || 'بدون كود')}</span> · ${escapeHtml(card.machineName || 'ماكينة')}</h3>
    <p class="meta">الحالة: ${escapeHtml(localizedEnum(card.status, CARD_STATUS_LABELS))}${card.permitRequired ? ' · تصريح مطلوب' : ''}</p>
    <h4>الزيارات</h4><ul class="visits">${visits || '<li>لا توجد زيارة مسجلة في النسخة.</li>'}</ul>
    ${reasons ? `<h4>الأسباب المختارة</h4><ul>${reasons}</ul>` : ''}
    ${actions ? `<h4>الإجراءات المختارة</h4><ul>${actions}</ul>` : ''}
    ${photos ? `<div class="photos">${photos}</div>` : ''}
  </article>`;
}

function renderArea(area, prepared) {
  const sites = new Map();
  for (const card of area.cards ?? []) {
    const key = card.siteId || card.siteName || 'unknown-site';
    if (!sites.has(key)) sites.set(key, { name: card.siteName || 'موقع بدون اسم', cards: [] });
    sites.get(key).cards.push(card);
  }
  const siteContent = [...sites.values()].map((site) => `<section class="site"><h3 class="site-title">${escapeHtml(site.name)}</h3>${site.cards.map((card) => renderCard(card, prepared)).join('')}</section>`).join('');
  return `<section class="area"><h2>${escapeHtml(area.areaName || 'منطقة بدون اسم')}</h2>${siteContent}</section>`;
}

function buildMaintenanceReportHtml(snapshot, prepared, { includeInternalNotes = false, fontBase64 }) {
  const areas = (snapshot.areas ?? []).map((area) => renderArea(area, prepared)).join('');
  const notes = includeInternalNotes && Array.isArray(snapshot.internalNotes) && snapshot.internalNotes.length
    ? `<section class="internal"><h2>ملاحظات داخلية ومتابعات</h2>${snapshot.internalNotes.map((item) => {
      const followUp = item.followUpId
        ? `<p class="follow-up-meta">شهر النشأة ${escapeHtml(formatReportMonth(item.sourceMonth))} · شهر الاستحقاق ${escapeHtml(formatReportMonth(item.dueMonth))} · الحالة ${escapeHtml(localizedEnum(item.status, FOLLOW_UP_STATUS_LABELS))}${item.completedAt ? ` · تاريخ التنفيذ ${escapeHtml(formatReportDateTime(item.completedAt))}` : ''}</p>`
        : '';
      const location = [item.areaName, item.siteName, item.machineCode].filter(Boolean).join(' · ');
      return `<article><strong>${escapeHtml(location)}</strong><p>${escapeHtml(item.text || item.followUpText || '')}</p>${followUp}</article>`;
    }).join('')}</section>`
    : '';
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'">
    <title>تقرير الصيانة الشهري</title><style>
      @font-face{font-family:MadarNaskh;src:url(data:font/ttf;base64,${fontBase64}) format('truetype');font-weight:400;font-display:block}
      @page{size:A4;margin:14mm}
      *{box-sizing:border-box}html{direction:rtl}body{font-family:MadarNaskh,Arial,sans-serif;color:#17253a;font-size:11pt;line-height:1.55;margin:0;print-color-adjust:exact;-webkit-print-color-adjust:exact}
      h1,h2,h3,h4,p,ul{margin:0 0 7px}h1{font-size:23pt;color:#102642}h2{font-size:16pt;color:#135b58;border-bottom:2px solid #d5e5e2;padding-bottom:5px;margin:0 0 10px}h3{font-size:13pt;color:#17253a}h4{font-size:10pt;color:#135b58;margin-top:8px}
      .cover{border:1px solid #dbe5ed;border-radius:12px;padding:15px;margin:0 0 16px;background:#f4f8fa}.cover p{color:#496077}.ltr{direction:ltr;unicode-bidi:isolate;display:inline-block;text-align:left}.area{break-before:page;page-break-before:always}.area:first-of-type{break-before:auto;page-break-before:auto}.site{margin:0 0 10px}.site-title{font-size:11pt;color:#526b7a;margin:0 0 6px}.card{break-inside:avoid;border:1px solid #dbe5ed;border-radius:10px;padding:11px;margin:0 0 10px}.meta{color:#5b6d82;font-size:9pt}.visits{padding-right:18px}.visits li{display:grid;grid-template-columns:1fr auto;gap:3px 10px;margin-bottom:7px;padding-bottom:5px;border-bottom:1px solid #e5ebef}.visits li>p{grid-column:1/-1;margin:0}.photos{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin-top:9px}.photos figure{margin:0;border:1px solid #e0e7ee;border-radius:7px;padding:5px;break-inside:avoid}.photos img{display:block;max-width:100%;width:auto;height:auto;max-height:230px;margin:auto;object-fit:contain}.photos figcaption{font-size:8pt;color:#53667a;margin-top:4px}.internal{break-before:page;page-break-before:always;background:#fff8e8;padding:12px;border:1px solid #e7d6ad;border-radius:10px}.internal article{break-inside:avoid;border-bottom:1px solid #e7d6ad;padding:7px 0}.internal p{white-space:pre-wrap}.follow-up-meta{font-size:9pt;color:#53667a}
    </style></head><body>
      <header class="cover"><h1>تقرير الصيانة الشهري</h1><p>${escapeHtml(snapshot.client?.name || 'عميل')} · ${escapeHtml(formatReportMonth(snapshot.month))}</p><p>${escapeHtml(formatCounts(snapshot))}</p></header>
      ${areas || '<p>لا توجد مناطق في النسخة.</p>'}${notes}
    </body></html>`;
}

export async function buildMaintenanceReportHtmlForReview(snapshot, preparedPhotos = new Map(), options = {}) {
  const font = await readFile(FONT_PATH);
  return buildMaintenanceReportHtml(snapshot, preparedPhotos, {
    includeInternalNotes: options.includeInternalNotes === true,
    fontBase64: font.toString('base64')
  });
}

export async function renderMaintenanceReportPdf(snapshot, preparedPhotos = new Map()) {
  if (!snapshot || typeof snapshot !== 'object') throw new TypeError('report snapshot is required');
  const font = await readFile(FONT_PATH).catch(() => null);
  if (!font?.length) fail('REPORT_EXPORT_NOT_CONFIGURED', 503, 'خط التقرير العربي مش متاح في بيئة V3 دي.');
  const html = buildMaintenanceReportHtml(snapshot, preparedPhotos, {
    includeInternalNotes: true,
    fontBase64: font.toString('base64')
  });
  let browser;
  try {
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
    if (!Buffer.isBuffer(bytes) || bytes.length < 100 || bytes.length > MAX_PDF_BYTES || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      fail('REPORT_EXPORT_FAILED', 500, 'ملف PDF الناتج لم يجتز فحص سلامة الملف.');
    }
    return bytes;
  } catch (error) {
    if (error instanceof DomainError) throw error;
    fail('REPORT_EXPORT_FAILED', 503, 'تعذر توليد PDF محليًا. تأكد من تثبيت محرك Chromium الخاص بـMADAR V3.');
  } finally {
    await browser?.close().catch(() => {});
  }
}

function textOptions(extra = {}) {
  return { fontFace: 'Arial', fontSize: 12, color: '17253A', align: 'right', valign: 'mid', rtlMode: true,
    lang: 'ar-EG', breakLine: false, margin: 0.05, ...extra };
}

function cardText(card) {
  const lines = [
    `${card.machineCode || 'بدون كود'} · ${card.machineName || 'ماكينة'}`,
    `الموقع: ${card.siteName || 'موقع بدون اسم'}`,
    `الحالة: ${localizedEnum(card.status, CARD_STATUS_LABELS)}${card.permitRequired ? ' · تصريح مطلوب' : ''}`,
    'الزيارات:',
    ...(card.visits ?? []).map((visit) => `• ${formatReportDateTime(visit.startedAt)} · ${localizedEnum(visit.outcome, VISIT_OUTCOME_LABELS)} · ${visit.publicReason || 'بدون سبب عام'}`),
    ...((card.publicReasons ?? []).length ? ['الأسباب: ' + card.publicReasons.map((item) => item.label).join('، ')] : []),
    ...((card.publicActions ?? []).length ? ['الإجراءات: ' + card.publicActions.map((item) => item.label).join('، ')] : [])
  ];
  return lines.join('\n');
}

export async function renderMaintenanceReportPowerpoint(snapshot, preparedPhotos = new Map()) {
  if (!snapshot || typeof snapshot !== 'object') throw new TypeError('public report snapshot is required');
  const cards = (snapshot.areas ?? []).flatMap((area) => (area.cards ?? []).map((card) => ({ area, card })));
  if (cards.length > MAX_POWERPOINT_CARDS) fail('REPORT_TOO_LARGE', 413, 'عدد الكروت أكبر من الحد الآمن لملف PowerPoint.');
  const plannedSlideCount = cards.reduce((count, { card }) => count + Math.max(1, Math.ceil((card.photos ?? []).length / 6)), 1);
  if (plannedSlideCount > MAX_POWERPOINT_SLIDES) fail('REPORT_TOO_LARGE', 413, 'عدد شرائح PowerPoint أكبر من الحد الآمن.');
  const pptx = new PptxGenJS();
  pptx.layout = 'LAYOUT_WIDE';
  pptx.author = 'مدار V3';
  pptx.subject = `تقرير صيانة ${formatReportMonth(snapshot.month)}`;
  pptx.title = 'تقرير الصيانة الشهري';
  pptx.lang = 'ar-EG';
  pptx.rtlMode = true;
  pptx.theme = { headFontFace: 'Arial', bodyFontFace: 'Arial', lang: 'ar-EG' };
  const cover = pptx.addSlide();
  cover.background = { color: 'F4F8FA' };
  cover.addText('تقرير الصيانة الشهري', textOptions({ x: 0.7, y: 1.4, w: 11.9, h: 0.7, fontSize: 28, bold: true, color: '102642' }));
  cover.addText(`${snapshot.client?.name || 'عميل'} · ${formatReportMonth(snapshot.month)}`, textOptions({ x: 0.7, y: 2.25, w: 11.9, h: 0.5, fontSize: 20, color: '135B58' }));
  cover.addText(formatCounts(snapshot), textOptions({ x: 0.7, y: 2.9, w: 11.9, h: 0.55, fontSize: 16, color: '496077' }));
  cover.addText('نسخة إدارية عامة', textOptions({ x: 0.7, y: 6.55, w: 11.9, h: 0.35, fontSize: 10, color: '6B7785' }));
  let pageNumber = 0;
  for (const { area, card } of cards) {
    const photos = card.photos ?? [];
    const groups = [];
    for (let offset = 0; offset < photos.length; offset += 6) groups.push(photos.slice(offset, offset + 6));
    if (!groups.length) groups.push([]);
    for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
      pageNumber += 1;
      const slide = pptx.addSlide();
      slide.background = { color: 'FFFFFF' };
      slide.addText(area.areaName || 'منطقة بدون اسم', textOptions({ x: 0.5, y: 0.3, w: 12.3, h: 0.35, fontSize: 12, color: '135B58' }));
      if (groupIndex === 0) {
        slide.addText(cardText(card), textOptions({ x: 0.55, y: 0.85, w: 6.1, h: 5.95, fontSize: 14, valign: 'top', fit: 'shrink', breakLine: false, paraSpaceAfterPt: 5 }));
      } else {
        slide.addText(`${card.machineCode || 'بدون كود'} · ${card.machineName || 'ماكينة'} · صور مختارة إضافية`,
          textOptions({ x: 0.65, y: 0.75, w: 12.0, h: 0.45, fontSize: 18, bold: true, color: '102642' }));
      }
      const detailSlide = groupIndex === 0;
      const columns = detailSlide ? 2 : 3;
      const columnWidth = detailSlide ? 2.75 : 3.85;
      const imageHeight = detailSlide ? 1.35 : 2.25;
      const rowHeight = detailSlide ? 1.9 : 2.8;
      const startX = detailSlide ? 6.95 : 0.65;
      const startY = detailSlide ? 0.9 : 1.35;
      for (let photoIndex = 0; photoIndex < groups[groupIndex].length; photoIndex += 1) {
        const photo = groups[groupIndex][photoIndex];
        const source = inlineImage(photo, preparedPhotos);
        const column = photoIndex % columns;
        const row = Math.floor(photoIndex / columns);
        const x = startX + column * (columnWidth + 0.12);
        const y = startY + row * rowHeight;
        const scale = Math.min(columnWidth / source.width, imageHeight / source.height);
        const width = source.width * scale;
        const height = source.height * scale;
        slide.addImage({ data: source.dataUri, x: x + (columnWidth - width) / 2, y, w: width, h: height });
        slide.addText(photo.role === 'before' ? 'قبل الصيانة' : 'بعد الصيانة', textOptions({
          x, y: y + imageHeight + 0.05, w: columnWidth, h: 0.25, fontSize: 9, color: '53667A'
        }));
      }
      slide.addText(`${pageNumber} / ${plannedSlideCount}`, textOptions({ x: 0.5, y: 7.17, w: 12.3, h: 0.16, fontSize: 8, color: '8995A3' }));
    }
  }
  let output;
  try {
    output = await pptx.write({ outputType: 'nodebuffer' });
  } catch {
    fail('REPORT_EXPORT_FAILED', 500, 'تعذر إنشاء ملف PowerPoint من النسخة العامة.');
  }
  const bytes = Buffer.isBuffer(output) ? output : Buffer.from(output);
  if (bytes.length < 100 || bytes.length > MAX_PDF_BYTES || bytes.subarray(0, 4).toString('binary') !== 'PK\x03\x04') {
    fail('REPORT_EXPORT_FAILED', 500, 'ملف PowerPoint الناتج لم يجتز فحص سلامة الملف.');
  }
  return bytes;
}

