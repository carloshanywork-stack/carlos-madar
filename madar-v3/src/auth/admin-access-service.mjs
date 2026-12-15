import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/api-errors.mjs';
import { hashPassword } from './sessions.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLE_APPS = Object.freeze({
  admin: Object.freeze(['web', 'windows', 'rep-android', 'admin-android']),
  operations: Object.freeze(['windows']),
  rep: Object.freeze(['rep-android'])
});
const ROLE_LABELS = Object.freeze({ admin: 'أدمن', operations: 'الورشة', rep: 'مندوب' });

function requireAdmin(principal, permission) {
  if (principal?.role !== 'admin' || principal.appCode !== 'web'
      || !Array.isArray(principal.permissionCodes) || !principal.permissionCodes.includes(permission)) {
    throw new DomainError('FORBIDDEN', 403, 'إدارة الحسابات والأجهزة متاحة للأدمن المخوّل فقط.');
  }
}

function validatePage(filters, allowed, code, message) {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)
      || Object.keys(filters).some((key) => !allowed.has(key))) {
    throw new DomainError(code, 400, message);
  }
  const limit = filters.limit ?? 25;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100
      || (filters.cursor !== undefined && !UUID_RE.test(filters.cursor))) {
    throw new DomainError(code, 400, message);
  }
  return { limit, cursor: filters.cursor ?? null };
}

function asArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  }
  return [];
}

export async function listAdminUsers(db, principal, filters = {}) {
  requireAdmin(principal, 'users.manage');
  const code = 'INVALID_ADMIN_USERS_FILTER';
  const message = 'فلتر الحسابات غير صالح.';
  const { limit, cursor } = validatePage(filters, new Set(['cursor', 'limit', 'status', 'role', 'search']), code, message);
  const statuses = new Set(['active', 'locked', 'disabled']);
  const roles = new Set(['admin', 'operations', 'rep']);
  if ((filters.status !== undefined && !statuses.has(filters.status))
      || (filters.role !== undefined && !roles.has(filters.role))
      || (filters.search !== undefined && (typeof filters.search !== 'string' || !filters.search.trim()
        || filters.search.trim().length > 120 || /[\u0000-\u001f\u007f]/.test(filters.search)))) {
    throw new DomainError(code, 400, message);
  }
  const status = filters.status ?? null;
  const role = filters.role ?? null;
  const search = filters.search === undefined ? null : filters.search.normalize('NFKC').trim();
  const result = await db.query(`
    WITH page AS (
      SELECT u.id, u.employee_id, u.login, u.status, u.last_login_at, u.created_at, u.version
      FROM users u
      WHERE u.deleted_at IS NULL
        AND ($1::uuid IS NULL OR u.id > $1)
        AND ($2::text IS NULL OR u.status=$2)
        AND ($3::text IS NULL OR EXISTS (
          SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id
          WHERE ur.user_id=u.id AND ur.revoked_at IS NULL AND ur.valid_from<=NOW() AND r.code=$3
        ))
        AND ($4::text IS NULL OR u.login ILIKE '%' || $4 || '%')
      ORDER BY u.id LIMIT $5
    )
    SELECT p.id, p.employee_id, p.login, p.status, p.last_login_at, p.created_at, p.version,
           e.employee_code, e.full_name AS employee_name,
           COALESCE((
             SELECT json_agg(json_build_object('role', r.code, 'appCode', ur.app_code) ORDER BY r.code, ur.app_code)
             FROM user_roles ur JOIN roles r ON r.id=ur.role_id
             WHERE ur.user_id=p.id AND ur.revoked_at IS NULL AND ur.valid_from<=NOW()
           ), '[]'::json) AS assignments,
           COALESCE((SELECT json_agg(aa.app_code ORDER BY aa.app_code)
                     FROM app_access aa WHERE aa.user_id=p.id AND aa.enabled=TRUE), '[]'::json) AS apps
    FROM page p LEFT JOIN employees e ON e.id=p.employee_id ORDER BY p.id
  `, [cursor, status, role, search, limit + 1]);
  const hasMore = result.rows.length > limit;
  const users = result.rows.slice(0, limit).map((row) => {
    const assignments = asArray(row.assignments);
    return Object.freeze({
      id: row.id, employeeId: row.employee_id, employeeCode: row.employee_code ?? null,
      employeeName: row.employee_name ?? null, login: row.login, status: row.status,
      lastLoginAt: row.last_login_at, createdAt: row.created_at, version: row.version,
      roleLabel: [...new Set(assignments.map((item) => ROLE_LABELS[item.role] ?? item.role))],
      assignments, apps: asArray(row.apps)
    });
  });
  return Object.freeze({ users, hasMore, nextCursor: hasMore ? users.at(-1)?.id ?? null : null });
}

function validateCreateInput(input) {
  const allowed = new Set(['login', 'password', 'passwordConfirmation', 'role', 'employeeId']);
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !allowed.has(key))
      || typeof input.login !== 'string' || typeof input.password !== 'string'
      || typeof input.passwordConfirmation !== 'string' || typeof input.role !== 'string') {
    throw new DomainError('INVALID_ADMIN_USER', 400, 'بيانات الحساب مش صالحة.');
  }
  const login = input.login.normalize('NFKC').trim();
  const role = input.role;
  const employeeId = input.employeeId === '' || input.employeeId === undefined ? null : input.employeeId;
  if (!login || login.length > 160 || /[\u0000-\u001f\u007f]/.test(login)
      || input.password.length < 12 || input.password.length > 256 || input.password !== input.passwordConfirmation
      || !Object.hasOwn(ROLE_APPS, role)
      || (employeeId !== null && (typeof employeeId !== 'string' || !UUID_RE.test(employeeId)))
      || (role !== 'admin' && !employeeId)) {
    throw new DomainError('INVALID_ADMIN_USER', 400, 'بيانات الحساب مش صالحة.');
  }
  return { login, loginKey: login.toLocaleLowerCase('en'), password: input.password, role, employeeId };
}

export async function createAdminUser(db, principal, input) {
  requireAdmin(principal, 'users.manage');
  const details = validateCreateInput(input);
  const passwordHash = await hashPassword(details.password);
  const userId = randomUUID();
  return db.transaction(async (tx) => {
    if (details.employeeId) {
      const employee = await tx.query(`
        SELECT id FROM employees WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR UPDATE
      `, [details.employeeId]);
      if (employee.rows.length !== 1) throw new DomainError('EMPLOYEE_NOT_AVAILABLE', 409, 'الموظف المرتبط بالحساب غير متاح.');
    }
    const role = await tx.query('SELECT id FROM roles WHERE code=$1', [details.role]);
    if (role.rows.length !== 1) throw new DomainError('ROLE_NOT_AVAILABLE', 503, 'الدور المطلوب مش مهيأ في قاعدة V3.');
    try {
      await tx.query(`
        INSERT INTO users (id, employee_id, login, login_key, password_hash, status, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, 'active', NOW(), NOW())
      `, [userId, details.employeeId, details.login, details.loginKey, passwordHash]);
    } catch (error) {
      if (error?.code === '23505') throw new DomainError('ADMIN_USER_CONFLICT', 409, 'اسم الدخول أو ربط الموظف مستخدم بالفعل.');
      throw error;
    }
    const apps = ROLE_APPS[details.role];
    for (const appCode of apps) {
      await tx.query(`
        INSERT INTO user_roles (user_id, role_id, app_code, valid_from, granted_by)
        VALUES ($1, $2, $3, NOW(), $4)
      `, [userId, role.rows[0].id, appCode, principal.userId]);
      await tx.query(`
        INSERT INTO app_access (user_id, app_code, enabled, changed_by, changed_at)
        VALUES ($1, $2, TRUE, $3, NOW())
      `, [userId, appCode, principal.userId]);
    }
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, device_id, action, entity_type, entity_id, occurred_at, after_data)
      VALUES ($1, $2, $3, 'admin.user.created', 'user', $4, NOW(), $5::jsonb)
    `, [randomUUID(), principal.userId, principal.deviceId ?? null, userId,
      JSON.stringify({ role: details.role, employeeId: details.employeeId, apps })]);
    return Object.freeze({ status: 'created', userId });
  });
}

export async function changeAdminUserStatus(db, principal, userId, input) {
  requireAdmin(principal, 'users.manage');
  if (!UUID_RE.test(userId) || !input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some((key) => !['status', 'reason', 'baseVersion'].includes(key))
      || !['active', 'disabled'].includes(input.status)
      || typeof input.reason !== 'string' || input.reason.trim().length < 3 || input.reason.length > 500
      || !Number.isSafeInteger(input.baseVersion) || input.baseVersion < 1) {
    throw new DomainError('INVALID_ADMIN_USER_STATUS', 400, 'تغيير حالة الحساب محتاج حالة وسبب ونسخة صالحة.');
  }
  return db.transaction(async (tx) => {
    const target = await tx.query(`
      SELECT id, status, version FROM users WHERE id=$1 AND deleted_at IS NULL FOR UPDATE
    `, [userId]);
    const user = target.rows[0];
    if (!user) throw new DomainError('ADMIN_USER_NOT_FOUND', 404, 'الحساب المطلوب مش موجود.');
    if (user.id === principal.userId && input.status !== 'active') {
      throw new DomainError('CANNOT_DISABLE_SELF', 409, 'ماينفعش توقف الحساب اللي فاتح الجلسة دي.');
    }
    if (user.version !== input.baseVersion) throw new DomainError('ADMIN_USER_CHANGED', 409, 'بيانات الحساب اتغيرت؛ حدّث القائمة قبل القرار.');
    if (user.status === input.status) return Object.freeze({ status: 'unchanged', version: user.version });
    if (input.status === 'disabled') {
      const targetIsAdmin = await tx.query(`
        SELECT 1 FROM user_roles ur JOIN roles r ON r.id=ur.role_id
        WHERE ur.user_id=$1 AND ur.revoked_at IS NULL AND ur.valid_from<=NOW() AND r.code='admin' LIMIT 1
      `, [user.id]);
      if (targetIsAdmin.rows.length) {
        const otherAdmins = await tx.query(`
          SELECT COUNT(DISTINCT u.id)::int AS count
          FROM users u JOIN user_roles ur ON ur.user_id=u.id AND ur.revoked_at IS NULL AND ur.valid_from<=NOW()
          JOIN roles r ON r.id=ur.role_id AND r.code='admin'
          WHERE u.status='active' AND u.deleted_at IS NULL AND u.id<>$1
        `, [user.id]);
        if (Number(otherAdmins.rows[0].count) === 0) throw new DomainError('LAST_ADMIN_ACCOUNT', 409, 'ماينفعش توقف آخر حساب أدمن نشط.');
      }
    }
    const updated = await tx.query(`
      UPDATE users SET status=$2, version=version+1, updated_at=NOW()
      WHERE id=$1 AND version=$3 RETURNING version
    `, [user.id, input.status, input.baseVersion]);
    if (updated.rows.length !== 1) throw new DomainError('ADMIN_USER_CHANGED', 409, 'بيانات الحساب اتغيرت؛ حدّث القائمة قبل القرار.');
    if (input.status === 'disabled') {
      await tx.query('UPDATE sessions SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL', [user.id]);
      await tx.query('UPDATE offline_leases SET revoked_at=NOW() WHERE user_id=$1 AND revoked_at IS NULL', [user.id]);
    }
    await tx.query(`
      INSERT INTO audit_log (id, actor_id, device_id, action, entity_type, entity_id, occurred_at, before_data, after_data)
      VALUES ($1, $2, $3, 'admin.user.status_changed', 'user', $4, NOW(), $5::jsonb, $6::jsonb)
    `, [randomUUID(), principal.userId, principal.deviceId ?? null, user.id,
      JSON.stringify({ status: user.status, version: user.version }),
      JSON.stringify({ status: input.status, version: updated.rows[0].version, reason: input.reason.trim() })]);
    return Object.freeze({ status: 'changed', version: updated.rows[0].version });
  });
}

export async function listAdminDevices(db, principal, filters = {}) {
  requireAdmin(principal, 'devices.manage');
  const code = 'INVALID_ADMIN_DEVICES_FILTER';
  const message = 'فلتر الأجهزة غير صالح.';
  const { limit, cursor } = validatePage(filters, new Set(['cursor', 'limit', 'status', 'appCode']), code, message);
  const statuses = new Set(['pending', 'approved', 'revoked', 'blocked']);
  const apps = new Set(['web', 'windows', 'rep-android', 'admin-android']);
  if ((filters.status !== undefined && !statuses.has(filters.status))
      || (filters.appCode !== undefined && !apps.has(filters.appCode))) {
    throw new DomainError(code, 400, message);
  }
  const result = await db.query(`
    SELECT d.id, d.owner_user_id, u.login, d.app_code, d.platform, d.status,
           d.version, d.created_at, d.approved_at, d.revoked_at
    FROM devices d JOIN users u ON u.id=d.owner_user_id
    WHERE ($1::uuid IS NULL OR d.id > $1)
      AND ($2::text IS NULL OR d.status=$2)
      AND ($3::text IS NULL OR d.app_code=$3)
    ORDER BY d.id LIMIT $4
  `, [cursor, filters.status ?? null, filters.appCode ?? null, limit + 1]);
  const hasMore = result.rows.length > limit;
  const devices = result.rows.slice(0, limit).map((row) => Object.freeze({
    id: row.id, ownerUserId: row.owner_user_id, login: row.login, appCode: row.app_code,
    platform: row.platform, status: row.status, version: row.version,
    createdAt: row.created_at, approvedAt: row.approved_at, revokedAt: row.revoked_at
  }));
  return Object.freeze({ devices, hasMore, nextCursor: hasMore ? devices.at(-1)?.id ?? null : null });
}

export async function listLinkableEmployees(db, principal, filters = {}) {
  requireAdmin(principal, 'users.manage');
  const code = 'INVALID_ADMIN_EMPLOYEE_FILTER';
  const message = 'فلتر الموظفين غير صالح.';
  const { limit, cursor } = validatePage(filters, new Set(['cursor', 'limit', 'search']), code, message);
  const search = filters.search;
  if (search !== undefined && (typeof search !== 'string' || !search.trim()
      || search.trim().length > 120 || /[\u0000-\u001f\u007f]/.test(search))) {
    throw new DomainError(code, 400, message);
  }
  const term = search === undefined ? null : search.normalize('NFKC').trim();
  const result = await db.query(`
    SELECT e.id, e.employee_code, e.full_name, d.name AS department_name
    FROM employees e
    LEFT JOIN departments d ON d.id=e.department_id
    WHERE e.status='active' AND e.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM users u WHERE u.employee_id=e.id)
      AND ($1::uuid IS NULL OR e.id > $1)
      AND ($2::text IS NULL OR e.employee_code ILIKE '%' || $2 || '%' OR e.full_name ILIKE '%' || $2 || '%')
    ORDER BY e.id LIMIT $3
  `, [cursor, term, limit + 1]);
  const hasMore = result.rows.length > limit;
  const employees = result.rows.slice(0, limit).map((row) => Object.freeze({
    id: row.id, employeeCode: row.employee_code, fullName: row.full_name,
    departmentName: row.department_name ?? null
  }));
  return Object.freeze({ employees, hasMore, nextCursor: hasMore ? employees.at(-1)?.id ?? null : null });
}


