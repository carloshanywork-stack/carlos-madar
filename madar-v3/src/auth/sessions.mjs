import { createHash, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { DomainError } from '../core/api-errors.mjs';

const scrypt = promisify(scryptCallback);
const APPS = new Set(['web', 'windows', 'rep-android', 'admin-android']);
const ROLE_APPS = Object.freeze({
  admin: new Set(['web', 'windows', 'rep-android', 'admin-android']),
  operations: new Set(['windows']),
  rep: new Set(['rep-android'])
});
const PASSWORD_MIN = 12;
const PASSWORD_MAX = 256;
const LOGIN_FAILURE_LIMIT = 5;
const LOGIN_FAILURE_WINDOW = '15 minutes';
const LOGIN_LOCK_DURATION = '15 minutes';
const SCRYPT = Object.freeze({ n: 16384, r: 8, p: 1, keyLength: 64, maxmem: 64 * 1024 * 1024 });
const DUMMY_PASSWORD_HASH = `scrypt$${SCRYPT.n}$${SCRYPT.r}$${SCRYPT.p}$${Buffer.alloc(16).toString('base64url')}$${Buffer.alloc(SCRYPT.keyLength).toString('base64url')}`;

function invalidCredentials() {
  return new DomainError('LOGIN_REJECTED', 401, 'بيانات الدخول أو التطبيق أو الجهاز مش معتمد.');
}

function normalizeLogin(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.normalize('NFKC').trim().toLocaleLowerCase('en');
  return normalized.length >= 1 && normalized.length <= 160 ? normalized : null;
}

function encodedPasswordParts(value) {
  if (typeof value !== 'string') return null;
  const [scheme, n, r, p, saltText, hashText, extra] = value.split('$');
  if (scheme !== 'scrypt' || extra !== undefined || Number(n) !== SCRYPT.n || Number(r) !== SCRYPT.r || Number(p) !== SCRYPT.p) return null;
  let salt;
  let expected;
  try {
    salt = Buffer.from(saltText, 'base64url');
    expected = Buffer.from(hashText, 'base64url');
  } catch {
    return null;
  }
  if (salt.length !== 16 || expected.length !== SCRYPT.keyLength) return null;
  return { salt, expected };
}

export async function hashPassword(password) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN || password.length > PASSWORD_MAX) {
    throw new DomainError('PASSWORD_POLICY', 400, `كلمة المرور لازم تكون من ${PASSWORD_MIN} لـ${PASSWORD_MAX} حرف.`);
  }
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT.keyLength, {
    N: SCRYPT.n,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem
  });
  return `scrypt$${SCRYPT.n}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

export async function verifyPassword(password, encoded) {
  if (typeof password !== 'string' || password.length > PASSWORD_MAX) return false;
  const parts = encodedPasswordParts(encoded);
  if (!parts) return false;
  const actual = await scrypt(password, parts.salt, parts.expected.length, {
    N: SCRYPT.n,
    r: SCRYPT.r,
    p: SCRYPT.p,
    maxmem: SCRYPT.maxmem
  });
  return timingSafeEqual(actual, parts.expected);
}

function validateLoginRequest(request) {
  if (!request || typeof request !== 'object') throw invalidCredentials();
  const loginKey = normalizeLogin(request?.login);
  if (!loginKey || typeof request.password !== 'string' || request.password.length === 0 || request.password.length > PASSWORD_MAX
      || !APPS.has(request.appCode)
      || typeof request.installationId !== 'string' || !/^[A-Za-z0-9._:-]{8,160}$/.test(request.installationId)
      || typeof request.platform !== 'string' || !['web', 'windows', 'android'].includes(request.platform)) {
    throw invalidCredentials();
  }
  if ((request.appCode.endsWith('android') && request.platform !== 'android')
      || (request.appCode === 'windows' && request.platform !== 'windows')
      || (request.appCode === 'web' && request.platform !== 'web')) {
    throw invalidCredentials();
  }
  return { loginKey, password: request.password };
}

async function loadAccount(db, loginKey) {
  const result = await db.query(`
    SELECT u.id, u.password_hash, u.status AS user_status,
           e.id AS employee_id, e.status AS employee_status
    FROM users u
    LEFT JOIN employees e ON e.id=u.employee_id
    WHERE u.login_key=$1 AND u.deleted_at IS NULL
  `, [loginKey]);
  return result.rows[0] ?? null;
}

function hashLoginKey(loginKey) {
  return createHash('sha256').update(loginKey).digest('hex');
}

async function cleanupExpiredLoginAttempts(db) {
  await db.query(`
    DELETE FROM auth_login_attempts
    WHERE updated_at <= NOW() - $1::interval
      AND (locked_until IS NULL OR locked_until <= NOW())
  `, [LOGIN_FAILURE_WINDOW]);
}

async function isLoginRateLimited(db, loginKeyHash) {
  const result = await db.query(`
    SELECT locked_until > NOW() AS locked
    FROM auth_login_attempts
    WHERE login_key_hash=$1
  `, [loginKeyHash]);
  return result.rows[0]?.locked === true;
}

async function recordFailedLogin(db, loginKeyHash) {
  await db.query(`
    INSERT INTO auth_login_attempts
      (login_key_hash, failure_count, window_started_at, locked_until, updated_at)
    VALUES ($1, 1, NOW(), NULL, NOW())
    ON CONFLICT (login_key_hash) DO UPDATE SET
      failure_count = CASE
        WHEN auth_login_attempts.window_started_at <= NOW() - $2::interval THEN 1
        ELSE auth_login_attempts.failure_count + 1
      END,
      window_started_at = CASE
        WHEN auth_login_attempts.window_started_at <= NOW() - $2::interval THEN NOW()
        ELSE auth_login_attempts.window_started_at
      END,
      locked_until = CASE
        WHEN auth_login_attempts.window_started_at <= NOW() - $2::interval THEN NULL
        WHEN auth_login_attempts.failure_count + 1 >= $3 THEN NOW() + $4::interval
        ELSE auth_login_attempts.locked_until
      END,
      updated_at = NOW()
  `, [loginKeyHash, LOGIN_FAILURE_WINDOW, LOGIN_FAILURE_LIMIT, LOGIN_LOCK_DURATION]);
}

async function clearFailedLogin(db, loginKeyHash) {
  await db.query('DELETE FROM auth_login_attempts WHERE login_key_hash=$1', [loginKeyHash]);
}

async function resolveActiveRole(db, userId, appCode) {
  const result = await db.query(`
    SELECT r.code AS role_code, p.code AS permission_code
    FROM user_roles ur
    JOIN roles r ON r.id=ur.role_id
    LEFT JOIN role_permissions rp ON rp.role_id=r.id
    LEFT JOIN permissions p ON p.id=rp.permission_id
    WHERE ur.user_id=$1 AND ur.app_code=$2 AND ur.valid_from<=NOW()
      AND ur.revoked_at IS NULL
    ORDER BY r.code, p.code
  `, [userId, appCode]);
  const roles = [...new Set(result.rows.map((row) => row.role_code))];
  if (roles.length !== 1 || !ROLE_APPS[roles[0]]?.has(appCode)) return null;
  const permissionCodes = [...new Set(result.rows.map((row) => row.permission_code).filter(Boolean))];
  return { role: roles[0], permissionCodes };
}

async function appEnabled(db, userId, appCode) {
  const result = await db.query('SELECT enabled FROM app_access WHERE user_id=$1 AND app_code=$2', [userId, appCode]);
  return result.rows[0]?.enabled === true;
}

async function findOrRequestDevice(db, account, request) {
  const found = await db.query(`
    SELECT id, owner_user_id, status, platform
    FROM devices WHERE app_code=$1 AND installation_id=$2
    FOR UPDATE
  `, [request.appCode, request.installationId]);
  if (found.rows.length > 0) {
    const device = found.rows[0];
    if (device.owner_user_id !== account.id || device.platform !== request.platform) throw invalidCredentials();
    return { id: device.id, status: device.status, created: false };
  }

  const id = randomUUID();
  await db.query(`
    INSERT INTO devices (id, owner_user_id, app_code, platform, installation_id, status, created_at)
    VALUES ($1, $2, $3, $4, $5, 'pending', NOW())
  `, [id, account.id, request.appCode, request.platform, request.installationId]);
  return { id, status: 'pending', created: true };
}

export async function createSession(db, input, { sessionHours = 8 } = {}) {
  const request = validateLoginRequest(input);
  if (!Number.isSafeInteger(sessionHours) || sessionHours < 1 || sessionHours > 24) {
    throw new TypeError('sessionHours must be between 1 and 24');
  }
  const loginKeyHash = hashLoginKey(request.loginKey);
  await cleanupExpiredLoginAttempts(db);
  const rateLimited = await isLoginRateLimited(db, loginKeyHash);
  const account = await loadAccount(db, request.loginKey);
  const passwordValid = await verifyPassword(request.password, account?.password_hash ?? DUMMY_PASSWORD_HASH);
  if (rateLimited) throw invalidCredentials();
  if (!account || !passwordValid || account.user_status !== 'active' || (account.employee_id && account.employee_status !== 'active')
      || !(await appEnabled(db, account.id, input.appCode))) {
    await recordFailedLogin(db, loginKeyHash);
    throw invalidCredentials();
  }
  const authorization = await resolveActiveRole(db, account.id, input.appCode);
  if (!authorization) {
    await recordFailedLogin(db, loginKeyHash);
    throw invalidCredentials();
  }

  try {
    return await db.transaction(async (tx) => {
    const currentAccountResult = await tx.query(`
      SELECT u.id, u.password_hash, u.status AS user_status, u.deleted_at, e.id AS employee_id
      FROM users u LEFT JOIN employees e ON e.id=u.employee_id
      WHERE u.id=$1 FOR UPDATE OF u
    `, [account.id]);
    const currentAccount = currentAccountResult.rows[0];
    if (!currentAccount || currentAccount.deleted_at !== null || currentAccount.password_hash !== account.password_hash || currentAccount.user_status !== 'active') {
      throw invalidCredentials();
    }
    if (currentAccount.employee_id) {
      const employee = await tx.query('SELECT status FROM employees WHERE id=$1 FOR UPDATE', [currentAccount.employee_id]);
      if (employee.rows[0]?.status !== 'active') throw invalidCredentials();
    }
    if (!(await appEnabled(tx, account.id, input.appCode))) throw invalidCredentials();
    const currentAuthorization = await resolveActiveRole(tx, account.id, input.appCode);
    if (!currentAuthorization || currentAuthorization.role !== authorization.role) throw invalidCredentials();
    const device = await findOrRequestDevice(tx, account, input);
    if (device.status === 'pending') {
      if (device.created) {
        await tx.query(`
          INSERT INTO audit_log (id, actor_id, device_id, action, entity_type, entity_id, occurred_at, after_data)
          VALUES ($1, $2, $3, 'auth.device_request', 'device', $3, NOW(), $4::jsonb)
        `, [randomUUID(), account.id, device.id, JSON.stringify({ appCode: input.appCode, status: 'pending' })]);
      }
      await clearFailedLogin(tx, loginKeyHash);
      return Object.freeze({ status: 'device_pending', deviceId: device.id });
    }
    if (device.status !== 'approved') throw invalidCredentials();
    if (input.appCode === 'rep-android') {
      const activeRepDevices = await tx.query(`
        SELECT COUNT(*)::int AS count FROM devices
        WHERE owner_user_id=$1 AND app_code='rep-android' AND status='approved'
      `, [account.id]);
      if (activeRepDevices.rows[0].count > 1) throw invalidCredentials();
    }
    const sessionId = randomUUID();
    const accessToken = randomBytes(32).toString('base64url');
    const tokenHash = createHash('sha256').update(accessToken).digest('hex');
    await tx.query(`
      INSERT INTO sessions (id, user_id, device_id, token_hash, issued_at, expires_at)
      VALUES ($1, $2, $3, $4, NOW(), NOW() + ($5::text || ' hours')::interval)
    `, [sessionId, account.id, device.id, tokenHash, sessionHours]);
    await tx.query('UPDATE users SET last_login_at=NOW(), updated_at=NOW() WHERE id=$1', [account.id]);
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, device_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1, $2, $3, 'auth.login', 'session', $4, NOW(), $5::jsonb)
    `, [randomUUID(), account.id, device.id, null, JSON.stringify({ appCode: input.appCode, sessionIssued: true })]);
    await clearFailedLogin(tx, loginKeyHash);
    return Object.freeze({ status: 'authenticated', accessToken, userId: account.id, deviceId: device.id, appCode: input.appCode });
    });
  } catch (error) {
    if (error instanceof DomainError && error.code === 'LOGIN_REJECTED') {
      await recordFailedLogin(db, loginKeyHash);
    }
    throw error;
  }
}

export async function resolveSession(db, sessionId) {
  if (typeof sessionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)) return null;
  const result = await db.query(`
    SELECT s.id AS session_id, s.user_id, s.device_id, d.app_code,
           u.status AS user_status, d.status AS device_status,
           aa.enabled AS app_enabled, e.id AS employee_id, e.status AS employee_status,
           r.code AS role_code, p.code AS permission_code
    FROM sessions s
    JOIN users u ON u.id=s.user_id
    JOIN devices d ON d.id=s.device_id AND d.owner_user_id=u.id
    JOIN app_access aa ON aa.user_id=u.id AND aa.app_code=d.app_code
    LEFT JOIN employees e ON e.id=u.employee_id
    LEFT JOIN user_roles ur ON ur.user_id=u.id AND ur.app_code=d.app_code
      AND ur.valid_from<=NOW() AND ur.revoked_at IS NULL
    LEFT JOIN roles r ON r.id=ur.role_id
    LEFT JOIN role_permissions rp ON rp.role_id=r.id
    LEFT JOIN permissions p ON p.id=rp.permission_id
    WHERE s.id=$1 AND s.revoked_at IS NULL AND s.expires_at>NOW()
  `, [sessionId]);
  const rows = result.rows;
  if (!rows.length) return null;
  const first = rows[0];
  if (first.user_status !== 'active' || first.device_status !== 'approved' || first.app_enabled !== true
      || (first.employee_id && first.employee_status !== 'active')) return null;
  const roles = [...new Set(rows.map((row) => row.role_code).filter(Boolean))];
  if (roles.length !== 1 || !ROLE_APPS[roles[0]]?.has(first.app_code)) return null;
  const permissionCodes = [...new Set(rows.map((row) => row.permission_code).filter(Boolean))];
  return Object.freeze({
    sessionId: first.session_id,
    userId: first.user_id,
    employeeId: first.employee_id,
    deviceId: first.device_id,
    appCode: first.app_code,
    role: roles[0],
    permissionCodes,
    online: first.app_code === 'admin-android'
  });
}

export async function resolveBearerPrincipal(db, request) {
  const header = request?.headers?.authorization;
  if (typeof header !== 'string' || !/^Bearer [A-Za-z0-9_-]{43}$/.test(header)) return null;
  const tokenHash = createHash('sha256').update(header.slice(7)).digest('hex');
  const result = await db.query('SELECT id FROM sessions WHERE token_hash=$1', [tokenHash]);
  if (!result.rows[0]) return null;
  return resolveSession(db, result.rows[0].id);
}

export async function revokeCurrentSession(db, principal) {
  if (!principal || typeof principal.sessionId !== 'string' || typeof principal.userId !== 'string') {
    throw invalidCredentials();
  }
  return db.transaction(async (tx) => {
    const result = await tx.query(`
      UPDATE sessions SET revoked_at=NOW()
      WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL
      RETURNING device_id
    `, [principal.sessionId, principal.userId]);
    if (result.rows.length !== 1) throw invalidCredentials();
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, device_id, action, entity_type, occurred_at, after_data)
      VALUES ($1, $2, $3, 'auth.logout', 'session', NOW(), $4::jsonb)
    `, [randomUUID(), principal.userId, principal.deviceId, JSON.stringify({ sessionRevoked: true })]);
    return Object.freeze({ status: 'revoked' });
  });
}

export function createAuthServices(db) {
  return Object.freeze({
    createSession: (request) => createSession(db, request),
    resolvePrincipal: (request) => resolveBearerPrincipal(db, request),
    revokeSession: (principal) => revokeCurrentSession(db, principal)
  });
}

