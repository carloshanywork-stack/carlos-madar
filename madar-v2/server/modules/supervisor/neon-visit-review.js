import { randomUUID } from 'node:crypto';
import { pgExecutor, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, allowOnlyKeys, optionalText, positiveId, requireObject, requireText } from '../http.js';
import { reviewCardPhotosNeon } from '../maintenance/neon-photo-review.js';

function jsonList(value) {
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function quantityCorrections(input) {
  if (input === undefined) return null;
  if (!Array.isArray(input)) throw new HttpError(400, 'maintenanceLines must be an array.');
  const lines = new Map();
  for (const [index, raw] of input.entries()) {
    const line = requireObject(raw, `maintenanceLines[${index}]`);
    allowOnlyKeys(line, ['reasonId', 'quantity', 'unit', 'justification']);
    const id = positiveId(line.reasonId, `maintenanceLines[${index}].reasonId`);
    if (lines.has(id)) throw new HttpError(400, `Duplicate maintenance line for reason ${id}.`);
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
      throw new HttpError(400, `maintenanceLines[${index}].quantity must be a positive whole number.`);
    }
    lines.set(id, { quantity: line.quantity,
      justification: line.justification === undefined ? null
        : requireText(line.justification, `maintenanceLines[${index}].justification`, { maxLength: 1000 }) });
  }
  return lines;
}

export async function reviewRepVisitNeon(visitIdInput, input, actorIdInput, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const visitId = positiveId(Number(visitIdInput), 'visitId');
  const actorId = positiveId(actorIdInput, 'actorId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['action', 'note', 'maintenanceLines']);
  if (!['approve', 'reshoot'].includes(body.action)) throw new HttpError(400, 'action must be approve or reshoot.');
  const note = optionalText(body.note, 'note', { maxLength: 1000 });
  if (body.action === 'reshoot' && !note) throw new HttpError(400, 'A short note is required when requesting new photos.');
  const supervisorLines = body.action === 'approve' ? quantityCorrections(body.maintenanceLines) : null;
  return withTransaction(executor, async (tx) => {
    const visit = await tx.queryOne(`SELECT visit.*, review.status AS review_status,
        card.before_photos_json, card.after_photos_json, card.reason_id AS card_reason_id,
        card.reason_ids_json AS card_reason_ids_json, card.notes AS card_notes, card.status AS card_status,
        work_order.status AS order_status, work_order.deleted_at AS order_deleted_at,
        machine.deleted_at AS machine_deleted_at
      FROM rep_visits visit
      JOIN rep_visit_reviews review ON review.visit_id = visit.id
      LEFT JOIN maintenance_cards card ON card.id = visit.card_id
      LEFT JOIN maintenance_orders work_order ON work_order.id = visit.order_id
      LEFT JOIN machines machine ON machine.id = visit.machine_id
      WHERE visit.id = $1 AND visit.status = 'completed'
      FOR UPDATE OF visit, review`, [visitId]);
    if (!visit) throw new HttpError(404, 'Field visit was not found.');
    if (visit.review_status !== 'pending') throw new HttpError(409, 'This visit has already been reviewed.');
    if (body.action === 'reshoot') {
      await tx.execute(`UPDATE rep_visit_reviews SET status = 'reshoot', review_note = $1, reviewed_by = $2,
        reviewed_at = CURRENT_TIMESTAMP WHERE visit_id = $3 AND status = 'pending'`, [note, actorId, visitId]);
      await recordAuditAsync({ tx, actorId, action: 'request_reshoot', entityType: 'rep_visit', entityId: visitId,
        oldValues: { status: 'pending' }, newValues: { status: 'reshoot', note } });
      await tx.execute(`INSERT INTO operations_events(event_type,payload_json,occurred_at,publication_key)
        VALUES('rep.visit.reviewed',$1,CURRENT_TIMESTAMP,$2)`, [JSON.stringify({ userId: Number(visit.rep_user_id), visitId, status: 'reshoot_requested' }), randomUUID()]);
      return { success: true, status: 'reshoot_requested', visitId, repUserId: Number(visit.rep_user_id) };
    }
    if (!visit.card_id || !visit.before_photos_json || !visit.after_photos_json || visit.order_deleted_at
        || visit.order_status === 'archived' || visit.card_status === 'excluded' || visit.machine_deleted_at) {
      throw new HttpError(409, 'The maintenance card is no longer available for approval.');
    }
    const card = await tx.queryOne(`SELECT id, status, deleted_at, before_photos_json, after_photos_json,
      reason_id, reason_ids_json, notes FROM maintenance_cards WHERE id = $1 FOR UPDATE`, [visit.card_id]);
    if (!card || card.deleted_at || card.status === 'excluded') throw new HttpError(409, 'The maintenance card is no longer available for approval.');
    const beforePhotos = jsonList(card.before_photos_json);
    const afterPhotos = jsonList(card.after_photos_json);
    const oldReasonIds = jsonList(card.reason_ids_json);
    const reasonIds = [...new Set([...oldReasonIds, ...(card.reason_id ? [card.reason_id] : []), ...jsonList(visit.reason_ids_json)]
      .map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
    const photos = await tx.query('SELECT phase, stored_path FROM rep_visit_photos WHERE visit_id = $1 ORDER BY phase, ordinal, id', [visitId]);
    const incomingBefore = photos.filter((p) => p.phase === 'before').map((p) => p.stored_path);
    const incomingAfter = photos.filter((p) => p.phase === 'after').map((p) => p.stored_path);
    if (!incomingBefore.length && visit.before_path) incomingBefore.push(visit.before_path);
    if (!incomingAfter.length && visit.after_path) incomingAfter.push(visit.after_path);
    const nextBefore = [...new Set([...beforePhotos, ...incomingBefore])];
    const nextAfter = [...new Set([...afterPhotos, ...incomingAfter])];
    if (card.notes && card.notes.length > 10000) throw new HttpError(409, 'The maintenance-card notes are full.');
    const countable = reasonIds.length ? (await tx.query(`SELECT id, name, category, action_meaning, is_countable, unit
      FROM maintenance_reasons WHERE id = ANY($1::bigint[])`, [reasonIds])).filter((r) => Number(r.is_countable) === 1) : [];
    for (const id of supervisorLines?.keys() ?? []) {
      if (!countable.some((r) => Number(r.id) === id)) throw new HttpError(400, `Reason ${id} is not a selected countable maintenance item.`);
    }
    const repLines = new Map((await tx.query('SELECT * FROM rep_visit_lines WHERE visit_id = $1', [visitId])).map((r) => [Number(r.reason_id), r]));
    const cardLines = new Map((await tx.query('SELECT * FROM maintenance_card_lines WHERE card_id = $1', [visit.card_id])).map((r) => [Number(r.reason_id), r]));
    for (const reason of countable) {
      const id = Number(reason.id);
      const repLine = repLines.get(id), correction = supervisorLines?.get(id), old = cardLines.get(id);
      if (!repLine && !correction && old) continue;
      const baseline = repLine ?? old;
      const quantity = correction?.quantity ?? baseline?.quantity ?? 1;
      const corrected = baseline && correction && Number(baseline.quantity) !== Number(correction.quantity);
      if (corrected && !correction.justification) {
        throw new HttpError(400, `A correction justification is required for maintenance reason ${id}.`,
          { apiCode: 'MAINTENANCE_QUANTITY_JUSTIFICATION_REQUIRED' });
      }
      if (corrected) await recordAuditAsync({ tx, actorId, action: 'correct_quantity', entityType: 'maintenance_card_line', entityId: baseline.id,
        oldValues: { quantity: baseline.quantity, provenance: baseline.quantity_provenance },
        newValues: { quantity, provenance: 'admin_correction', cardId: Number(visit.card_id), reasonId: id, justification: correction.justification } });
      const provenance = corrected ? 'admin_correction' : repLine ? (repLine.quantity_provenance ?? 'user_entered')
        : correction ? 'admin_correction' : (old?.quantity_provenance ?? 'legacy_default');
      await tx.execute(`INSERT INTO maintenance_card_lines
        (card_id,reason_id,reason_label_snapshot,category_snapshot,action_meaning_snapshot,
         quantity,unit_snapshot,quantity_provenance,created_by,updated_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
        ON CONFLICT(card_id,reason_id) DO UPDATE SET quantity = EXCLUDED.quantity,
          quantity_provenance = EXCLUDED.quantity_provenance, updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP`,
      [visit.card_id, id, reason.name, reason.category, reason.action_meaning, quantity, reason.unit,
        provenance, visit.rep_user_id, actorId]);
    }
    const changed = await tx.execute(`UPDATE maintenance_cards SET before_photos_json = $1, after_photos_json = $2,
      reason_ids_json = $3, reason_id = $4, notes = $5, status = 'completed', updated_at = CURRENT_TIMESTAMP
      WHERE id = $6 AND order_id = $7 AND deleted_at IS NULL AND status != 'excluded'`,
    [JSON.stringify(nextBefore), JSON.stringify(nextAfter), JSON.stringify(reasonIds), reasonIds[0] ?? null,
      card.notes, visit.card_id, visit.order_id]);
    if (changed.rowCount !== 1) throw new HttpError(409, 'The maintenance card changed before approval.');
    await tx.execute(`UPDATE rep_visit_reviews SET status = 'approved', review_note = $1, reviewed_by = $2,
      reviewed_at = CURRENT_TIMESTAMP WHERE visit_id = $3 AND status = 'pending'`, [note, actorId, visitId]);
    await recordAuditAsync({ tx, actorId, action: 'photo_upload', entityType: 'maintenance_card', entityId: visit.card_id,
      oldValues: { before: beforePhotos, after: afterPhotos },
      newValues: { before: nextBefore, after: nextAfter, visit_uuid: visit.visit_uuid, captured_at: visit.captured_at } });
    await recordAuditAsync({ tx, actorId, action: 'approve', entityType: 'rep_visit', entityId: visitId,
      oldValues: { status: 'pending', card_status: visit.card_status, reason_ids: oldReasonIds },
      newValues: { status: 'approved', card_status: 'completed', reason_ids: reasonIds, note } });
    await tx.execute(`INSERT INTO operations_events(event_type,payload_json,occurred_at,publication_key)
      VALUES('rep.visit.reviewed',$1,CURRENT_TIMESTAMP,$2)`, [JSON.stringify({ userId: Number(visit.rep_user_id), visitId, status: 'approved' }), randomUUID()]);
    return { success: true, status: 'approved', visitId, cardId: Number(visit.card_id), repUserId: Number(visit.rep_user_id) };
  });
}

export async function approveRepVisitsTogetherNeon(input, actorIdInput, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['visitIds', 'cardReviews']);
  const rawVisits = body.visitIds ?? [], rawCards = body.cardReviews ?? [];
  if (!Array.isArray(rawVisits) || !Array.isArray(rawCards)
      || rawVisits.length + rawCards.length < 1 || rawVisits.length + rawCards.length > 100) {
    throw new HttpError(400, 'Select between 1 and 100 photo reviews.');
  }
  const visitIds = rawVisits.map((value, index) => positiveId(value, `visitIds[${index}]`));
  const cardReviews = rawCards.map((value) => {
    const item = requireObject(value);
    allowOnlyKeys(item, ['cardId', 'revision']);
    return { cardId: positiveId(item.cardId, 'cardId'), revision: positiveId(item.revision, 'revision') };
  });
  if (new Set(visitIds).size !== visitIds.length) throw new HttpError(400, 'visitIds must not contain duplicates.');
  if (new Set(cardReviews.map((item) => item.cardId)).size !== cardReviews.length) {
    throw new HttpError(400, 'Card photo reviews must not contain duplicates.');
  }
  const actorId = positiveId(actorIdInput, 'actorId');
  return withTransaction(executor, async (tx) => {
    const actor = await tx.queryOne('SELECT role FROM users WHERE id=$1 AND active=1 AND deleted_at IS NULL', [actorId]);
    if (actor?.role !== 'admin') throw new HttpError(403, 'Administrator access is required.');
    const rows = visitIds.length ? await tx.query(`SELECT visit.id,visit.card_id,visit.rep_user_id,review.status
      FROM rep_visits visit JOIN rep_visit_reviews review ON review.visit_id=visit.id
      WHERE visit.id = ANY($1::bigint[]) AND visit.status='completed' ORDER BY visit.id FOR UPDATE OF visit,review`, [visitIds]) : [];
    if (rows.length !== visitIds.length) throw new HttpError(404, 'One or more visits were not found.');
    if (rows.some((row) => !['pending', 'approved'].includes(row.status))) {
      throw new HttpError(409, 'A visit needs reshooting or has another review state; no visits were approved.');
    }
    if (new Set([...rows.map((row) => Number(row.card_id)), ...cardReviews.map((item) => item.cardId)]).size
        !== rows.length + cardReviews.length) {
      throw new HttpError(409, 'Select only one visit per machine card in a bulk approval.');
    }
    const newlyApproved = [];
    for (const row of rows) {
      if (row.status === 'pending') newlyApproved.push(await reviewRepVisitNeon(row.id, { action: 'approve' }, actorId, tx));
    }
    const officeResults = [];
    for (const item of cardReviews) {
      officeResults.push(await reviewCardPhotosNeon(item.cardId, { action: 'approve', revision: item.revision }, actorId, tx));
    }
    const newlyApprovedCards = officeResults.filter((result) => !result.idempotent);
    return { success: true, status: 'approved', approvedCount: newlyApproved.length + newlyApprovedCards.length,
      alreadyApprovedCount: rows.length - newlyApproved.length + officeResults.filter((result) => result.idempotent).length,
      visitIds, cardIds: cardReviews.map((item) => item.cardId), newlyApproved, newlyApprovedCards,
      idempotent: newlyApproved.length + newlyApprovedCards.length === 0 };
  });
}
