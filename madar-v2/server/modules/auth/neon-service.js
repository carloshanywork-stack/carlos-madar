import { createHash, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env.js';
import { execute, pgTransaction, queryOne } from '../../database/neon-connection.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { HttpError, allowOnlyKeys, requireObject, requireText } from '../http.js';
import { recordAuditAsync } from '../audit.js';
import { syncEmployeeForUserNeon } from '../employees/user-sync.js';

const sessionLifetimeSeconds = 7 * 24 * 60 * 60;
const failedLoginLimit = 5;
const accountLockoutMs = 15 * 60 * 1000;
const dummyPasswordHash = bcrypt.hashSync('MADAR-invalid-login-timing-only', 12);

function publicUser(row) {
  const user = {
    id: Number(row.id),
    username: row.username,
    fullName: row.full_name,
    role: row.role,
  };
  if (row.role !== 'rep') return user;

  let assignedRegions = [];
  try {
    const parsed = JSON.parse(row.assigned_regions_json ?? '[]');
    if (Array.isArray(parsed)) assignedRegions = parsed.filter((region) => typeof region === 'string');
  } catch {
    assignedRegions = [];
  }

  let lastLocation = null;
  try {
    const parsed = row.last_location_json ? JSON.parse(row.last_location_json) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && Number.isFinite(parsed.latitude) && Number.isFinite(parsed.longitude)) {
      lastLocation = {
        latitude: parsed.latitude,
        longitude: parsed.longitude,
        accuracy: Number.isFinite(parsed.accuracy) ? parsed.accuracy : null,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      };
    }
  } catch {
    lastLocation = null;
  }

  return {
    ...user,
    assignedRegions,
    isOnline: Boolean(row.is_online),
    lastLocation,
  };
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function readPassword(value, { setup = false } = {}) {
  if (typeof value !== 'string' || value.length < (setup ? 8 : 1) || value.length > 1024) {
    throw new HttpError(400, setup
      ? 'يجب أن تتكون كلمة مرور مدير النظام من 8 خانات على الأقل.'
      : 'Username and password are required.');
  }
  if (Buffer.byteLength(value, 'utf8') > 72) {
    throw new HttpError(400, 'يجب ألا تتجاوز كلمة المرور 72 بايتاً بترميز UTF-8.');
  }
  return value;
}

export function getTokenFromRequest(req) {
  const authorization = req.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  if (match?.[1]) return match[1];

  const cookieHeader = req.headers.cookie ?? '';
  for (const part of cookieHeader.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0 || part.slice(0, separator).trim() !== env.authCookieName) continue;
    try {
      return decodeURIComponent(part.slice(separator + 1).trim());
    } catch {
      return null;
    }
  }
  return null;
}

export async function isSetupRequiredNeon() {
  await ensureNeonSchema();
  const row = await queryOne('SELECT COUNT(*)::int AS count FROM users WHERE deleted_at IS NULL');
  return Number(row?.count ?? 0) === 0;
}

export async function createFirstAdminNeon(input) {
  await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['username', 'fullName', 'password']);
  const username = requireText(body.username, 'Username', { minLength: 3, maxLength: 64 });
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(username)) {
    throw new HttpError(400, 'Username may contain letters, numbers, dots, underscores, and hyphens.');
  }
  const fullName = requireText(body.fullName, 'Full name', { minLength: 2, maxLength: 120 });
  const password = readPassword(body.password, { setup: true });

  if (!(await isSetupRequiredNeon())) {
    throw new HttpError(409, 'Administrator setup has already been completed.');
  }

  const passwordHash = await bcrypt.hash(password, 12);
  try {
    return await pgTransaction(async (tx) => {
      const countRow = await tx.queryOne('SELECT COUNT(*)::int AS count FROM users WHERE deleted_at IS NULL');
      if (Number(countRow?.count ?? 0) > 0) {
        throw new HttpError(409, 'Administrator setup has already been completed.');
      }
      const created = await tx.queryOne(
        `INSERT INTO users (username, password_hash, full_name, role)
         VALUES ($1, $2, $3, 'admin')
         RETURNING id, full_name, role, active, deleted_at, created_at`,
        [username, passwordHash, fullName],
      );
      await syncEmployeeForUserNeon(tx, created, { audit: true });
      const userRow = await tx.queryOne(
        'SELECT id, username, full_name, role FROM users WHERE id = $1',
        [created.id],
      );
      return publicUser(userRow);
    });
  } catch (error) {
    if (error.code === '23505') {
      throw new HttpError(409, 'That username is already in use.');
    }
    throw error;
  }
}

export async function createSessionNeon(user, txOverride = null) {
  await ensureNeonSchema();
  const token = jwt.sign(
    { sub: String(user.id) },
    env.jwtSecret,
    { algorithm: 'HS256', expiresIn: sessionLifetimeSeconds, jwtid: randomUUID() },
  );
  const decoded = jwt.decode(token);
  const expiresAt = new Date(decoded.exp * 1000).toISOString();

  const runInTx = async (tx) => {
    await tx.execute('DELETE FROM sessions WHERE expires_at <= NOW()');
    await tx.execute(
      `INSERT INTO sessions (token_hash, user_id, expires_at)
       VALUES ($1, $2, $3)`,
      [hashToken(token), user.id, expiresAt],
    );
    if (user.role === 'rep') {
      await tx.execute(
        "UPDATE users SET is_online = 1 WHERE id = $1 AND role = 'rep' AND active = 1 AND deleted_at IS NULL",
        [user.id],
      );
    }
    await recordAuditAsync({
      tx,
      actorId: user.id,
      action: 'login',
      entityType: 'user',
      entityId: user.id,
      newValues: { username: user.username, role: user.role },
    });
  };

  if (txOverride) {
    await runInTx(txOverride);
  } else {
    await pgTransaction(runInTx);
  }
  return token;
}

async function finishAuthenticationNeon(userId, passwordMatches, allowedRoles) {
  return pgTransaction(async (tx) => {
    const account = await tx.queryOne(
      `SELECT id, username, password_hash, full_name, role, active, deleted_at,
        failed_login_attempts, locked_until, assigned_regions_json, is_online, last_location_json
       FROM users WHERE id = $1`,
      [userId],
    );
    if (!account) return null;

    const now = Date.now();
    const lockUntil = account.locked_until ? new Date(account.locked_until).getTime() : NaN;
    if (Number.isFinite(lockUntil) && lockUntil > now) return null;

    let failedAttempts = Number(account.failed_login_attempts) || 0;
    if (account.locked_until && (!Number.isFinite(lockUntil) || lockUntil <= now)) {
      failedAttempts = 0;
      await tx.execute('UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1', [userId]);
    }

    if (!passwordMatches) {
      failedAttempts += 1;
      const lockedUntil = failedAttempts >= failedLoginLimit ? new Date(now + accountLockoutMs).toISOString() : null;
      await tx.execute(
        'UPDATE users SET failed_login_attempts = $1, locked_until = $2 WHERE id = $3',
        [failedAttempts, lockedUntil, userId],
      );
      return null;
    }

    await tx.execute('UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = $1', [userId]);
    const roleAllowed = allowedRoles === null || allowedRoles.includes(account.role);
    if (Number(account.active) !== 1 || account.deleted_at || !roleAllowed) {
      return account.role === 'rep' && (Number(account.active) !== 1 || account.deleted_at)
        ? { disabled: true }
        : null;
    }

    const user = {
      id: Number(account.id),
      username: account.username,
      password_hash: account.password_hash,
      full_name: account.full_name,
      role: account.role,
      assigned_regions_json: account.assigned_regions_json,
      is_online: account.is_online,
      last_location_json: account.last_location_json,
    };
    const token = await createSessionNeon(user, tx);
    const refreshed = account.role === 'rep'
      ? await tx.queryOne(
        `SELECT id, username, full_name, role, assigned_regions_json, is_online, last_location_json
         FROM users WHERE id = $1`,
        [userId],
      )
      : user;
    return { user: publicUser(refreshed), token };
  });
}

export async function authenticateUserNeon(username, password, { allowedRoles } = {}) {
  await ensureNeonSchema();
  if (typeof username !== 'string' || !username.trim() || username.length > 64) return null;
  if (typeof password !== 'string' || !password || password.length > 1024
      || Buffer.byteLength(password, 'utf8') > 72) return null;

  const roles = allowedRoles === undefined ? null : [...new Set(allowedRoles)];
  const params = [username.trim()];
  let roleClause = '';
  if (roles !== null) {
    const placeholders = roles.map((_, i) => `$${i + 2}`).join(', ');
    roleClause = `AND role IN (${placeholders})`;
    params.push(...roles);
  }

  const accountStateClause = roles?.includes('rep')
    ? "AND ((active = 1 AND deleted_at IS NULL) OR role = 'rep')"
    : 'AND active = 1 AND deleted_at IS NULL';

  const row = await queryOne(
    `SELECT id, username, password_hash, full_name, role,
       assigned_regions_json, is_online, last_location_json, failed_login_attempts, locked_until
     FROM users
     WHERE lower(username) = lower($1) ${accountStateClause}
       ${roleClause}
     LIMIT 1`,
    params,
  );
  const locked = row?.locked_until && new Date(row.locked_until).getTime() > Date.now();
  const passwordMatches = await bcrypt.compare(password, row && !locked ? row.password_hash : dummyPasswordHash);
  if (!row) return null;
  return finishAuthenticationNeon(row.id, passwordMatches, roles);
}

export async function authenticateRepUserNeon(username, password) {
  await ensureNeonSchema();
  if (typeof username !== 'string' || !username.trim() || username.length > 64) return null;
  if (typeof password !== 'string' || !password || password.length > 1024
      || Buffer.byteLength(password, 'utf8') > 72) return null;

  const row = await queryOne(
    `SELECT id, username, password_hash, full_name, role, active,
       assigned_regions_json, is_online, last_location_json, failed_login_attempts, locked_until
     FROM users
     WHERE lower(username) = lower($1) AND role = 'rep' AND deleted_at IS NULL
     LIMIT 1`,
    [username.trim()],
  );
  const locked = row?.locked_until && new Date(row.locked_until).getTime() > Date.now();
  const passwordMatches = await bcrypt.compare(password, row && !locked ? row.password_hash : dummyPasswordHash);
  if (!row) return null;
  return finishAuthenticationNeon(row.id, passwordMatches, ['rep']);
}

export async function verifyTokenNeon(token) {
  await ensureNeonSchema();
  if (!token || typeof token !== 'string' || token.length > 8192) return null;
  let claims;
  try {
    claims = jwt.verify(token, env.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    return null;
  }
  const userId = Number(claims.sub);
  if (!Number.isSafeInteger(userId) || userId < 1) return null;

  const row = await queryOne(
    `SELECT u.id, u.username, u.full_name, u.role,
       u.assigned_regions_json, u.is_online, u.last_location_json
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.user_id = $2
       AND s.revoked_at IS NULL
       AND s.expires_at > NOW()
       AND u.active = 1 AND u.deleted_at IS NULL
     LIMIT 1`,
    [hashToken(token), userId],
  );
  return row ? publicUser(row) : null;
}

export async function getSessionUserFromRequestNeon(req) {
  return verifyTokenNeon(getTokenFromRequest(req));
}

export async function getRepSessionStateFromRequestNeon(req) {
  await ensureNeonSchema();
  const token = getTokenFromRequest(req);
  if (!token || typeof token !== 'string' || token.length > 8192) return null;
  let claims;
  try {
    claims = jwt.verify(token, env.jwtSecret, { algorithms: ['HS256'] });
  } catch {
    return null;
  }
  const userId = Number(claims.sub);
  if (!Number.isSafeInteger(userId) || userId < 1) return null;

  const row = await queryOne(
    `SELECT u.id, u.username, u.full_name, u.role, u.active, u.deleted_at,
       u.assigned_regions_json, u.is_online, u.last_location_json,
       s.revoked_at
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.user_id = $2
       AND s.expires_at > NOW()
     LIMIT 1`,
    [hashToken(token), userId],
  );
  if (!row) return null;
  return {
    user: publicUser(row),
    role: row.role,
    active: Number(row.active),
    deletedAt: row.deleted_at,
    revokedAt: row.revoked_at,
  };
}

export async function isDisabledRepSessionFromRequestNeon(req) {
  const session = await getRepSessionStateFromRequestNeon(req);
  return Boolean(session?.role === 'rep' && (session.active !== 1 || session.deletedAt));
}

export async function revokeSessionNeon(token) {
  await ensureNeonSchema();
  if (!token || typeof token !== 'string' || token.length > 8192) return;
  await execute(
    `UPDATE sessions SET revoked_at = NOW()
     WHERE token_hash = $1 AND revoked_at IS NULL`,
    [hashToken(token)],
  );
}

export async function refreshRepPresenceNeon(userId) {
  await ensureNeonSchema();
  await execute(
    `UPDATE users
     SET is_online = CASE WHEN active = 1 AND deleted_at IS NULL AND EXISTS (
       SELECT 1 FROM sessions
       WHERE sessions.user_id = users.id
         AND sessions.revoked_at IS NULL
         AND sessions.expires_at > NOW()
     ) THEN 1 ELSE 0 END
     WHERE id = $1 AND role = 'rep'`,
    [userId],
  );
}
