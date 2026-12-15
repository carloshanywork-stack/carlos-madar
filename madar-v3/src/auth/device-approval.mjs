import { DomainError } from '../core/api-errors.mjs';

const DECISIONS = new Set(['approved', 'rejected', 'revoked']);

export async function applyDeviceDecision(db, actor, payload) {
  if (actor.role !== 'admin') throw new DomainError('FORBIDDEN', 403, 'اعتماد الأجهزة متاح للأدمن بس.');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || typeof payload.decision !== 'string' || !DECISIONS.has(payload.decision)
      || typeof payload.reason !== 'string' || payload.reason.trim().length < 3 || payload.reason.length > 500) {
    throw new DomainError('DEVICE_DECISION_INVALID', 400, 'قرار الجهاز محتاج اختيار وسبب قصير.');
  }

  const target = await db.query(`
    SELECT id, owner_user_id, app_code, status, version
    FROM devices WHERE id=$1 FOR UPDATE
  `, [actor.entityId]);
  const device = target.rows[0];
  if (!device) throw new DomainError('DEVICE_NOT_FOUND', 404, 'الجهاز المطلوب مش موجود.');

  const expectedStatus = payload.decision === 'revoked' ? 'approved' : 'pending';
  if (device.status !== expectedStatus) {
    throw new DomainError('DEVICE_STATE_CHANGED', 409, 'حالة الجهاز اتغيرت؛ راجعها قبل القرار.', { expectedVersion: device.version });
  }

  if (payload.decision === 'approved' && device.app_code === 'rep-android') {
    const active = await db.query(`
      SELECT COUNT(*)::int AS count FROM devices
      WHERE owner_user_id=$1 AND app_code='rep-android' AND status='approved' AND id<>$2
    `, [device.owner_user_id, device.id]);
    if (active.rows[0].count > 0) {
      throw new DomainError('REP_DEVICE_LIMIT', 409, 'المندوب عنده هاتف معتمد بالفعل؛ اسحب القديم الأول بعد مراجعة آخر مزامنة.');
    }
  }

  const nextStatus = payload.decision === 'approved' ? 'approved' : (payload.decision === 'rejected' ? 'blocked' : 'revoked');
  const updated = await db.query(`
    UPDATE devices
    SET status=$2,
        version=version+1,
        approved_by=CASE WHEN $2='approved' THEN $3 ELSE approved_by END,
        approved_at=CASE WHEN $2='approved' THEN NOW() ELSE approved_at END,
        revoked_at=CASE WHEN $2='revoked' THEN NOW() ELSE revoked_at END
    WHERE id=$1 AND status=$4 AND version=$5
    RETURNING version
  `, [device.id, nextStatus, actor.userId, expectedStatus, device.version]);
  if (updated.rows.length !== 1) throw new DomainError('DEVICE_STATE_CHANGED', 409, 'حالة الجهاز اتغيرت؛ راجعها قبل القرار.');

  if (payload.decision === 'revoked' || payload.decision === 'rejected') {
    await db.query('UPDATE sessions SET revoked_at=NOW() WHERE device_id=$1 AND revoked_at IS NULL', [device.id]);
    await db.query('UPDATE offline_leases SET revoked_at=NOW() WHERE device_id=$1 AND revoked_at IS NULL', [device.id]);
  }
  await db.query(`
    INSERT INTO device_approvals (id, device_id, decision, actor_id, reason, decided_at, operation_id)
    VALUES ($1, $2, $3, $4, $5, NOW(), $1)
  `, [actor.operationId, device.id, payload.decision, actor.userId, payload.reason.trim()]);
  await db.query(`
    INSERT INTO audit_log
      (id, actor_id, device_id, operation_id, action, entity_type, entity_id, occurred_at, before_data, after_data)
    VALUES ($1, $2, $3, $4, $5, 'device', $6, NOW(), $7::jsonb, $8::jsonb)
  `, [
    actor.operationId,
    actor.userId,
    actor.deviceId,
    actor.operationId,
    `device.${payload.decision}`,
    device.id,
    JSON.stringify({ status: device.status, version: device.version }),
    JSON.stringify({ status: nextStatus, version: updated.rows[0].version })
  ]);
  return { status: 'applied', entityVersion: updated.rows[0].version };
}
