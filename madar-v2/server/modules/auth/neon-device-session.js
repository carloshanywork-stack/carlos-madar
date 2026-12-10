import { randomBytes, randomUUID } from 'node:crypto';
import { pgExecutor, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { HttpError } from '../http.js';
import { hashToken, issueOfflineLease } from './device-session.js';
import { createSessionNeon } from './neon-service.js';

const OFFLINE_LEASE_DAYS = 14;
const REFRESH_TOKEN_DAYS = 30;

export async function enrollNativeDeviceSessionNeon({
  user,
  deviceId,
  deviceName = null,
  appVersion = null,
  serverOrigin = 'madar://server',
  executor = pgExecutor,
}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (!user || !user.id) throw new HttpError(400, 'User is required for device enrollment.');
  if (!deviceId || typeof deviceId !== 'string' || deviceId.trim().length === 0) {
    throw new HttpError(400, 'Device identifier is required.');
  }
  const cleanDeviceId = deviceId.trim().slice(0, 128);
  const cleanDeviceName = deviceName ? String(deviceName).trim().slice(0, 128) : null;
  const cleanAppVersion = appVersion ? String(appVersion).trim().slice(0, 64) : null;

  const deviceSessionId = randomUUID();
  const tokenFamilyId = randomUUID();
  const refreshToken = randomBytes(32).toString('hex');
  const tokenHash = hashToken(refreshToken);

  const now = Date.now();
  const offlineLeaseExpiresAt = new Date(now + OFFLINE_LEASE_DAYS * 24 * 3600 * 1000).toISOString();
  const refreshExpiresAt = new Date(now + REFRESH_TOKEN_DAYS * 24 * 3600 * 1000).toISOString();

  const offlineLease = issueOfflineLease(user, cleanDeviceId, serverOrigin);

  const accessToken = await withTransaction(executor, async (tx) => {
    const token = await createSessionNeon(user, tx);
    await tx.execute(
      `UPDATE native_device_sessions
       SET revoked_at = NOW(), revocation_reason = 'new_device_enrollment'
       WHERE user_id = $1 AND device_id = $2 AND revoked_at IS NULL`,
      [user.id, cleanDeviceId],
    );
    await tx.execute(
      `INSERT INTO native_device_sessions (
         id, user_id, device_id, device_name, app_version,
         refresh_token_hash, token_family_id, family_generation,
         offline_lease_expires_at, refresh_expires_at, last_used_at, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, $9, NOW(), NOW())`,
      [
        deviceSessionId, user.id, cleanDeviceId, cleanDeviceName, cleanAppVersion,
        tokenHash, tokenFamilyId, offlineLeaseExpiresAt, refreshExpiresAt,
      ],
    );
    await tx.execute(
      `INSERT INTO native_device_session_tokens (
         token_hash, session_id, family_id, generation, created_at
       ) VALUES ($1, $2, $3, 1, NOW())`,
      [tokenHash, deviceSessionId, tokenFamilyId],
    );
    return token;
  });

  return {
    deviceSessionId,
    token: accessToken,
    refreshToken,
    offlineLease,
    policy: {
      offlineLeaseDurationDays: OFFLINE_LEASE_DAYS,
      refreshTokenDurationDays: REFRESH_TOKEN_DAYS,
      tokenType: 'Bearer',
    },
  };
}

export async function rotateNativeDeviceSessionNeon({
  deviceId,
  refreshToken,
  serverOrigin = 'madar://server',
  executor = pgExecutor,
}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (!deviceId || !refreshToken) throw new HttpError(400, 'deviceId and refreshToken are required.');
  const cleanDeviceId = String(deviceId).trim().slice(0, 128);
  const tokenHash = hashToken(refreshToken);

  const session = await executor.queryOne(
    `SELECT s.*, u.username, u.full_name, u.role, u.active, u.deleted_at, u.locked_until
     FROM native_device_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.refresh_token_hash = $1 AND s.device_id = $2
     LIMIT 1`,
    [tokenHash, cleanDeviceId],
  );

  if (!session) {
    const usedToken = await executor.queryOne(
      'SELECT session_id, family_id FROM native_device_session_tokens WHERE token_hash = $1 LIMIT 1',
      [tokenHash],
    );
    if (usedToken) {
      await executor.execute(
        `UPDATE native_device_sessions
         SET revoked_at = NOW(), revocation_reason = 'refresh_token_reuse'
         WHERE token_family_id = $1 AND revoked_at IS NULL`,
        [usedToken.family_id],
      );
      throw new HttpError(401, 'انتهت صلاحية الجلسة لأسباب أمنية. يرجى إعادة تسجيل الدخول.');
    }
    throw new HttpError(401, 'جلسة الجهاز غير صالحة أو منتهية. يرجى إعادة تسجيل الدخول.');
  }

  if (session.revoked_at) throw new HttpError(401, 'تم إيقاف جلسة هذا الجهاز. يرجى إعادة تسجيل الدخول.');
  if (new Date(session.refresh_expires_at).getTime() <= Date.now()) {
    throw new HttpError(401, 'انتهت مدة الجلسة. يرجى إعادة تسجيل الدخول.');
  }
  if (session.deleted_at || Number(session.active) !== 1 || session.role !== 'rep') {
    await executor.execute(
      `UPDATE native_device_sessions SET revoked_at = NOW(), revocation_reason = 'user_disabled' WHERE id = $1`,
      [session.id],
    );
    throw new HttpError(403, 'حساب المندوب معطّل أو غير متاح.');
  }
  if (session.locked_until && new Date(session.locked_until).getTime() > Date.now()) {
    throw new HttpError(423, 'الحساب مقفل مؤقتاً بسبب تكرار المحاولات الخاطئة.');
  }

  const newRefreshToken = randomBytes(32).toString('hex');
  const newHash = hashToken(newRefreshToken);
  const nextGeneration = Number(session.family_generation) + 1;

  const now = Date.now();
  const offlineLeaseExpiresAt = new Date(now + OFFLINE_LEASE_DAYS * 24 * 3600 * 1000).toISOString();
  const refreshExpiresAt = new Date(now + REFRESH_TOKEN_DAYS * 24 * 3600 * 1000).toISOString();

  const user = {
    id: Number(session.user_id),
    username: session.username,
    full_name: session.full_name,
    role: session.role,
  };
  const offlineLease = issueOfflineLease(user, cleanDeviceId, serverOrigin);

  const accessToken = await withTransaction(executor, async (tx) => {
    const token = await createSessionNeon(user, tx);
    await tx.execute(
      `UPDATE native_device_sessions
       SET refresh_token_hash = $1, family_generation = $2, last_used_at = NOW(),
           offline_lease_expires_at = $3, refresh_expires_at = $4
       WHERE id = $5`,
      [newHash, nextGeneration, offlineLeaseExpiresAt, refreshExpiresAt, session.id],
    );
    await tx.execute(
      `INSERT INTO native_device_session_tokens (token_hash, session_id, family_id, generation, created_at)
       VALUES ($1, $2, $3, $4, NOW())`,
      [newHash, session.id, session.token_family_id, nextGeneration],
    );
    return token;
  });

  return {
    success: true,
    deviceSessionId: session.id,
    token: accessToken,
    refreshToken: newRefreshToken,
    offlineLease,
    policy: {
      offlineLeaseDurationDays: OFFLINE_LEASE_DAYS,
      refreshTokenDurationDays: REFRESH_TOKEN_DAYS,
      tokenType: 'Bearer',
    },
  };
}

export async function revokeDeviceSessionNeon({ deviceSessionId, userId = null, reason = 'user_logout', executor = pgExecutor }) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (!deviceSessionId) return false;
  const whereUser = userId ? ' AND user_id = $3' : '';
  const params = userId ? [reason, deviceSessionId, userId] : [reason, deviceSessionId];
  const res = await executor.execute(
    `UPDATE native_device_sessions SET revoked_at = NOW(), revocation_reason = $1
     WHERE id = $2 AND revoked_at IS NULL ${whereUser}`,
    params,
  );
  return res.rowCount > 0;
}
