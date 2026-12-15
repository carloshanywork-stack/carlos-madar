import { createHash, randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_SELECTIONS = 250;

function requireAdmin(principal) {
  if (!principal || principal.role !== 'admin' || !UUID_RE.test(principal.userId ?? '')
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes('maintenance.manage')) {
    throw new DomainError('REPORT_FORBIDDEN', 403, 'تقارير الصيانة متاحة لأدمن الصيانة فقط.');
  }
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']';
  return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}';
}

function fingerprint(value) {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

function validateSelections(values, kind) {
  if (values === undefined) return [];
  if (!Array.isArray(values) || values.length > MAX_SELECTIONS) {
    throw new DomainError('REPORT_SELECTION_INVALID', 400, 'قائمة اختيارات التقرير غير صالحة أو أكبر من الحد المسموح.');
  }
  const ids = new Set();
  const positions = new Set();
  return values.map((item) => {
    const allowed = kind === 'photo'
      ? ['fileId', 'sourceType', 'sourceId', 'displayPosition']
      : kind === 'internal_note'
        ? ['sourceVisitId', 'displayPosition']
      : kind === 'reason'
        ? ['reasonVersionId', 'cardId', 'sourceVisitId', 'displayPosition']
        : ['actionTypeId', 'cardId', 'sourceVisitId', 'displayPosition'];
    if (!item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).some((key) => !allowed.includes(key))) {
      throw new DomainError('REPORT_SELECTION_INVALID', 400, 'اختيار في التقرير يحتوي على حقول غير مدعومة.');
    }
    const id = kind === 'photo' ? item.fileId : kind === 'reason' ? item.reasonVersionId : kind === 'action' ? item.actionTypeId : item.sourceVisitId;
    const scope = kind === 'photo' ? `${item.sourceType}:${item.sourceId}` : kind === 'internal_note' ? 'internal_note' : `${item.sourceVisitId ?? item.cardId ?? ''}`;
    const uniqueId = `${scope}:${id}`;
    const uniquePosition = kind === 'internal_note'
      ? `${item.sourceVisitId}:${item.displayPosition}`
      : `${scope}:${item.displayPosition}`;
    if (!UUID_RE.test(id ?? '') || !Number.isSafeInteger(item.displayPosition) || item.displayPosition < 0 || item.displayPosition > MAX_SELECTIONS * 4
        || ids.has(uniqueId) || positions.has(uniquePosition)) {
      throw new DomainError('REPORT_SELECTION_INVALID', 400, 'معرّف أو ترتيب اختيار التقرير غير صالح أو مكرر.');
    }
    if (kind === 'photo' && (!['visit', 'maintenance_card'].includes(item.sourceType) || !UUID_RE.test(item.sourceId ?? ''))) {
      throw new DomainError('REPORT_SELECTION_INVALID', 400, 'مصدر الصورة لازم يكون زيارة أو كارت صيانة صالح.');
    }
    if (kind !== 'photo' && kind !== 'internal_note' && ((item.sourceVisitId === undefined && !UUID_RE.test(item.cardId ?? ''))
      || (item.sourceVisitId !== undefined && !UUID_RE.test(item.sourceVisitId ?? ''))
      || (item.cardId !== undefined && !UUID_RE.test(item.cardId ?? '')))) {
      throw new DomainError('REPORT_SELECTION_INVALID', 400, 'اختيار السبب أو الإجراء لازم يرتبط بكارت أو زيارة صالحة.');
    }
    if (kind === 'internal_note' && !UUID_RE.test(item.sourceVisitId ?? '')) {
      throw new DomainError('REPORT_SELECTION_INVALID', 400, 'اختيار الملاحظة الداخلية لازم يرتبط بزيارة صالحة.');
    }
    ids.add(uniqueId);
    positions.add(uniquePosition);
    return Object.freeze({ ...item });
  });
}

function validateInput(input) {
  const keys = ['operationId', 'clientId', 'month', 'reportKind', 'selectedPhotos', 'selectedReasons', 'selectedActions', 'selectedInternalNotes'];
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !keys.includes(key))) {
    throw new DomainError('REPORT_INPUT_INVALID', 400, 'بيانات التقرير تحتوي على حقول غير مدعومة.');
  }
  if (!UUID_RE.test(input.operationId ?? '') || !UUID_RE.test(input.clientId ?? '')
      || typeof input.month !== 'string' || !MONTH_RE.test(input.month)
      || !['pdf', 'powerpoint'].includes(input.reportKind)) {
    throw new DomainError('REPORT_INPUT_INVALID', 400, 'نوع التقرير أو العميل أو الشهر غير صالح.');
  }
  const selectedInternalNotes = validateSelections(input.selectedInternalNotes, 'internal_note');
  if (input.reportKind === 'powerpoint' && selectedInternalNotes.length) {
    throw new DomainError('REPORT_INTERNAL_NOTE_FORBIDDEN', 400, 'الملاحظات الداخلية لا تدخل نسخة PowerPoint.');
  }
  return Object.freeze({
    operationId: input.operationId,
    clientId: input.clientId,
    month: input.month,
    reportKind: input.reportKind,
    selectedPhotos: validateSelections(input.selectedPhotos, 'photo'),
    selectedReasons: validateSelections(input.selectedReasons, 'reason'),
    selectedActions: validateSelections(input.selectedActions, 'action'),
    selectedInternalNotes
  });
}

function assertAdapter(db) {
  if (!db || typeof db.transaction !== 'function') throw new TypeError('report database adapter requires transaction(callback)');
}

function reportProjection(row, duplicate = false) {
  return Object.freeze({
    reportVersionId: row.id,
    clientId: row.client_id,
    month: row.month,
    reportKind: row.report_kind,
    version: Number(row.version),
    status: row.status,
    artifactState: row.status === 'generated' ? 'generated' : 'snapshot_only',
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    snapshot: row.snapshot_json,
    ...(duplicate ? { duplicate: true } : {})
  });
}

async function getMonthRows(tx, clientId, month) {
  const result = await tx.query(`
    SELECT cyc.month, c.id AS client_id, c.client_code, c.name AS client_name,
           a.id AS area_id, a.name AS area_name, s.id AS site_id, s.name AS site_name,
           mc.id AS card_id, mc.status AS card_status, mc.permit_required,
           m.id AS machine_id, m.code AS machine_code, m.name_ar AS machine_name,
           v.id AS visit_id, v.rep_employee_id, v.started_at, v.ended_at, v.outcome,
           v.public_reason, v.private_note
    FROM maintenance_cycles cyc
    JOIN clients c ON c.id=cyc.client_id
    JOIN maintenance_orders mo ON mo.cycle_id=cyc.id AND mo.deleted_at IS NULL
    JOIN order_areas oa ON oa.order_id=mo.id
    JOIN areas a ON a.id=oa.area_id
    JOIN maintenance_cards mc ON mc.order_id=mo.id AND mc.deleted_at IS NULL
    JOIN machines m ON m.id=mc.machine_id
    LEFT JOIN sites s ON s.id=m.site_id
    LEFT JOIN visits v ON v.card_id=mc.id
    WHERE c.id=$1 AND c.client_code='CIB' AND c.status='active' AND cyc.month=$2
    ORDER BY a.normalized_name, a.id, s.name, s.id, m.code, mc.id, v.started_at, v.id
  `, [clientId, month]);
  if (result.rows.length === 0) throw new DomainError('REPORT_MONTH_EMPTY', 404, 'مفيش كروت صيانة للشهر والعميل المختارين.');
  if (result.rows.length > 6000) throw new DomainError('REPORT_MONTH_TOO_LARGE', 413, 'تقرير الشهر أكبر من الحد الآمن للمراجعة.');
  return result.rows;
}

function buildBaseSnapshot(rows, reportKind) {
  const first = rows[0];
  const cards = new Map();
  for (const row of rows) {
    let card = cards.get(row.card_id);
    if (!card) {
      card = {
        cardId: row.card_id,
        areaId: row.area_id,
        areaName: row.area_name,
        siteId: row.site_id,
        siteName: row.site_name,
        machineId: row.machine_id,
        machineCode: row.machine_code,
        machineName: row.machine_name,
        status: row.card_status,
        permitRequired: row.permit_required,
        visits: []
      };
      cards.set(row.card_id, card);
    }
    if (row.visit_id) {
      card.visits.push({
        visitId: row.visit_id,
        startedAt: row.started_at,
        endedAt: row.ended_at,
        outcome: row.outcome,
        publicReason: row.public_reason
      });
    }
  }
  const values = [...cards.values()];
  const areas = new Map();
  for (const card of values) {
    const key = card.areaId;
    if (!areas.has(key)) areas.set(key, { areaId: key, areaName: card.areaName, cards: [] });
    areas.get(key).cards.push(card);
  }
  return {
    client: { id: first.client_id, code: first.client_code, name: first.client_name },
    month: first.month,
    reportKind,
    areaCount: areas.size,
    cardCount: values.length,
    visitCount: values.reduce((count, card) => count + card.visits.length, 0),
    areas: [...areas.values()]
  };
}

async function resolveFollowUps(tx, rows) {
  const visitIds = [...new Set(rows.map((row) => row.visit_id).filter(Boolean))];
  if (!visitIds.length) return [];
  const result = await tx.query(`
    SELECT f.id, f.source_visit_id, f.source_month, f.due_month, f.follow_up_text, f.status,
           completed.occurred_at AS completed_at
    FROM follow_ups f
    LEFT JOIN LATERAL (
      SELECT occurred_at FROM follow_up_events e
      WHERE e.follow_up_id=f.id AND e.to_status='completed'
      ORDER BY occurred_at DESC, id DESC LIMIT 1
    ) completed ON TRUE
    WHERE f.source_visit_id=ANY($1::uuid[])
    ORDER BY f.due_month, f.created_at, f.id
  `, [visitIds]);
  return result.rows.map((row) => ({
    followUpId: row.id,
    sourceVisitId: row.source_visit_id,
    sourceMonth: row.source_month,
    dueMonth: row.due_month,
    text: row.follow_up_text,
    status: row.status,
    completedAt: row.completed_at ?? null
  }));
}

async function resolvePhoto(tx, selection, cardIds, visitIds) {
  const sourceSet = selection.sourceType === 'visit' ? visitIds : cardIds;
  if (!sourceSet.has(selection.sourceId)) throw new DomainError('REPORT_PHOTO_OUT_OF_SCOPE', 409, 'الصورة مش تابعة لشهر التقرير المختار.');
  const file = await tx.query(`
    SELECT f.id, f.sha256, f.byte_size, f.mime_type, f.display_name,
           l.role, l.entity_type, l.entity_id
    FROM file_links l
    JOIN files f ON f.id=l.file_id
    JOIN file_locations fl ON fl.file_id=f.id AND fl.status='verified' AND fl.verified_sha256=f.sha256
    WHERE l.file_id=$1 AND l.entity_type=$2 AND l.entity_id=$3 AND l.deleted_at IS NULL
      AND l.role IN ('before','after') AND f.scan_state='accepted'
    ORDER BY l.created_at, l.id LIMIT 1
  `, [selection.fileId, selection.sourceType, selection.sourceId]);
  const row = file.rows[0];
  if (!row || !/^image\/(jpeg|png|webp)$/i.test(row.mime_type)) {
    throw new DomainError('REPORT_PHOTO_NOT_READY', 409, 'الصورة لازم تكون مرتبطة بالكارت أو الزيارة ومقبولة ومتحققًا من تخزينها.');
  }
  const cardIdResult = row.entity_type === 'visit'
    ? await tx.query('SELECT card_id FROM visits WHERE id=$1', [row.entity_id])
    : { rows: [{ id: row.entity_id }] };
  const cardId = row.entity_type === 'visit' ? cardIdResult.rows[0]?.card_id : cardIdResult.rows[0]?.id;
  if (!cardIds.has(cardId)) throw new DomainError('REPORT_PHOTO_OUT_OF_SCOPE', 409, 'الصورة مش تابعة لكارت ضمن التقرير.');
  return {
    cardId,
    fileId: row.id,
    sourceType: row.entity_type,
    sourceId: row.entity_id,
    role: row.role,
    displayPosition: selection.displayPosition,
    mimeType: row.mime_type,
    displayName: row.display_name,
    sha256: row.sha256,
    byteSize: Number(row.byte_size)
  };
}

async function resolveReason(tx, selection, visitCardIds, cardIds) {
  let cardId = selection.cardId;
  if (selection.sourceVisitId !== undefined && !visitCardIds.has(selection.sourceVisitId)) {
    throw new DomainError('REPORT_REASON_OUT_OF_SCOPE', 409, 'مصدر السبب مش تابع لشهر التقرير المختار.');
  }
  if (selection.sourceVisitId !== undefined) {
    const source = await tx.query('SELECT card_id FROM visits WHERE id=$1', [selection.sourceVisitId]);
    if (selection.cardId !== undefined && selection.cardId !== source.rows[0]?.card_id) throw new DomainError('REPORT_REASON_OUT_OF_SCOPE', 409, 'الزيارة والماكينة المختارتان غير متطابقتين.');
    cardId = source.rows[0]?.card_id;
  }
  if (!cardIds.has(cardId)) throw new DomainError('REPORT_REASON_OUT_OF_SCOPE', 409, 'السبب مش تابع لكارت ضمن التقرير.');
  const result = await tx.query(`
    SELECT rv.id, r.code AS reason_code, rv.label
    FROM reason_versions rv JOIN reasons r ON r.id=rv.reason_id
    WHERE rv.id=$1 AND r.status='active' AND rv.effective_at<=NOW()
  `, [selection.reasonVersionId]);
  if (!result.rows[0]) throw new DomainError('REPORT_REASON_INVALID', 409, 'السبب المختار غير نشط أو غير ساري.');
  if (selection.sourceVisitId !== undefined) {
    const selected = await tx.query('SELECT 1 FROM visit_reasons WHERE visit_id=$1 AND reason_version_id=$2', [selection.sourceVisitId, selection.reasonVersionId]);
    if (!selected.rows[0]) throw new DomainError('REPORT_REASON_NOT_SELECTED', 409, 'السبب مش مسجل في الزيارة المحددة.');
  }
  return { cardId, reasonVersionId: result.rows[0].id, code: result.rows[0].reason_code, label: result.rows[0].label,
    sourceVisitId: selection.sourceVisitId ?? null, displayPosition: selection.displayPosition };
}

async function resolveAction(tx, selection, visitCardIds, cardIds) {
  let cardId = selection.cardId;
  if (selection.sourceVisitId !== undefined && !visitCardIds.has(selection.sourceVisitId)) {
    throw new DomainError('REPORT_ACTION_OUT_OF_SCOPE', 409, 'مصدر الإجراء مش تابع لشهر التقرير المختار.');
  }
  if (selection.sourceVisitId !== undefined) {
    const source = await tx.query('SELECT card_id FROM visits WHERE id=$1', [selection.sourceVisitId]);
    if (selection.cardId !== undefined && selection.cardId !== source.rows[0]?.card_id) throw new DomainError('REPORT_ACTION_OUT_OF_SCOPE', 409, 'الزيارة والماكينة المختارتان غير متطابقتين.');
    cardId = source.rows[0]?.card_id;
  }
  if (!cardIds.has(cardId)) throw new DomainError('REPORT_ACTION_OUT_OF_SCOPE', 409, 'الإجراء مش تابع لكارت ضمن التقرير.');
  const result = await tx.query('SELECT id, code, label FROM action_types WHERE id=$1 AND status=\'active\'', [selection.actionTypeId]);
  if (!result.rows[0]) throw new DomainError('REPORT_ACTION_INVALID', 409, 'الإجراء المختار غير نشط.');
  if (selection.sourceVisitId !== undefined) {
    const selected = await tx.query('SELECT 1 FROM visit_reasons WHERE visit_id=$1 AND action_type_id=$2', [selection.sourceVisitId, selection.actionTypeId]);
    if (!selected.rows[0]) throw new DomainError('REPORT_ACTION_NOT_SELECTED', 409, 'الإجراء مش مسجل في الزيارة المحددة.');
  }
  return { cardId, actionTypeId: result.rows[0].id, code: result.rows[0].code, label: result.rows[0].label,
    sourceVisitId: selection.sourceVisitId ?? null, displayPosition: selection.displayPosition };
}

async function resolveInternalNote(tx, selection, visitCardIds) {
  const cardId = visitCardIds.get(selection.sourceVisitId);
  if (!cardId) throw new DomainError('REPORT_NOTE_OUT_OF_SCOPE', 409, 'الملاحظة مش مرتبطة بزيارة داخل شهر التقرير.');
  const result = await tx.query(`
    SELECT (NULLIF(BTRIM(v.private_note), '') IS NOT NULL
      OR EXISTS (SELECT 1 FROM follow_ups f WHERE f.source_visit_id=v.id)) AS has_internal_content
    FROM visits v WHERE v.id=$1
  `, [selection.sourceVisitId]);
  if (result.rows[0]?.has_internal_content !== true) {
    throw new DomainError('REPORT_NOTE_INVALID', 409, 'الزيارة المختارة ليس لها ملاحظة داخلية أو متابعة محفوظة.');
  }
  return { cardId, sourceVisitId: selection.sourceVisitId, displayPosition: selection.displayPosition };
}

function buildSnapshot(base, photos, reasons, actions, followUps, selectedInternalNotes, rawRows) {
  const selectedVisitIds = new Set(selectedInternalNotes.map((item) => item.sourceVisitId));
  const visitCards = new Map();
  for (const row of rawRows) if (row.visit_id) visitCards.set(row.visit_id, row.card_id);
  const photosByCard = new Map();
  for (const photo of photos) {
    const cardId = photo.sourceType === 'visit' ? visitCards.get(photo.sourceId) : photo.sourceId;
    const list = photosByCard.get(cardId) ?? [];
    list.push(photo);
    photosByCard.set(cardId, list);
  }
  const reasonsByCard = new Map();
  for (const reason of reasons) {
    const list = reasonsByCard.get(reason.cardId) ?? [];
    list.push(reason);
    reasonsByCard.set(reason.cardId, list);
  }
  const actionsByCard = new Map();
  for (const action of actions) {
    const list = actionsByCard.get(action.cardId) ?? [];
    list.push(action);
    actionsByCard.set(action.cardId, list);
  }
  const publicAreas = base.areas.map((area) => ({
    ...area,
    cards: area.cards.map((card) => ({
      ...card,
      photos: (photosByCard.get(card.cardId) ?? []).toSorted((a, b) => a.displayPosition - b.displayPosition),
      publicReasons: (reasonsByCard.get(card.cardId) ?? []).toSorted((a, b) => a.displayPosition - b.displayPosition || (a.sourceVisitId ?? '').localeCompare(b.sourceVisitId ?? '')),
      publicActions: (actionsByCard.get(card.cardId) ?? []).toSorted((a, b) => a.displayPosition - b.displayPosition || (a.sourceVisitId ?? '').localeCompare(b.sourceVisitId ?? ''))
    }))
  }));
  const internalNotes = rawRows.filter((row) => row.visit_id && row.private_note && selectedVisitIds.has(row.visit_id)).map((row) => ({
    visitId: row.visit_id,
    areaName: row.area_name,
    siteName: row.site_name,
    machineCode: row.machine_code,
    text: row.private_note
  }));
  for (const followUp of followUps) {
    const sourceRow = rawRows.find((row) => row.visit_id === followUp.sourceVisitId);
    if (sourceRow && selectedVisitIds.has(followUp.sourceVisitId)) {
      internalNotes.push({ visitId: followUp.sourceVisitId, areaName: sourceRow.area_name, siteName: sourceRow.site_name, machineCode: sourceRow.machine_code, ...followUp });
    }
  }
  return {
    schemaVersion: 1,
    client: base.client,
    month: base.month,
    reportKind: base.reportKind,
    counts: { areas: base.areaCount, cards: base.cardCount, visits: base.visitCount, photos: photos.length, reasons: reasons.length, actions: actions.length },
    pdfSnapshot: { ...base, areas: publicAreas, internalNotes },
    powerpointSnapshot: { ...base, areas: publicAreas }
  };
}

function assertCardPositions(items, selectionKind) {
  const positions = new Set();
  for (const item of items) {
    const key = `${item.cardId}:${item.displayPosition}`;
    if (positions.has(key)) throw new DomainError('REPORT_SELECTION_POSITION_DUPLICATE', 409, `ترتيب اختيار ${selectionKind} مكرر على نفس كارت الصيانة.`);
    positions.add(key);
  }
}

export async function createMaintenanceReportVersion(db, principal, input) {
  requireAdmin(principal);
  assertAdapter(db);
  const request = validateInput(input);
  const fingerprintInput = {
    clientId: request.clientId, month: request.month, reportKind: request.reportKind,
    selectedPhotos: request.selectedPhotos, selectedReasons: request.selectedReasons, selectedActions: request.selectedActions
  };
  if (request.selectedInternalNotes.length) fingerprintInput.selectedInternalNotes = request.selectedInternalNotes;
  const requestFingerprint = fingerprint(fingerprintInput);
  return db.transaction(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_report_operation:${request.operationId}`]);
    const existing = await tx.query('SELECT * FROM report_versions WHERE operation_id=$1 FOR UPDATE', [request.operationId]);
    if (existing.rows[0]) {
      if (existing.rows[0].generated_by !== principal.userId || existing.rows[0].request_fingerprint !== requestFingerprint) {
        throw new DomainError('REPORT_OPERATION_REUSED', 409, 'معرّف عملية التقرير مستخدم ببيانات مختلفة.');
      }
      return reportProjection(existing.rows[0], true);
    }
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`madar_v3_report:${request.clientId}:${request.month}:${request.reportKind}`]);
    const client = await tx.query(`
      SELECT id FROM clients WHERE id=$1 AND client_code='CIB' AND status='active' AND deleted_at IS NULL FOR SHARE
    `, [request.clientId]);
    if (!client.rows[0]) throw new DomainError('REPORT_CLIENT_INVALID', 409, 'تقارير الصيانة متاحة لعميل CIB النشط فقط.');
    const rows = await getMonthRows(tx, request.clientId, request.month);
    const cardIds = new Set(rows.map((row) => row.card_id));
    const visitIds = new Set(rows.map((row) => row.visit_id).filter(Boolean));
    const visitCardIds = new Map(rows.filter((row) => row.visit_id).map((row) => [row.visit_id, row.card_id]));
    const [photos, reasons, actions, followUps, internalNotes] = await Promise.all([
      Promise.all(request.selectedPhotos.map((selection) => resolvePhoto(tx, selection, cardIds, visitIds))),
      Promise.all(request.selectedReasons.map((selection) => resolveReason(tx, selection, visitCardIds, cardIds))),
      Promise.all(request.selectedActions.map((selection) => resolveAction(tx, selection, visitCardIds, cardIds))),
      resolveFollowUps(tx, rows),
      Promise.all(request.selectedInternalNotes.map((selection) => resolveInternalNote(tx, selection, visitCardIds)))
    ]);
    assertCardPositions(photos, 'الصورة');
    assertCardPositions(reasons, 'السبب');
    assertCardPositions(actions, 'الإجراء');
    assertCardPositions(internalNotes, 'الملاحظة الداخلية');
    if (internalNotes.some((note) => !photos.some((photo) => photo.cardId === note.cardId))) {
      throw new DomainError('REPORT_NOTE_REQUIRES_PHOTO_REVIEW', 409, 'لازم تختار صورة مقبولة على نفس الكارت قبل اعتماد ملاحظته الداخلية في PDF.');
    }
    const base = buildBaseSnapshot(rows, request.reportKind);
    const snapshot = buildSnapshot(base, photos, reasons, actions, followUps, internalNotes, rows);
    const versionResult = await tx.query(`
      SELECT COALESCE(MAX(version),0)::int AS version FROM report_versions
      WHERE client_id=$1 AND month=$2 AND report_kind=$3
    `, [request.clientId, request.month, request.reportKind]);
    const version = versionResult.rows[0].version + 1;
    const reportVersionId = randomUUID();
    const created = await tx.query(`
      INSERT INTO report_versions
        (id, client_id, month, report_kind, version, status, generated_by, operation_id, request_fingerprint, snapshot_json, created_at)
      VALUES ($1,$2,$3,$4,$5,'draft',$6,$7,$8,$9::jsonb,NOW())
      RETURNING *
    `, [reportVersionId, request.clientId, request.month, request.reportKind, version, principal.userId,
      request.operationId, requestFingerprint, JSON.stringify(snapshot)]);
    for (const photo of photos) {
      await tx.query(`
        INSERT INTO report_selections (id, report_version_id, card_id, file_id, source_visit_id, display_position, selection_kind)
        VALUES ($1,$2,$3,$4,$5,$6,'photo')
      `, [randomUUID(), reportVersionId, photo.cardId, photo.fileId, photo.sourceType === 'visit' ? photo.sourceId : null, photo.displayPosition]);
    }
    for (const reason of reasons) {
      await tx.query(`
        INSERT INTO report_selections (id, report_version_id, card_id, reason_version_id, source_visit_id, display_position, selection_kind)
        VALUES ($1,$2,$3,$4,$5,$6,'reason')
      `, [randomUUID(), reportVersionId, reason.cardId, reason.reasonVersionId, reason.sourceVisitId, reason.displayPosition]);
    }
    for (const action of actions) {
      await tx.query(`
        INSERT INTO report_selections (id, report_version_id, card_id, action_type_id, source_visit_id, display_position, selection_kind)
        VALUES ($1,$2,$3,$4,$5,$6,'action')
      `, [randomUUID(), reportVersionId, action.cardId, action.actionTypeId, action.sourceVisitId, action.displayPosition]);
    }
    for (const note of internalNotes) {
      await tx.query(`
        INSERT INTO report_selections (id, report_version_id, card_id, source_visit_id, display_position, selection_kind)
        VALUES ($1,$2,$3,$4,$5,'internal_note')
      `, [randomUUID(), reportVersionId, note.cardId, note.sourceVisitId, note.displayPosition]);
    }
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, operation_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1,$2,$3,'maintenance.report.drafted','report_version',$4,NOW(),$5::jsonb)
    `, [randomUUID(), principal.userId, request.operationId, reportVersionId,
      JSON.stringify({ clientId: request.clientId, month: request.month, reportKind: request.reportKind, version, counts: snapshot.counts })]);
    return reportProjection(created.rows[0]);
  });
}

export async function getMaintenanceReportVersion(db, principal, reportVersionId) {
  requireAdmin(principal);
  if (!UUID_RE.test(reportVersionId ?? '')) throw new DomainError('REPORT_VERSION_INVALID', 400, 'معرّف نسخة التقرير غير صالح.');
  const result = await db.query('SELECT * FROM report_versions WHERE id=$1', [reportVersionId]);
  if (!result.rows[0]) throw new DomainError('REPORT_VERSION_NOT_FOUND', 404, 'نسخة التقرير مش موجودة.');
  return reportProjection(result.rows[0]);
}

export async function listMaintenanceReportClients(db, principal) {
  requireAdmin(principal);
  const result = await db.query(`
    SELECT id, client_code AS code, name
    FROM clients
    WHERE client_code='CIB' AND status='active' AND deleted_at IS NULL
    ORDER BY id
  `);
  return Object.freeze(result.rows.map((row) => Object.freeze({ id: row.id, code: row.code, name: row.name })));
}

export async function getMaintenanceReportCandidates(db, principal, clientId, month) {
  requireAdmin(principal);
  if (!UUID_RE.test(clientId ?? '') || typeof month !== 'string' || !MONTH_RE.test(month)) {
    throw new DomainError('REPORT_FILTER_INVALID', 400, 'عميل أو شهر التقرير غير صالح.');
  }
  const rows = await getMonthRows(db, clientId, month);
  const base = buildBaseSnapshot(rows, 'pdf');
  const cardIds = [...new Set(rows.map((row) => row.card_id))];
  const visitIds = [...new Set(rows.map((row) => row.visit_id).filter(Boolean))];
  const [photoResult, reasonResult, actionResult, followUps] = await Promise.all([
    db.query(`
      SELECT DISTINCT ON (l.id) f.id AS file_id, l.entity_type, l.entity_id, l.role,
             f.display_name, f.mime_type, f.byte_size, f.sha256
      FROM file_links l
      JOIN files f ON f.id=l.file_id
      JOIN file_locations fl ON fl.file_id=f.id AND fl.status='verified' AND fl.verified_sha256=f.sha256
      WHERE l.deleted_at IS NULL AND l.role IN ('before','after') AND f.scan_state='accepted'
        AND f.mime_type ~* '^image/(jpeg|png|webp)$'
        AND ((l.entity_type='maintenance_card' AND l.entity_id=ANY($1::uuid[]))
          OR (l.entity_type='visit' AND l.entity_id=ANY($2::uuid[])))
      ORDER BY l.id, fl.verified_at DESC, fl.id
    `, [cardIds, visitIds]),
    visitIds.length ? db.query(`
      SELECT vr.visit_id, v.card_id, rv.id AS reason_version_id, r.code, rv.label, vr.display_position
      FROM visit_reasons vr
      JOIN visits v ON v.id=vr.visit_id
      JOIN reason_versions rv ON rv.id=vr.reason_version_id
      JOIN reasons r ON r.id=rv.reason_id
      WHERE vr.visit_id=ANY($1::uuid[]) AND r.status='active' AND rv.effective_at<=NOW()
      ORDER BY v.card_id, v.started_at, vr.display_position, rv.id
    `, [visitIds]) : Promise.resolve({ rows: [] }),
    visitIds.length ? db.query(`
      SELECT vr.visit_id, v.card_id, at.id AS action_type_id, at.code, at.label, vr.display_position
      FROM visit_reasons vr
      JOIN visits v ON v.id=vr.visit_id
      JOIN action_types at ON at.id=vr.action_type_id AND at.status='active'
      WHERE vr.visit_id=ANY($1::uuid[])
      ORDER BY v.card_id, v.started_at, vr.display_position, at.id
    `, [visitIds]) : Promise.resolve({ rows: [] }),
    resolveFollowUps(db, rows)
  ]);
  const photos = photoResult.rows.map((row) => ({
    fileId: row.file_id, sourceType: row.entity_type, sourceId: row.entity_id, role: row.role,
    displayName: row.display_name, mimeType: row.mime_type, byteSize: Number(row.byte_size), sha256: row.sha256,
    cardId: row.entity_type === 'maintenance_card' ? row.entity_id : rows.find((item) => item.visit_id === row.entity_id)?.card_id ?? null
  })).filter((row) => row.cardId);
  const reasons = reasonResult.rows.map((row) => ({
    cardId: row.card_id, sourceVisitId: row.visit_id, reasonVersionId: row.reason_version_id,
    code: row.code, label: row.label, displayPosition: row.display_position
  }));
  const actions = actionResult.rows.map((row) => ({
    cardId: row.card_id, sourceVisitId: row.visit_id, actionTypeId: row.action_type_id,
    code: row.code, label: row.label, displayPosition: row.display_position
  }));
  const internalNotesByVisit = new Map();
  for (const row of rows) {
    if (!row.visit_id || !row.private_note) continue;
    internalNotesByVisit.set(row.visit_id, {
      sourceVisitId: row.visit_id, cardId: row.card_id, areaName: row.area_name, siteName: row.site_name,
      machineCode: row.machine_code, startedAt: row.started_at, text: row.private_note, followUps: []
    });
  }
  for (const followUp of followUps) {
    const source = rows.find((row) => row.visit_id === followUp.sourceVisitId);
    if (!source) continue;
    const note = internalNotesByVisit.get(followUp.sourceVisitId) ?? {
      sourceVisitId: followUp.sourceVisitId, cardId: source.card_id, areaName: source.area_name, siteName: source.site_name,
      machineCode: source.machine_code, startedAt: source.started_at, text: '', followUps: []
    };
    note.followUps.push(followUp);
    internalNotesByVisit.set(followUp.sourceVisitId, note);
  }
  const internalNotes = [...internalNotesByVisit.values()];
  return Object.freeze({
    client: base.client,
    month: base.month,
    cards: Object.freeze(base.areas.flatMap((area) => area.cards.map((card) => Object.freeze({
      cardId: card.cardId,
      areaName: card.areaName,
      siteName: card.siteName,
      machineCode: card.machineCode,
      machineName: card.machineName,
      status: card.status,
      visits: Object.freeze(card.visits),
      photos: Object.freeze(photos.filter((item) => item.cardId === card.cardId)),
      reasons: Object.freeze(reasons.filter((item) => item.cardId === card.cardId)),
      actions: Object.freeze(actions.filter((item) => item.cardId === card.cardId)),
      internalNotes: Object.freeze(internalNotes.filter((item) => item.cardId === card.cardId).map((item) => Object.freeze({ ...item, followUps: Object.freeze(item.followUps) })))
    }))))
  });
}

export async function listMaintenanceReportVersions(db, principal, clientId, month, reportKind) {
  requireAdmin(principal);
  if (!UUID_RE.test(clientId ?? '') || typeof month !== 'string' || !MONTH_RE.test(month)
      || (reportKind !== undefined && !['pdf', 'powerpoint'].includes(reportKind))) {
    throw new DomainError('REPORT_FILTER_INVALID', 400, 'فلاتر سجل التقارير غير صالحة.');
  }
  const result = await db.query(`
    SELECT * FROM report_versions
    WHERE client_id=$1 AND month=$2 AND ($3::text IS NULL OR report_kind=$3)
    ORDER BY report_kind, version DESC LIMIT 100
  `, [clientId, month, reportKind ?? null]);
  return Object.freeze(result.rows.map(reportProjection));
}
