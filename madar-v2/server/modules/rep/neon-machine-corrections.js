import { createHash } from 'node:crypto';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, allowOnlyKeys, optionalText, positiveId, requireObject, requireText } from '../http.js';
import { actionUuid, normalizeRepLocation } from './service.js';
import { hasUniversalAccess, regionKey } from './route-projection.js';

function safeMachineCode(value) {
  const code = requireText(value, 'code', { maxLength: 64 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(code)) {
    throw new HttpError(400, 'Machine code may contain only letters, numbers, dots, underscores, and hyphens.');
  }
  return code;
}

function payloadHash(payload, evidenceBuffer = null) {
  const hash = createHash('sha256').update(JSON.stringify(payload));
  if (evidenceBuffer?.length) hash.update('\0evidence\0').update(evidenceBuffer);
  return hash.digest('hex');
}

function requireSameAction(existing, repId, machineId, hash) {
  if (Number(existing.rep_user_id) !== Number(repId) || Number(existing.machine_id) !== Number(machineId)
      || existing.payload_sha256 !== hash) {
    throw new HttpError(409, 'This action UUID was already used with different content.');
  }
}

async function findAssignedRepMachine(rep, machineId, cardId, executor) {
  const machine = await executor.queryOne(`SELECT machine.id AS machine_id,machine.code AS machine_code,
      machine.name_ar AS machine_name_ar,machine.area AS machine_area,machine.active AS machine_active,
      machine.deleted_at AS machine_deleted_at,card.id AS card_id,card.order_id,card.status AS card_status,
      card.deleted_at AS card_deleted_at,order_record.order_code,order_record.area AS order_area,
      order_record.status AS order_status,order_record.deleted_at AS order_deleted_at,
      client.deleted_at AS client_deleted_at,
      EXISTS(SELECT 1 FROM machine_correction_requests correction WHERE correction.machine_id=machine.id
        AND correction.status='pending' AND correction.request_type='machine_identity') AS correction_pending
    FROM machines machine JOIN maintenance_cards card ON card.machine_id=machine.id
    JOIN maintenance_orders order_record ON order_record.id=card.order_id
    JOIN clients client ON client.id=order_record.client_id
    WHERE machine.id=$1 AND card.id=$2`, [machineId, cardId]);
  if (!machine || Number(machine.machine_active) !== 1 || machine.machine_deleted_at !== null
      || machine.card_deleted_at !== null || machine.card_status === 'excluded'
      || machine.order_deleted_at !== null || ['archived', 'review'].includes(machine.order_status)
      || machine.client_deleted_at !== null) {
    throw new HttpError(409, 'This machine is no longer available on the active route. Refresh the route and try again.');
  }
  if (machine.correction_pending) {
    throw new HttpError(409, 'A wrong-machine report is awaiting administrator review. This machine is paused until the review is complete.');
  }
  if (!await executor.queryOne('SELECT 1 FROM maintenance_order_reps WHERE order_id=$1 AND user_id=$2', [machine.order_id, rep.id])) {
    throw new HttpError(403, 'This work order is not assigned to your account.');
  }
  const assignedRegions = Array.isArray(rep.assignedRegions) ? rep.assignedRegions : [];
  if (!hasUniversalAccess(assignedRegions) && !assignedRegions.map(regionKey).includes(regionKey(machine.machine_area))) {
    throw new HttpError(403, 'This machine is outside your assigned regions.');
  }
  const orderAreas = String(machine.order_area ?? '').split(/[،,]/).map(regionKey).filter(Boolean);
  if (orderAreas.length && !orderAreas.includes(regionKey(machine.machine_area))) {
    throw new HttpError(403, 'This machine is outside the work order regions.');
  }
  return machine;
}

export async function submitRepMachineCorrectionNeon(rep, machineIdValue, input, evidenceFile, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const body = requireObject(input, 'correction');
  allowOnlyKeys(body, ['actionUuid', 'cardId', 'reportedCode', 'reportedName', 'note', 'location', 'capturedAt']);
  const uuid = actionUuid(body.actionUuid);
  const cardId = positiveId(body.cardId, 'cardId');
  const machineId = positiveId(machineIdValue, 'machineId');
  const reportedCode = requireText(body.reportedCode, 'reportedCode', { maxLength: 64 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(reportedCode)) {
    throw new HttpError(400, 'reportedCode contains unsupported characters.');
  }
  const reportedName = requireText(body.reportedName, 'reportedName', { maxLength: 200 });
  const note = optionalText(body.note, 'note', { maxLength: 2000 });
  const location = normalizeRepLocation(body.location);
  const capturedAtValue = body.capturedAt === undefined ? location.updatedAt : requireText(body.capturedAt, 'capturedAt', { maxLength: 64 });
  const capturedAt = new Date(capturedAtValue);
  if (Number.isNaN(capturedAt.valueOf())) throw new HttpError(400, 'capturedAt must be a valid date and time.');

  let evidenceBuffer = null;
  let evidenceContentType = null;
  if (evidenceFile) {
    if (!Buffer.isBuffer(evidenceFile.buffer) || evidenceFile.buffer.length === 0) {
      throw new HttpError(400, 'The correction evidence photo is empty or invalid.');
    }
    const { default: sharp } = await import('sharp');
    let metadata;
    try { metadata = await sharp(evidenceFile.buffer, { failOn: 'error', limitInputPixels: 40_000_000 }).metadata(); }
    catch { throw new HttpError(400, 'The correction evidence photo could not be decoded.'); }
    const contentTypes = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
    evidenceContentType = contentTypes[metadata.format];
    if (!evidenceContentType || !metadata.width || !metadata.height) {
      throw new HttpError(400, 'Correction evidence must be a valid JPEG, PNG, or WebP image.');
    }
    evidenceBuffer = evidenceFile.buffer;
  }

  const payload = { repId: Number(rep.id), machineId, cardId, reportedCode, reportedName,
    note, location, capturedAt: capturedAt.toISOString(), evidenceContentType };
  const hash = payloadHash(payload, evidenceBuffer);
  const existing = await executor.queryOne(`SELECT id,action_uuid,rep_user_id,machine_id,payload_sha256
    FROM machine_correction_requests WHERE action_uuid=$1`, [uuid]);
  if (existing) {
    requireSameAction(existing, rep.id, machineId, hash);
    return { success: true, idempotent: true, correctionId: Number(existing.id), status: 'pending' };
  }

  const machine = await findAssignedRepMachine(rep, machineId, cardId, executor);
  try {
    return await withTransaction(executor, async (tx) => {
      const repeated = await tx.queryOne(`SELECT id,action_uuid,rep_user_id,machine_id,payload_sha256
        FROM machine_correction_requests WHERE action_uuid=$1`, [uuid]);
      if (repeated) {
        requireSameAction(repeated, rep.id, machineId, hash);
        return { success: true, idempotent: true, correctionId: Number(repeated.id), status: 'pending' };
      }
      const currentAssignment = await tx.queryOne(`SELECT 1 FROM maintenance_order_reps assignment
        JOIN maintenance_cards card ON card.order_id=assignment.order_id
        JOIN maintenance_orders order_record ON order_record.id=card.order_id
        WHERE assignment.order_id=$1 AND assignment.user_id=$2 AND card.id=$3 AND card.machine_id=$4
          AND card.deleted_at IS NULL AND card.status!='excluded' AND order_record.deleted_at IS NULL
          AND order_record.status='in_progress'`, [machine.order_id, rep.id, cardId, machineId]);
      if (!currentAssignment) throw new HttpError(409, 'The machine assignment changed. Refresh the route and try again.');
      const inserted = await tx.queryOne(`INSERT INTO machine_correction_requests
        (action_uuid,payload_sha256,rep_user_id,machine_id,card_id,reported_code,reported_name,note,
         evidence_data,evidence_content_type,location_json,captured_at,request_type)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'machine_identity') RETURNING id`,
      [uuid, hash, rep.id, machineId, cardId, reportedCode, reportedName, note, evidenceBuffer,
        evidenceContentType, JSON.stringify(location), capturedAt.toISOString()]);
      const correctionId = Number(inserted.id);
      await recordAuditAsync({ tx, actorId: rep.id, action: 'create', entityType: 'machine_correction_request', entityId: correctionId,
        newValues: { machine_id: machineId, machine_code: machine.machine_code, card_id: cardId,
          order_code: machine.order_code, reported_code: reportedCode, reported_name: reportedName,
          note, location, captured_at: capturedAt.toISOString(), evidence_content_type: evidenceContentType,
          evidence_bytes: evidenceBuffer?.length ?? 0, status: 'pending' } });
      const candidates = await tx.query(`SELECT id FROM machines WHERE lower(code)=lower($1) AND active=1 AND deleted_at IS NULL`, [reportedCode]);
      return { success: true, idempotent: false, correctionId, status: 'pending',
        codeConflict: candidates.some((candidate) => Number(candidate.id) !== machineId) };
    });
  } catch (error) {
    if (error.code !== '23505') throw error;
    const repeated = await executor.queryOne(`SELECT id,action_uuid,rep_user_id,machine_id,payload_sha256
      FROM machine_correction_requests WHERE action_uuid=$1`, [uuid]);
    if (repeated) {
      requireSameAction(repeated, rep.id, machineId, hash);
      return { success: true, idempotent: true, correctionId: Number(repeated.id), status: 'pending' };
    }
    throw error;
  }
}

async function correctionCandidates(code, executor) {
  const rows = await executor.query(`SELECT DISTINCT machine.id,machine.code,machine.name_ar,machine.area,
      machine.active,machine.deleted_at
    FROM machines machine
    WHERE lower(machine.code)=lower($1) OR EXISTS (
      SELECT 1 FROM machine_correction_requests correction
      WHERE correction.machine_id=machine.id AND correction.request_type='machine_identity'
        AND correction.status='pending' AND lower(correction.reported_code)=lower($1))
    ORDER BY machine.id`, [code]);
  const all = new Map(rows.map((row) => [Number(row.id), row]));
  const active = new Map([...all].filter(([, row]) => Number(row.active) === 1 && row.deleted_at === null));
  return { all, active };
}

function publicCandidate(row, reportedCode, property) {
  return { id: Number(row.id), code: row.code, name_ar: row.name_ar, area: row.area,
    active: Number(row.active) === 1 && row.deleted_at === null,
    [property]: row.code.toLocaleLowerCase('en') === reportedCode.toLocaleLowerCase('en') };
}

export async function listMachineCorrectionRequestsNeon({ status = 'pending' } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (!['pending', 'approved', 'rejected', 'all'].includes(status)) {
    throw new HttpError(400, 'status must be pending, approved, rejected, or all.');
  }
  const rows = await executor.query(`SELECT correction.id,correction.machine_id,correction.card_id,correction.rep_user_id,
      correction.reported_code,correction.reported_name,correction.note,correction.location_json,
      correction.captured_at,correction.status,correction.resolved_machine_id,
      (correction.evidence_data IS NOT NULL) AS has_evidence,correction.evidence_content_type,
      correction.created_at,correction.updated_at,rep.full_name AS representative_name,
      machine.code AS current_machine_code,machine.name_ar AS current_machine_name,machine.area AS current_machine_area,
      order_record.order_code,review.action AS review_action,review.review_note,review.approved_code,
      review.created_at AS reviewed_at,reviewer.full_name AS reviewer_name
    FROM machine_correction_requests correction
    JOIN users rep ON rep.id=correction.rep_user_id
    JOIN machines machine ON machine.id=correction.machine_id
    JOIN maintenance_cards card ON card.id=correction.card_id
    JOIN maintenance_orders order_record ON order_record.id=card.order_id
    LEFT JOIN LATERAL (SELECT action,review_note,approved_code,actor_user_id,created_at
      FROM machine_correction_reviews WHERE correction_id=correction.id ORDER BY created_at DESC,id DESC LIMIT 1) review ON true
    LEFT JOIN users reviewer ON reviewer.id=review.actor_user_id
    WHERE correction.request_type='machine_identity' AND ($1='all' OR correction.status=$1)
    ORDER BY CASE correction.status WHEN 'pending' THEN 0 ELSE 1 END,correction.created_at DESC,correction.id DESC
    LIMIT 500`, [status]);
  const output = [];
  for (const row of rows) {
    const candidates = await correctionCandidates(row.reported_code, executor);
    const duplicateCandidates = [...candidates.all.values()]
      .map((candidate) => publicCandidate(candidate, row.reported_code, 'matches_reported_code'));
    const pendingCount = Number((await executor.queryOne(`SELECT COUNT(DISTINCT machine_id)::int AS count
      FROM machine_correction_requests WHERE request_type='machine_identity' AND status='pending'
        AND lower(reported_code)=lower($1)`, [row.reported_code])).count);
    const location = JSON.parse(row.location_json);
    output.push({ ...row, id: Number(row.id), machine_id: Number(row.machine_id), card_id: Number(row.card_id),
      rep_user_id: Number(row.rep_user_id), resolved_machine_id: row.resolved_machine_id == null ? null : Number(row.resolved_machine_id),
      has_evidence: Boolean(row.has_evidence), location, captured_at: toIsoString(row.captured_at),
      created_at: toIsoString(row.created_at), updated_at: toIsoString(row.updated_at), reviewed_at: toIsoString(row.reviewed_at),
      duplicateCandidates, reportedByMachineCount: pendingCount,
      codeConflict: duplicateCandidates.some((candidate) => candidate.id !== Number(row.machine_id)) || pendingCount > 1,
      evidenceUrl: row.has_evidence ? `/api/maintenance/machine-corrections/${Number(row.id)}/evidence` : null });
  }
  return output;
}

export async function getMachineCorrectionCodeCandidatesNeon(correctionIdValue, codeValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const correctionId = positiveId(correctionIdValue, 'correctionId');
  const code = safeMachineCode(codeValue);
  const correction = await executor.queryOne(`SELECT machine_id FROM machine_correction_requests
    WHERE id=$1 AND request_type='machine_identity'`, [correctionId]);
  if (!correction) throw new HttpError(404, 'Machine correction request was not found.');
  const candidates = await correctionCandidates(code, executor);
  const rows = await executor.query(`SELECT 1 FROM machine_correction_requests
    WHERE id!=$1 AND request_type='machine_identity' AND status='pending'
      AND lower(reported_code)=lower($2) AND machine_id!=$3 LIMIT 1`, [correctionId, code, correction.machine_id]);
  const machineId = Number(correction.machine_id);
  const list = [...candidates.all.values()].map((candidate) => publicCandidate(candidate, code, 'matches_code'));
  return { code, hasConflict: list.some((candidate) => candidate.id !== machineId) || rows.length > 0, candidates: list };
}

export async function getMachineCorrectionEvidenceNeon(correctionIdValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(correctionIdValue, 'correctionId');
  const row = await executor.queryOne(`SELECT evidence_data,evidence_content_type FROM machine_correction_requests
    WHERE id=$1 AND request_type='machine_identity'`, [id]);
  if (!row) throw new HttpError(404, 'Machine correction request was not found.');
  if (!row.evidence_data || !row.evidence_content_type) throw new HttpError(404, 'This correction has no evidence photo.');
  return { data: Buffer.from(row.evidence_data), contentType: row.evidence_content_type };
}

async function saveReview(tx, { correction, action, resolvedMachineId, approvedCode, note, actorId }) {
  await tx.execute(`UPDATE machine_correction_requests SET status=$1,resolved_machine_id=$2,updated_at=CURRENT_TIMESTAMP
    WHERE id=$3 AND status='pending'`, [action, resolvedMachineId, correction.id]);
  await tx.execute(`INSERT INTO machine_correction_reviews
    (correction_id,action,resolved_machine_id,review_note,actor_user_id,approved_code)
    VALUES($1,$2,$3,$4,$5,$6)`, [correction.id, action, resolvedMachineId, note, actorId, approvedCode]);
  await recordAuditAsync({ tx, actorId, action: `machine_correction_${action}`,
    entityType: 'machine_correction_request', entityId: Number(correction.id),
    oldValues: { status: correction.status, resolved_machine_id: correction.resolved_machine_id },
    newValues: { status: action, resolved_machine_id: resolvedMachineId, approved_code: approvedCode,
      review_note: note, machine_id: Number(correction.machine_id), reported_code: correction.reported_code,
      reported_name: correction.reported_name } });
}

export async function resolveMachineCorrectionNeon(correctionIdValue, input, actorIdValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(correctionIdValue, 'correctionId');
  const actorId = positiveId(actorIdValue, 'actorId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['action', 'resolvedMachineId', 'approvedCode', 'note']);
  if (!['approved', 'rejected'].includes(body.action)) throw new HttpError(400, 'action must be approved or rejected.');
  const note = optionalText(body.note, 'note', { maxLength: 2000 });
  const requestedMachineId = body.resolvedMachineId === undefined || body.resolvedMachineId === null || body.resolvedMachineId === ''
    ? null : positiveId(body.resolvedMachineId, 'resolvedMachineId');
  if (body.action === 'rejected' && (requestedMachineId !== null || body.approvedCode !== undefined)) {
    throw new HttpError(400, 'A rejected correction cannot be linked to a machine.');
  }
  return withTransaction(executor, async (tx) => {
    const correction = await tx.queryOne(`SELECT * FROM machine_correction_requests
      WHERE id=$1 AND request_type='machine_identity' FOR UPDATE`, [id]);
    if (!correction) throw new HttpError(404, 'Machine correction request was not found.');
    if (correction.status !== 'pending') throw new HttpError(409, 'This machine correction has already been reviewed.');
    if (body.action === 'rejected') {
      await saveReview(tx, { correction, action: 'rejected', resolvedMachineId: null, approvedCode: null, note, actorId });
      return { success: true, id, status: 'rejected', resolvedMachineId: null };
    }

    const approvedCode = safeMachineCode(body.approvedCode === undefined ? correction.reported_code : body.approvedCode);
    const machine = await tx.queryOne(`SELECT id,code,name_ar,name_en,area,area_name,active,deleted_at
      FROM machines WHERE id=$1 FOR UPDATE`, [correction.machine_id]);
    if (!machine || Number(machine.active) !== 1 || machine.deleted_at !== null) {
      throw new HttpError(409, 'The machine attached to this report is no longer active.');
    }
    const candidates = await correctionCandidates(approvedCode, tx);
    const conflictsWithAnotherReport = await tx.queryOne(`SELECT 1 FROM machine_correction_requests
      WHERE id!=$1 AND request_type='machine_identity' AND status='pending'
        AND lower(reported_code)=lower($2) AND machine_id!=$3 LIMIT 1`, [id, approvedCode, machine.id]);
    const hasConflict = [...candidates.all.keys()].some((candidateId) => candidateId !== Number(machine.id))
      || Boolean(conflictsWithAnotherReport);
    if (hasConflict) {
      if (requestedMachineId === null) {
        throw new HttpError(400, 'This code is already used. Select its active machine record or enter a different unique code. No records were merged.');
      }
      const selected = candidates.active.get(requestedMachineId);
      if (requestedMachineId === Number(machine.id) || !selected
          || selected.code.toLocaleLowerCase('en') !== approvedCode.toLocaleLowerCase('en')) {
        throw new HttpError(400, 'Select a different active machine record with this exact code. No machine records were merged.');
      }
      await saveReview(tx, { correction, action: 'approved', resolvedMachineId: requestedMachineId,
        approvedCode, note, actorId });
      return { success: true, id, status: 'approved', resolvedMachineId: requestedMachineId, approvedCode, merged: false };
    }
    if (requestedMachineId !== null && requestedMachineId !== Number(machine.id)) {
      throw new HttpError(400, 'The corrected code is unique; it must be applied to the machine attached to this report.');
    }

    await tx.execute('UPDATE machines SET code=$1,name_ar=$2 WHERE id=$3 AND active=1 AND deleted_at IS NULL',
      [approvedCode, correction.reported_name, machine.id]);
    await saveReview(tx, { correction, action: 'approved', resolvedMachineId: Number(machine.id), approvedCode, note, actorId });
    await recordAuditAsync({ tx, actorId, action: 'rename_from_machine_correction', entityType: 'machine', entityId: Number(machine.id),
      oldValues: { code: machine.code, name_ar: machine.name_ar },
      newValues: { code: approvedCode, name_ar: correction.reported_name, correction_id: id,
        stored_drive_paths_preserved: true } });
    return { success: true, id, status: 'approved', resolvedMachineId: Number(machine.id), approvedCode, renamed: true };
  }).catch((error) => {
    if (error.code === '23505') throw new HttpError(409, 'The corrected machine code already exists. No machine records were merged.');
    throw error;
  });
}
