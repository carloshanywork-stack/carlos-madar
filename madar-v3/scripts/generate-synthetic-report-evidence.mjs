import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import JSZip from 'jszip';
import {
  buildMaintenanceReportHtmlForReview,
  prepareMaintenanceReportPhotos,
  renderMaintenanceReportPdf,
  renderMaintenanceReportPowerpoint
} from '../src/maintenance/report-document-service.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const evidenceRoot = resolve(root, '..', '.madar-development', 'evidence');
const trackingRoot = resolve(root, '..', '.madar-development');
if (evidenceRoot !== resolve(trackingRoot, 'evidence') || !evidenceRoot.startsWith(trackingRoot + sep)) {
  throw new Error('Synthetic report evidence path escaped local V3 tracking.');
}

const secret = 'ملاحظة داخلية صناعية تستبعد من العرض العام';
const visitId = '123e4567-e89b-42d3-a456-426614174022';
const svg = Buffer.from(`
<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
  <defs><linearGradient id="wall" x2="0" y2="1"><stop stop-color="#dfe8ed"/><stop offset="1" stop-color="#bbcbd4"/></linearGradient></defs>
  <rect width="960" height="540" fill="url(#wall)"/><rect x="78" y="400" width="804" height="66" rx="6" fill="#9aabb2"/>
  <rect x="260" y="62" width="438" height="350" rx="20" fill="#f6f7f5" stroke="#778994" stroke-width="8"/>
  <path d="M278 82h400v58H278z" fill="#e8b52d"/><rect x="319" y="176" width="244" height="132" rx="8" fill="#173d50"/>
  <rect x="338" y="195" width="206" height="94" rx="3" fill="#91bdc5"/><rect x="583" y="180" width="81" height="52" rx="6" fill="#d9e1e4"/>
  <circle cx="622" cy="276" r="16" fill="#66808a"/><circle cx="622" cy="323" r="16" fill="#66808a"/>
  <rect x="346" y="337" width="189" height="23" rx="4" fill="#aab8bc"/><rect x="371" y="378" width="140" height="18" rx="3" fill="#788e97"/>
  <path d="M198 430h565" stroke="#e8b52d" stroke-width="12"/>
</svg>`);

function photo(index, role) {
  return {
    fileId: `123e4567-e89b-42d3-a456-4266141740${30 + index}`,
    sourceType: 'visit', sourceId: visitId, role, displayPosition: index,
    mimeType: 'image/svg+xml', displayName: `${role === 'before' ? 'قبل' : 'بعد'}-صناعي-${index + 1}.svg`
  };
}

function snapshot(kind, photos) {
  const card = {
    cardId: '123e4567-e89b-42d3-a456-426614174025',
    siteId: '123e4567-e89b-42d3-a456-426614174026',
    siteName: 'فرع مدينة نصر التجريبي', machineCode: 'ATM-42', machineName: 'ماكينة اختبار بنكية',
    status: 'completed', permitRequired: false,
    visits: [
      { visitId, startedAt: '2026-11-10T08:00:00.000Z', endedAt: '2026-11-10T08:30:00.000Z', outcome: 'completed', publicReason: 'ضعف تدفق الهواء' },
      { visitId: '123e4567-e89b-42d3-a456-426614174027', startedAt: '2026-11-18T09:00:00.000Z', endedAt: '2026-11-18T09:25:00.000Z', outcome: 'completed', publicReason: 'اختبار بعد التنظيف' }
    ],
    photos,
    publicReasons: [{ label: 'مراجعة فلتر التبريد' }],
    publicActions: [{ label: 'تنظيف الفلتر واختبار التشغيل' }]
  };
  const common = {
    schemaVersion: 1, reportKind: kind, client: { id: 'synthetic-client', code: 'CIB', name: 'عميل تجريبي — بيانات صناعية' },
    month: '2026-11', areaCount: 1, cardCount: 1, visitCount: 2,
    areas: [{ areaName: 'المنطقة المركزية التجريبية', cards: [card] }]
  };
  return {
    ...common,
    ...(kind === 'pdf' ? { internalNotes: [
      { areaName: 'المنطقة المركزية التجريبية', siteName: card.siteName, machineCode: card.machineCode, text: secret },
      { areaName: 'المنطقة المركزية التجريبية', siteName: card.siteName, machineCode: card.machineCode,
        sourceMonth: '2026-11', dueMonth: '2026-12', status: 'pending_admin', followUpId: 'synthetic-follow-up',
        followUpText: 'مراجعة أداء الماكينة بعد أسبوع — متابعة صناعية' }
    ] } : { internalNotes: [{ machineCode: card.machineCode, text: secret }] })
  };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

await mkdir(evidenceRoot, { recursive: true });
const pdfSnapshot = snapshot('pdf', [photo(0, 'before'), photo(1, 'after')]);
const powerpointSnapshot = snapshot('powerpoint', Array.from({ length: 7 }, (_, index) => photo(index, index % 2 ? 'after' : 'before')));
const pdfPhotos = await prepareMaintenanceReportPhotos(pdfSnapshot, async () => svg);
const powerpointPhotos = await prepareMaintenanceReportPhotos(powerpointSnapshot, async () => svg);
const pdfBytes = await renderMaintenanceReportPdf(pdfSnapshot, pdfPhotos);
const powerpointBytes = await renderMaintenanceReportPowerpoint(powerpointSnapshot, powerpointPhotos);
const names = {
  pdf: 'report-export-current-2026-12-14.pdf',
  powerpoint: 'report-export-current-2026-12-14.pptx',
  htmlReview: 'report-export-current-html-review-2026-12-14.png',
  internalReview: 'report-export-current-internal-review-2026-12-14.png',
  manifest: 'report-export-current-2026-12-14.json'
};
const pdfPath = resolve(evidenceRoot, names.pdf);
const powerpointPath = resolve(evidenceRoot, names.powerpoint);
await writeFile(pdfPath, pdfBytes, { flag: 'w' });
await writeFile(powerpointPath, powerpointBytes, { flag: 'w' });

const powerpointArchive = await JSZip.loadAsync(powerpointBytes);
const presentationXml = await Promise.all(Object.values(powerpointArchive.files)
  .filter((entry) => entry.name.endsWith('.xml'))
  .map((entry) => entry.async('string')));
if (presentationXml.join('\n').includes(secret)) throw new Error('Private synthetic note leaked into PowerPoint.');

const html = await buildMaintenanceReportHtmlForReview(pdfSnapshot, pdfPhotos, { includeInternalNotes: true });
const { chromium } = await import('playwright');
const browser = await chromium.launch({ headless: true, args: ['--disable-background-networking', '--disable-extensions', '--disable-sync'] });
try {
  const page = await browser.newPage({ viewport: { width: 1240, height: 1240 }, deviceScaleFactor: 1 });
  await page.setContent(html, { waitUntil: 'load' });
  await page.screenshot({ path: resolve(evidenceRoot, names.htmlReview), fullPage: true });
  await page.locator('.internal').screenshot({ path: resolve(evidenceRoot, names.internalReview) });
} finally {
  await browser.close();
}

const evidence = {
  mode: 'synthetic-only',
  generatedAt: new Date().toISOString(),
  artifacts: {
    pdf: { file: names.pdf, sha256: sha256(pdfBytes), bytes: pdfBytes.length, selectedInternalNotes: 2 },
    powerpoint: { file: names.powerpoint, sha256: sha256(powerpointBytes), bytes: powerpointBytes.length, selectedPhotos: 7, internalNotesIncluded: false },
    htmlReview: names.htmlReview,
    internalReview: names.internalReview
  },
  sourceDatabase: 'none',
  externalConnections: 'none',
  dataClassification: 'fabricated sample values and vector image'
};
await writeFile(resolve(evidenceRoot, names.manifest), JSON.stringify(evidence, null, 2) + '\n', { flag: 'w' });
process.stdout.write(JSON.stringify(evidence, null, 2) + '\n');
