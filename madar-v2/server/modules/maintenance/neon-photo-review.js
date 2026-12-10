import { randomUUID } from 'node:crypto';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { deleteFromGDrive } from '../gdrive-storage.js';
import { HttpError, allowOnlyKeys, optionalText, positiveId, requireObject } from '../http.js';
import { cardPhotoHash, photoLists, projectCardPhotoReviews } from './photo-review.js';

export async function getPendingCardPhotoReviewsNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(`SELECT review.*, card.order_id, card.machine_id, card.before_photos_json,
      card.after_photos_json, card.notes, card.reason_ids_json, card.reason_id, work_order.order_code,
      machine.code AS machine_code, machine.name_ar AS machine_name, machine.area, uploader.full_name AS uploader_name
    FROM maintenance_card_photo_reviews review JOIN maintenance_cards card ON card.id = review.card_id
    JOIN maintenance_orders work_order ON work_order.id = card.order_id
    JOIN machines machine ON machine.id = card.machine_id LEFT JOIN users uploader ON uploader.id = review.submitted_by
    WHERE review.status = 'pending' AND card.deleted_at IS NULL AND card.status != 'excluded'
      AND work_order.deleted_at IS NULL AND work_order.status != 'archived' AND machine.deleted_at IS NULL
    ORDER BY review.submitted_at, review.card_id`);
  if (!rows.length) return [];
  const cardIds = rows.map((row) => row.card_id);
  const [reasons, lines] = await Promise.all([
    executor.query('SELECT id,name FROM maintenance_reasons'),
    executor.query(`SELECT card_id,reason_id AS "reasonId",reason_label_snapshot AS label,quantity,
      unit_snapshot AS unit FROM maintenance_card_lines WHERE card_id = ANY($1::bigint[]) ORDER BY id`, [cardIds]),
  ]);
  const names = new Map(reasons.map((reason) => [Number(reason.id), reason.name]));
  const byCard = new Map();
  for (const line of lines) {
    const id = Number(line.card_id);
    if (!byCard.has(id)) byCard.set(id, []);
    byCard.get(id).push({ reasonId: Number(line.reasonId), label: line.label, quantity: Number(line.quantity), unit: line.unit });
  }
  return projectCardPhotoReviews(rows.map((row) => ({ ...row, submitted_at: toIsoString(row.submitted_at) })),
    (id) => names.get(Number(id)), (cardId) => byCard.get(Number(cardId)) ?? []);
}

// Join the caller's card mutation transaction so a photo and its review state
// become visible together. The caller must already hold the card row lock.
export async function queueCardPhotoReviewNeon(cardIdInput, actorId, tx) {
  const cardId = positiveId(cardIdInput, 'cardId');
  const card = await tx.queryOne(`SELECT card.before_photos_json,card.after_photos_json,card.status,
      work_order.status AS order_status
    FROM maintenance_cards card JOIN maintenance_orders work_order ON work_order.id=card.order_id
    WHERE card.id=$1 AND card.deleted_at IS NULL AND work_order.deleted_at IS NULL`, [cardId]);
  if (!card || card.status === 'excluded') return;
  if (card.order_status === 'archived') throw new HttpError(409, 'Archived maintenance orders do not allow photo changes.');
  if (await tx.queryOne(`SELECT 1 FROM rep_visits visit LEFT JOIN rep_visit_reviews review ON review.visit_id=visit.id
    WHERE visit.card_id=$1 AND (visit.status='receiving' OR (visit.status='completed' AND review.status='pending')) LIMIT 1`, [cardId])) {
    throw new HttpError(409, 'Representative photos are pending review. Review them before changing this card photo set.');
  }
  const previous = await tx.queryOne('SELECT * FROM maintenance_card_photo_reviews WHERE card_id=$1 FOR UPDATE', [cardId]);
  const contentHash = cardPhotoHash(card);
  if (previous?.content_hash === contentHash && previous.status !== 'superseded') {
    await tx.execute('UPDATE maintenance_cards SET status=$1 WHERE id=$2',
      [previous.status === 'approved' ? 'completed' : 'pending', cardId]);
    return;
  }
  const before = photoLists(card.before_photos_json), after = photoLists(card.after_photos_json);
  const status = before.length || after.length ? 'pending' : 'empty';
  await tx.execute(`INSERT INTO maintenance_card_photo_reviews
      (card_id,status,revision,content_hash,submitted_by,provenance)
    VALUES($1,$2,1,$3,$4,'upload')
    ON CONFLICT(card_id) DO UPDATE SET status=EXCLUDED.status,revision=maintenance_card_photo_reviews.revision+1,
      content_hash=EXCLUDED.content_hash,submitted_by=EXCLUDED.submitted_by,submitted_at=CURRENT_TIMESTAMP,
      reviewed_by=NULL,reviewed_at=NULL,review_note=NULL,provenance='upload'`, [cardId, status, contentHash, actorId]);
  await tx.execute("UPDATE maintenance_cards SET status='pending' WHERE id=$1", [cardId]);
  await tx.execute('DELETE FROM rep_machine_work_leases WHERE card_id=$1', [cardId]);
  await recordAuditAsync({ tx, actorId, action: 'submit_card_photos_for_review', entityType: 'maintenance_card', entityId: cardId,
    oldValues: previous ? { status: previous.status, revision: Number(previous.revision) } : null,
    newValues: { status, revision: Number(previous?.revision ?? 0) + 1, before_count: before.length, after_count: after.length } });
}

export async function purgeExpiredCardPhotoDeletionsNeon(executor = pgExecutor,
  photoStorage = { remove: deleteFromGDrive }, limit = 20) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const ids = await executor.query(`SELECT id,card_id FROM maintenance_card_photo_deletions
    WHERE expires_at<=CURRENT_TIMESTAMP ORDER BY id LIMIT $1`, [limit]);
  let purged = 0;
  for (const candidate of ids) {
    try {
      const removed = await withTransaction(executor, async (tx) => {
        // Keep the same lock order as undo and other card mutations.
        await tx.queryOne('SELECT id FROM maintenance_cards WHERE id=$1 FOR UPDATE', [candidate.card_id]);
        const deletion = await tx.queryOne(`SELECT * FROM maintenance_card_photo_deletions
          WHERE id=$1 AND expires_at<=CURRENT_TIMESTAMP FOR UPDATE`, [candidate.id]);
        if (!deletion) return false;
        if (deletion.photo_kind === 'office') {
          const shared = await tx.queryOne(`SELECT 1 FROM maintenance_cards card
            WHERE card.before_photos_json::jsonb ? $1 OR card.after_photos_json::jsonb ? $1
            UNION ALL SELECT 1 FROM rep_visit_photos WHERE stored_path=$1 LIMIT 1`, [deletion.stored_path]);
          if (!shared) await photoStorage.remove(deletion.stored_path);
        }
        const stillOnCard = await tx.queryOne(`SELECT 1 FROM maintenance_cards
          WHERE id=$1 AND (before_photos_json::jsonb ? $2 OR after_photos_json::jsonb ? $2)`,
        [deletion.card_id, deletion.stored_path]);
        if (!stillOnCard) {
          await tx.execute(`DELETE FROM maintenance_card_photo_rotations
            WHERE card_id=$1 AND phase=$2 AND filename=$3`, [deletion.card_id, deletion.phase, deletion.filename]);
          if (deletion.rotated_path) {
            const derivativeShared = await tx.queryOne(`SELECT 1 FROM maintenance_card_photo_rotations WHERE rotated_path=$1
              UNION ALL SELECT 1 FROM maintenance_card_photo_deletions WHERE id!=$2 AND rotated_path=$1 LIMIT 1`,
            [deletion.rotated_path, deletion.id]);
            if (!derivativeShared) await photoStorage.remove(deletion.rotated_path);
          }
        }
        await tx.execute('DELETE FROM maintenance_card_photo_deletions WHERE id=$1', [deletion.id]);
        await recordAuditAsync({ tx, actorId: deletion.deleted_by, action: 'photo_undo_expired',
          entityType: 'maintenance_card', entityId: deletion.card_id,
          oldValues: { deletionId: Number(deletion.id), phase: deletion.phase }, newValues: { retentionDays: 7 } });
        return true;
      });
      if (removed) purged += 1;
    } catch (error) {
      console.error(`Expired Neon photo deletion ${candidate.id} cleanup will retry: ${error.message}`);
    }
  }
  return { examined: ids.length, purged };
}

export async function reviewCardPhotosNeon(cardIdInput, input, actorIdInput, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const cardId = positiveId(cardIdInput, 'cardId');
  const actorId = positiveId(actorIdInput, 'actorId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['action', 'note', 'revision']);
  if (!['approve', 'reshoot'].includes(body.action)) throw new HttpError(400, 'action must be approve or reshoot.');
  const revision = positiveId(body.revision, 'revision');
  const note = optionalText(body.note, 'note', { maxLength: 1000 });
  if (body.action === 'reshoot' && !note) throw new HttpError(400, 'A note is required for reshooting.');
  return withTransaction(executor, async (tx) => {
    const actor = await tx.queryOne('SELECT role FROM users WHERE id=$1 AND active=1 AND deleted_at IS NULL', [actorId]);
    if (actor?.role !== 'admin') throw new HttpError(403, 'Administrator access is required.');
    const row = await tx.queryOne(`SELECT review.*, card.before_photos_json, card.after_photos_json,
      card.order_id, card.deleted_at, card.status AS card_status, work_order.status AS order_status,
      work_order.deleted_at AS order_deleted_at FROM maintenance_card_photo_reviews review
      JOIN maintenance_cards card ON card.id=review.card_id
      JOIN maintenance_orders work_order ON work_order.id=card.order_id WHERE card.id=$1
      FOR UPDATE OF review,card`, [cardId]);
    if (!row || row.deleted_at || row.order_deleted_at) throw new HttpError(404, 'Photo review was not found.');
    if (row.order_status === 'archived' || row.card_status === 'excluded') throw new HttpError(409, 'This card cannot be reviewed.');
    if (Number(row.revision) !== revision || (row.content_hash && row.content_hash !== cardPhotoHash(row))) {
      throw new HttpError(409, 'Photos changed. Refresh the review queue before approving.');
    }
    if (row.status === 'approved' && body.action === 'approve') return { success: true, status: 'approved', cardId, idempotent: true };
    if (row.status !== 'pending') throw new HttpError(409, 'These photos are no longer pending review.');
    if (!photoLists(row.before_photos_json).length && !photoLists(row.after_photos_json).length) {
      throw new HttpError(409, 'No photos remain on this card.');
    }
    if (await tx.queryOne(`SELECT 1 FROM rep_visits visit LEFT JOIN rep_visit_reviews review ON review.visit_id=visit.id
      WHERE visit.card_id=$1 AND (visit.status='receiving' OR (visit.status='completed' AND review.status='pending')) LIMIT 1`, [cardId])) {
      throw new HttpError(409, 'Representative photos are pending review. Review them before changing this card photo set.');
    }
    const status = body.action === 'approve' ? 'approved' : 'reshoot';
    await tx.execute(`UPDATE maintenance_card_photo_reviews SET status=$1,review_note=$2,reviewed_by=$3,
      reviewed_at=CURRENT_TIMESTAMP WHERE card_id=$4 AND revision=$5`, [status, note, actorId, cardId, revision]);
    await tx.execute(`UPDATE maintenance_cards SET status=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2`,
      [status === 'approved' ? 'completed' : 'pending', cardId]);
    await recordAuditAsync({ tx, actorId, action: status === 'approved' ? 'approve_card_photos' : 'request_card_reshoot',
      entityType: 'maintenance_card', entityId: cardId, oldValues: { status: row.status, revision },
      newValues: { status, revision, note } });
    const assigned = await tx.query('SELECT user_id FROM maintenance_order_reps WHERE order_id=$1', [row.order_id]);
    const recipientUserIds = assigned.map((r) => Number(r.user_id));
    const result = { success: true, status: status === 'approved' ? 'approved' : 'reshoot_requested',
      cardId, recipientUserIds, idempotent: false };
    await tx.execute(`INSERT INTO operations_events(event_type,payload_json,occurred_at,publication_key)
      VALUES('maintenance.changed',$1,CURRENT_TIMESTAMP,$2)`, [JSON.stringify({ cardId, status: result.status, recipientUserIds }), randomUUID()]);
    return result;
  });
}
