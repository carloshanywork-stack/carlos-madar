import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import JSZip from 'jszip';
import { createV3ApiIntegrations } from '../../apps/api/integrations.mjs';
import {
  buildMaintenanceReportHtmlForReview,
  prepareMaintenanceReportPhotos,
  renderMaintenanceReportPhotoThumbnail,
  renderMaintenanceReportPdf,
  renderMaintenanceReportPowerpoint
} from '../../src/maintenance/report-document-service.mjs';

const fileId = '123e4567-e89b-42d3-a456-426614174021';
const visitId = '123e4567-e89b-42d3-a456-426614174022';
const reportId = '123e4567-e89b-42d3-a456-426614174023';
const adminId = '123e4567-e89b-42d3-a456-426614174024';
const secret = 'ملاحظة_داخلية_خاصة_للاختبار';

function snapshots(photo, sha256, byteSize) {
  const card = {
    cardId: '123e4567-e89b-42d3-a456-426614174025', siteId: '123e4567-e89b-42d3-a456-426614174026',
    siteName: 'فرع مدينة نصر التجريبي', machineCode: 'ATM-42', machineName: 'ماكينة اختبار', status: 'completed', permitRequired: false,
    visits: [{ visitId, startedAt: '2026-11-10T08:00:00.000Z', endedAt: '2026-11-10T08:30:00.000Z', outcome: 'completed', publicReason: 'تمت معاينة الفلتر' }],
    photos: [{ fileId, sourceType: 'visit', sourceId: visitId, role: 'before', displayPosition: 0, mimeType: 'image/png', displayName: 'قبل.png', sha256, byteSize }],
    publicReasons: [{ label: 'مراجعة الفلتر' }], publicActions: [{ label: 'تنظيف وتجربة' }]
  };
  const base = { schemaVersion: 1, client: { id: 'client', code: 'CIB', name: 'عميل تجريبي' }, month: '2026-11', areas: [{ areaName: 'وسط البلد', cards: [card] }] };
  return {
    pdfSnapshot: { ...base, reportKind: 'pdf', areaCount: 1, cardCount: 1, visitCount: 1, internalNotes: [
      { areaName: 'وسط البلد', siteName: 'فرع مدينة نصر التجريبي', machineCode: 'ATM-42', text: secret },
      { areaName: 'وسط البلد', siteName: 'فرع مدينة نصر التجريبي', machineCode: 'ATM-42', sourceMonth: '2026-11', dueMonth: '2026-12', status: 'pending_admin', followUpId: 'follow-up-1', followUpText: 'مراجعة أداء الماكينة بعد أسبوع' }
    ] },
    powerpointSnapshot: { ...base, reportKind: 'powerpoint', areaCount: 1, cardCount: 1, visitCount: 1, internalNotes: [
      { areaName: 'وسط البلد', siteName: 'فرع مدينة نصر التجريبي', machineCode: 'ATM-42', text: secret }
    ] }
  };
}

async function makeImage() {
  return sharp({ create: { width: 160, height: 90, channels: 3, background: '#d8e7ef' } }).png().toBuffer();
}

test('report photo previews are normalized to bounded JPEG thumbnails', async () => {
  const result = await renderMaintenanceReportPhotoThumbnail(await makeImage());
  assert.equal(result.mimeType, 'image/jpeg');
  assert.ok(result.bytes.length > 100 && result.bytes.length <= 1024 * 1024);
  const metadata = await sharp(result.bytes).metadata();
  assert.equal(metadata.format, 'jpeg');
  assert.ok(metadata.width <= 800 && metadata.height <= 600);
});

test('PDF and PowerPoint render Arabic and selected photos, and PowerPoint omits private notes', async () => {
  const image = await makeImage();
  const sha256 = createHash('sha256').update(image).digest('hex');
  const values = snapshots(null, sha256, image.length);
  const prepared = await prepareMaintenanceReportPhotos(values.pdfSnapshot, async () => image);
  const html = await buildMaintenanceReportHtmlForReview(values.pdfSnapshot, prepared, { includeInternalNotes: true });
  assert.match(html, /dir="rtl"/);
  assert.match(html, /تقرير الصيانة الشهري/);
  assert.match(html, new RegExp(secret));
  assert.match(html, /data:image\/jpeg;base64,/);
  assert.match(html, /فرع مدينة نصر التجريبي/);
  assert.match(html, /شهر الاستحقاق/);
  assert.match(html, /مراجعة أداء الماكينة بعد أسبوع/);
  assert.match(html, /نوفمبر 2026/);
  assert.match(html, /مكتملة/);
  assert.doesNotMatch(html, /completed|pending_admin|2026-11-10T08:00:00\.000Z/);
  assert.match(html, /default-src 'none'/);
  assert.doesNotMatch(html, /https?:\/\//);

  const pdf = await renderMaintenanceReportPdf(values.pdfSnapshot, prepared);
  assert.equal(pdf.subarray(0, 5).toString('ascii'), '%PDF-');

  values.powerpointSnapshot.areas[0].cards[0].photos = Array.from({ length: 7 }, (_, index) => ({
    ...values.powerpointSnapshot.areas[0].cards[0].photos[0],
    fileId: `123e4567-e89b-42d3-a456-4266141740${30 + index}`,
    displayPosition: index
  }));
  const preparedPowerpointPhotos = await prepareMaintenanceReportPhotos(values.powerpointSnapshot, async () => image);
  const powerpoint = await renderMaintenanceReportPowerpoint(values.powerpointSnapshot, preparedPowerpointPhotos);
  assert.equal(powerpoint.subarray(0, 4).toString('binary'), 'PK\x03\x04');
  const archive = await JSZip.loadAsync(powerpoint);
  const slide = await archive.file('ppt/slides/slide2.xml').async('string');
  const gallerySlide = await archive.file('ppt/slides/slide3.xml').async('string');
  assert.match(slide, /وسط البلد/);
  assert.match(slide, /الموقع:/);
  assert.match(slide, /مراجعة الفلتر/);
  assert.match(slide, /مكتمل/);
  assert.doesNotMatch(slide, /completed|2026-11-10T08:00:00\.000Z/);
  assert.doesNotMatch(slide, new RegExp(secret));
  assert.match(slide, /rtl="1"/);
  assert.match(gallerySlide, /صور مختارة إضافية/);
  const relationships = await Promise.all(['slide2', 'slide3'].map((name) => archive.file(`ppt/slides/_rels/${name}.xml.rels`).async('string')));
  const imageRelations = relationships.reduce((count, xml) => count + (xml.match(/\/image"/g) ?? []).length, 0);
  assert.equal(imageRelations, 7);
  const allXml = await Promise.all(Object.values(archive.files).filter((item) => item.name.endsWith('.xml')).map((item) => item.async('string')));
  assert.doesNotMatch(allXml.join('\n'), new RegExp(secret));
  const media = Object.keys(archive.files).filter((name) => name.startsWith('ppt/media/'));
  assert.ok(media.length >= 1);
});

test('API report export revalidates selected image link, scan state, stored digest and bytes before PDF generation', async () => {
  const image = await makeImage();
  const sha256 = createHash('sha256').update(image).digest('hex');
  const { pdfSnapshot } = snapshots(null, sha256, image.length);
  let imageLinkActive = true;
  let readCount = 0;
  let storedImageBytes = image;
  const db = {
    async transaction(callback) { return callback(this); },
    async query(sql, params) {
      if (sql.includes('SELECT * FROM report_versions')) return { rows: [{
        id: reportId, client_id: 'client', month: '2026-11', report_kind: 'pdf', version: 2,
        status: 'draft', created_at: new Date('2026-12-14T10:00:00Z'), snapshot_json: { pdfSnapshot, powerpointSnapshot: snapshots(null, sha256, image.length).powerpointSnapshot }
      }] };
      if (sql.includes('FROM files f')) {
        assert.match(sql, /scan_state='accepted'/);
        assert.match(sql, /storage_target='v3_local_encrypted'/);
        assert.match(sql, /status='verified'/);
        assert.match(sql, /FOR SHARE OF f, l, fl/);
        return { rows: imageLinkActive ? [{ sha256, byte_size: image.length, mime_type: 'image/png', role: 'before' }] : [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    }
  };
  const fileStore = { async get(key, metadata) {
    assert.equal(key, `${sha256.slice(0, 2)}/${sha256}.m3f`);
    assert.deepEqual(metadata, { sha256, byteSize: image.length });
    readCount += 1;
    return storedImageBytes;
  } };
  const integrations = createV3ApiIntegrations(db, { fileStore });
  const principal = { role: 'admin', userId: adminId, permissionCodes: ['maintenance.manage'] };
  const artifact = await integrations.exportMaintenanceReport(principal, reportId, 'pdf');
  assert.equal(artifact.reportKind, 'pdf');
  assert.equal(artifact.version, 2);
  assert.equal(artifact.bytes.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.equal(readCount, 1);

  imageLinkActive = false;
  await assert.rejects(() => integrations.exportMaintenanceReport(principal, reportId, 'pdf'), (error) => error?.code === 'REPORT_PHOTO_NOT_READY');
  assert.equal(readCount, 1);
  imageLinkActive = true;
  storedImageBytes = Buffer.from('tampered');
  await assert.rejects(() => integrations.exportMaintenanceReport(principal, reportId, 'pdf'), (error) => error?.code === 'REPORT_PHOTO_INTEGRITY_FAILED');
  assert.equal(readCount, 2);
  await assert.rejects(() => integrations.exportMaintenanceReport({ ...principal, permissionCodes: [] }, reportId, 'pdf'), (error) => error?.code === 'REPORT_FORBIDDEN');
});
