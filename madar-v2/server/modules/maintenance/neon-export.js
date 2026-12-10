import { downloadFromGDrive, isGDriveConfigured } from '../gdrive-storage.js';
import { pgExecutor } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { HttpError, positiveId, requireObject, requireText } from '../http.js';
import { archiveMonth } from '../archive-period.js';
import {
  buildMaintenanceArchivePrintData,
  buildMaintenanceDocx,
  buildMaintenancePptx,
  buildMaintenancePptxExport,
  downloadReport,
  extendPptxExportSocketTimeout,
  normalizeArchiveMonthSelection,
} from './export.js';
import { getMaintenanceOrderNeon } from './neon-maintenance.js';

const MAX_PPTX_EXPORT_ORDERS = 20;
const EXPORT_TTL_MINUTES = 10;
const exportJobTablePromises = new WeakMap();

function jsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function photoUrl(orderId, cardId, phase, storedPath) {
  return `/api/maintenance/orders/${orderId}/cards/${cardId}/photos/${phase}/${encodeURIComponent(String(storedPath).split('/').at(-1))}`;
}

async function mapLimit(items, limit, callback) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await callback(items[index], index);
    }
  }));
  return results;
}

async function enrichMaintenanceOrder(order, executor) {
  const cardIds = order.cards.map((card) => Number(card.id));
  const [lines, details, rotations, reasons, unmatchedRows] = await Promise.all([
    cardIds.length ? executor.query(`SELECT * FROM maintenance_card_lines WHERE card_id = ANY($1::bigint[]) ORDER BY card_id,id`, [cardIds]) : [],
    cardIds.length ? executor.query(`SELECT detail.*,COALESCE(detail.action_snapshot,action.name,'غير مسجّل') AS action_label
      FROM maintenance_card_inspection_details detail
      LEFT JOIN maintenance_action_types action ON action.id=detail.action_type_id
      WHERE detail.card_id=ANY($1::bigint[]) ORDER BY detail.card_id,detail.id`, [cardIds]) : [],
    cardIds.length ? executor.query(`SELECT card_id,phase,filename,angle FROM maintenance_card_photo_rotations
      WHERE card_id=ANY($1::bigint[])`, [cardIds]) : [],
    executor.query('SELECT id,name FROM maintenance_reasons'),
    executor.query(`SELECT id,folder_name,source_name,before_photos_json,after_photos_json,is_duplicate,
        duplicate_of_folder,duplicate_machine_id,created_at
      FROM maintenance_unmatched_folders WHERE order_id=$1 AND status='pending' ORDER BY id`, [order.id]),
  ]);
  const reasonMap = new Map(reasons.map((reason) => [Number(reason.id), reason.name]));
  const linesByCard = new Map();
  for (const line of lines) {
    const cardId = Number(line.card_id);
    const rows = linesByCard.get(cardId) ?? [];
    rows.push({
      id: Number(line.id), reasonId: Number(line.reason_id), label: line.reason_label_snapshot,
      category: line.category_snapshot, actionMeaning: line.action_meaning_snapshot,
      quantity: Number(line.quantity), unit: line.unit_snapshot, quantityProvenance: line.quantity_provenance,
    });
    linesByCard.set(cardId, rows);
  }
  const detailsByCardReason = new Map(details.map((detail) => [`${Number(detail.card_id)}:${Number(detail.reason_id)}`, {
    inspectionDetailId: Number(detail.id),
    actionTypeId: detail.action_type_id === null ? null : Number(detail.action_type_id),
    action: detail.action_label, part: detail.part_snapshot ?? '', note: detail.note ?? '',
    reasonLabel: detail.reason_label_snapshot, category: detail.category_snapshot,
    categoryGroupId: detail.category_group_id === null ? null : Number(detail.category_group_id),
  }]));
  const rotationsByCard = new Map();
  for (const rotation of rotations) {
    const map = rotationsByCard.get(Number(rotation.card_id)) ?? new Map();
    map.set(`${rotation.phase}\0${rotation.filename}`, Number(rotation.angle));
    rotationsByCard.set(Number(rotation.card_id), map);
  }
  const cards = order.cards.map((card) => {
    const id = Number(card.id);
    const before = jsonArray(card.before_photos ?? card.before_photos_json);
    const after = jsonArray(card.after_photos ?? card.after_photos_json);
    const rotationMap = rotationsByCard.get(id) ?? new Map();
    const reasonIds = (card.reason_ids?.length ? card.reason_ids : (card.reason_id ? [card.reason_id] : [])).map(Number);
    const cardLines = linesByCard.get(id) ?? [];
    const maintenanceLines = cardLines.map((line) => ({ ...line, ...(detailsByCardReason.get(`${id}:${line.reasonId}`) ?? {}) }));
    for (const detail of details.filter((row) => Number(row.card_id) === id
      && !cardLines.some((line) => Number(line.reasonId) === Number(row.reason_id)))) {
      maintenanceLines.push({
        id: null, reasonId: Number(detail.reason_id), label: detail.reason_label_snapshot,
        category: detail.category_snapshot, actionMeaning: 'observation', quantity: null, unit: null,
        quantityProvenance: null, ...(detailsByCardReason.get(`${id}:${Number(detail.reason_id)}`) ?? {}),
      });
    }
    const reasonNames = reasonIds.map((reasonId) => maintenanceLines.find((line) => line.reasonId === reasonId)?.reasonLabel
      ?? reasonMap.get(reasonId)).filter(Boolean);
    return {
      ...card,
      id,
      reason_id: card.reason_id === null ? (reasonIds[0] ?? null) : Number(card.reason_id),
      reason_ids: reasonIds,
      reason_names: reasonNames,
      reason_name: reasonNames.join('، ') || card.single_reason_name || null,
      before_photos: before,
      after_photos: after,
      before_photo_rotations: before.map((path) => rotationMap.get(`before\0${String(path).split('/').at(-1)}`) ?? 0),
      after_photo_rotations: after.map((path) => rotationMap.get(`after\0${String(path).split('/').at(-1)}`) ?? 0),
      before_photo_urls: before.map((path) => photoUrl(order.id, id, 'before', path)),
      after_photo_urls: after.map((path) => photoUrl(order.id, id, 'after', path)),
      maintenance_lines: maintenanceLines,
    };
  });
  const unmatchedFolders = unmatchedRows.map((folder) => {
    const before = jsonArray(folder.before_photos_json);
    const after = jsonArray(folder.after_photos_json);
    return {
      id: Number(folder.id), folder_name: folder.folder_name, source_name: folder.source_name,
      is_duplicate: Boolean(folder.is_duplicate), duplicate_of_folder: folder.duplicate_of_folder,
      duplicate_machine_id: folder.duplicate_machine_id === null ? null : Number(folder.duplicate_machine_id),
      created_at: folder.created_at, before_photos: before, after_photos: after,
      photo_count: before.length + after.length,
    };
  });
  return {
    ...order,
    client: {
      id: Number(order.client_id), code: order.client_code, name: order.client_name,
      primary_color: order.client_primary_color, secondary_color: order.client_secondary_color,
      logo_path: order.client_logo_path,
    },
    cards,
    unmatched_folders: unmatchedFolders,
  };
}

async function selectOrderIds(input, executor) {
  const body = requireObject(input);
  const scope = body.scope ?? 'orders';
  if (!['orders', 'archive'].includes(scope)) throw new HttpError(400, 'scope must be orders or archive.');
  const selectedMonth = archiveMonth(body.archiveMonth, { filter: true });
  if (scope === 'archive') {
    if (body.orderIds !== undefined && (!Array.isArray(body.orderIds) || body.orderIds.length)) {
      throw new HttpError(400, 'Archive exports select orders by archive month, not by explicit orderIds.');
    }
    if (body.archiveMonths !== undefined && selectedMonth) throw new HttpError(400, 'Use either archiveMonths or archiveMonth, not both.');
    const conditions = ["status='archived'", 'deleted_at IS NULL'];
    const params = [];
    if (body.archiveMonths !== undefined) {
      const months = normalizeArchiveMonthSelection(body.archiveMonths);
      const assigned = months.filter((month) => month !== 'unassigned');
      const clauses = [];
      if (assigned.length) {
        params.push(assigned);
        clauses.push(`archive_month=ANY($${params.length}::text[])`);
      }
      if (months.includes('unassigned')) clauses.push('archive_month IS NULL');
      conditions.push(`(${clauses.join(' OR ')})`);
    } else if (selectedMonth === 'unassigned') conditions.push('archive_month IS NULL');
    else if (selectedMonth) {
      params.push(selectedMonth);
      conditions.push(`archive_month=$${params.length}`);
    }
    const rows = await executor.query(`SELECT id FROM maintenance_orders WHERE ${conditions.join(' AND ')}
      ORDER BY archive_month,created_at,id`, params);
    if (!rows.length) throw new HttpError(404, 'لا توجد أوامر مؤرشفة في الشهر المحدد.');
    return rows.map((row) => Number(row.id));
  }
  if (body.archiveMonths !== undefined) throw new HttpError(400, 'archiveMonths is only valid for archive scope.');
  if (!Array.isArray(body.orderIds)) throw new HttpError(400, 'orderIds must be an array of maintenance order IDs.');
  if (body.orderIds.length > MAX_PPTX_EXPORT_ORDERS) throw new HttpError(400, 'يرجى تحديد 20 أمر صيانة كحد أقصى للتصدير الواحد');
  const ids = [...new Set(body.orderIds.map((value, index) => positiveId(value, `orderIds[${index}]`)))];
  if (!ids.length) throw new HttpError(400, 'يرجى تحديد أمر صيانة واحد على الأقل للتصدير.');
  if (!selectedMonth) return ids;
  const monthCondition = selectedMonth === 'unassigned' ? 'archive_month IS NULL' : 'archive_month=$2';
  const params = selectedMonth === 'unassigned' ? [ids] : [ids, selectedMonth];
  const rows = await executor.query(`SELECT id FROM maintenance_orders
    WHERE id=ANY($1::bigint[]) AND status='archived' AND deleted_at IS NULL AND ${monthCondition}
    ORDER BY archive_month,created_at,id`, params);
  if (!rows.length) throw new HttpError(404, 'لا توجد أوامر مؤرشفة في الشهر المحدد.');
  return rows.map((row) => Number(row.id));
}

export async function getMaintenanceExportContextNeon(input, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const selectedOrderIds = await selectOrderIds(input, executor);
  const orders = await mapLimit(selectedOrderIds, 5, async (id) => enrichMaintenanceOrder(await getMaintenanceOrderNeon(id, executor), executor));
  const reasonValue = input?.reasonId;
  const reasonId = reasonValue === undefined || reasonValue === null || reasonValue === '' ? null : positiveId(reasonValue, 'reasonId');
  let activeReasonName = null;
  if (reasonId !== null) {
    activeReasonName = (await executor.queryOne('SELECT name FROM maintenance_reasons WHERE id=$1 AND active=1', [reasonId]))?.name;
    if (!activeReasonName) throw new HttpError(404, 'Active maintenance reason was not found.');
  }
  return {
    selectedOrderIds,
    orders,
    activeReasonName,
    loadStoredFile: async (storagePath) => {
      if (!isGDriveConfigured()) throw new HttpError(503, 'Google Drive storage is not configured for maintenance reports.');
      return (await downloadFromGDrive(storagePath)).buffer;
    },
  };
}

function inputFromRequest(req) {
  const input = { ...(req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {}) };
  const query = req.query ?? {};
  if (query.orderIds !== undefined) {
    const values = Array.isArray(query.orderIds) ? query.orderIds : [query.orderIds];
    input.orderIds = values.flatMap((value) => {
      if (typeof value !== 'string') throw new HttpError(400, 'orderIds query parameters must be text.');
      const clean = value.trim();
      return clean ? clean.split(',').map((id) => id.trim()) : [];
    });
  }
  for (const key of ['scope','reasonId','area','groupBy','showReasonFooter','exportId','useFixedLogoOnCover','mode','archiveMonth','archiveMonths','includeTechnicalNotes']) {
    if (query[key] !== undefined) input[key] = query[key];
  }
  if (typeof input.archiveMonths === 'string') input.archiveMonths = [input.archiveMonths];
  return input;
}

function parseProgress(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value ?? '{}'); } catch { return {}; }
}

async function ensureExportJobTable(executor) {
  let promise = exportJobTablePromises.get(executor);
  if (!promise) {
    promise = executor.execute(`CREATE TABLE IF NOT EXISTS maintenance_report_exports (
    export_id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK(status IN ('processing','ready','error')),
    progress_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    report_data BYTEA,
    filename TEXT,
    content_type TEXT,
    error_message TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
    )`);
    exportJobTablePromises.set(executor, promise);
    promise.catch(() => exportJobTablePromises.delete(executor));
  }
  await promise;
}

export async function getMaintenanceExportProgressNeon(exportId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  await ensureExportJobTable(executor);
  const row = await executor.queryOne(`SELECT status,progress_json,error_message,expires_at
    FROM maintenance_report_exports WHERE export_id=$1 AND expires_at>NOW()`, [exportId]);
  if (!row) return null;
  if (row.status === 'error') return { ...parseProgress(row.progress_json), active: false, error: row.error_message };
  if (row.status === 'ready') return {
    ...parseProgress(row.progress_json), active: false, ready: true,
    downloadUrl: `/api/maintenance/export/pptx/download/${encodeURIComponent(exportId)}`,
  };
  return { ...parseProgress(row.progress_json), active: true };
}

export async function downloadMaintenanceExportNeon(exportId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  await ensureExportJobTable(executor);
  const row = await executor.queryOne(`SELECT status,report_data,filename,content_type FROM maintenance_report_exports
    WHERE export_id=$1 AND status='ready' AND expires_at>NOW()`, [exportId]);
  if (!row?.report_data) throw new HttpError(404, 'انتهت صلاحية الملف أو لم يتم العثور عليه. يرجى إعادة محاولة التصدير.');
  return { buffer: Buffer.from(row.report_data), filename: row.filename, contentType: row.content_type };
}

export async function exportMaintenancePptxNeon(req, res, executor = pgExecutor, { loadStoredFile } = {}) {
  extendPptxExportSocketTimeout(req, res);
  if (executor === pgExecutor) await ensureNeonSchema();
  await ensureExportJobTable(executor);
  const input = inputFromRequest(req);
  const mode = String(input.mode ?? 'sync').trim();
  delete input.mode;
  if (!['sync','async'].includes(mode)) throw new HttpError(400, 'mode must be sync or async.');
  const context = await getMaintenanceExportContextNeon(input, executor);
  if (loadStoredFile) context.loadStoredFile = loadStoredFile;
  if (mode === 'sync') {
    const report = await buildMaintenancePptxExport(input, executor, context);
    if (!res.destroyed && !res.writableEnded) downloadReport(res, report);
    return;
  }
  const exportId = requireText(input.exportId, 'exportId', { maxLength: 128 });
  await executor.execute('DELETE FROM maintenance_report_exports WHERE expires_at<=NOW()');
  const existing = await executor.queryOne('SELECT status FROM maintenance_report_exports WHERE export_id=$1 AND expires_at>NOW()', [exportId]);
  if (existing) throw new HttpError(409, 'This exportId is already being used; create a new export request.');
  const initialProgress = {
    active: true, total: 0, current: 0, percent: 0,
    stage: 'جارٍ بدء تجهيز التقرير في الخلفية...', machineName: null, machineCode: null, area: null,
  };
  await executor.execute(`INSERT INTO maintenance_report_exports(export_id,status,progress_json,expires_at)
    VALUES($1,'processing',$2::jsonb,NOW()+INTERVAL '${EXPORT_TTL_MINUTES} minutes')`, [exportId, JSON.stringify(initialProgress)]);
  const buildTask = (async () => {
    try {
      const report = await buildMaintenancePptxExport(input, executor, {
        ...context,
        onProgress: async (progress) => executor.execute(`UPDATE maintenance_report_exports
          SET progress_json=$2::jsonb,updated_at=NOW() WHERE export_id=$1`, [exportId, JSON.stringify(progress)]),
      });
      await executor.execute(`UPDATE maintenance_report_exports SET status='ready',progress_json=$2::jsonb,
        report_data=$3,filename=$4,content_type=$5,updated_at=NOW(),expires_at=NOW()+INTERVAL '${EXPORT_TTL_MINUTES} minutes'
        WHERE export_id=$1`, [exportId, JSON.stringify({ active: false, total: 100, current: 100, percent: 100, stage: 'اكتمل إنشاء ملف PowerPoint.' }), report.buffer, report.filename, report.contentType]);
    } catch (error) {
      const message = error instanceof HttpError && error.status < 500 ? error.message : 'تعذر إنشاء ملف PowerPoint.';
      await executor.execute(`UPDATE maintenance_report_exports SET status='error',error_message=$2,
        progress_json=$3::jsonb,updated_at=NOW() WHERE export_id=$1`, [exportId, message, JSON.stringify({ active: false, stage: 'تعذر إنشاء ملف PowerPoint.' })]);
    }
  })();
  if (process.env.VERCEL) {
    try {
      const { waitUntil } = await import('@vercel/functions');
      waitUntil(buildTask);
    } catch {
      await buildTask;
    }
  } else {
    await buildTask;
  }
  res.set('Cache-Control', 'private, no-store').status(202).json({ ok: true, status: 'processing', exportId });
}

export async function buildMaintenanceArchivePrintDataNeon(input, executor = pgExecutor) {
  const context = await getMaintenanceExportContextNeon(input, executor);
  return buildMaintenanceArchivePrintData(input, executor, context);
}

export async function exportMaintenanceReportNeon(req, res, format, executor = pgExecutor) {
  if (!['pptx','docx'].includes(format)) throw new HttpError(400, 'Unsupported maintenance report format.');
  if (format === 'pptx') extendPptxExportSocketTimeout(req, res);
  const orderId = positiveId(req.params.id, 'orderId');
  const context = await getMaintenanceExportContextNeon({ orderIds: [orderId] }, executor);
  const order = context.orders[0];
  const report = format === 'pptx'
    ? await buildMaintenancePptx(orderId, executor, { ...context, order })
    : await buildMaintenanceDocx(orderId, executor, { order, loadStoredFile: context.loadStoredFile });
  if (!res.destroyed && !res.writableEnded) downloadReport(res, report);
}

