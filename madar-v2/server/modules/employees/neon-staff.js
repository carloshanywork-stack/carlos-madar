import bcrypt from 'bcryptjs';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { syncEmployeeForUserNeon } from './user-sync.js';
import { HttpError, allowOnlyKeys, isoDate, nonNegativeInteger, optionalText, positiveId, requireObject, requireText } from '../http.js';
import { SYSTEM_ROLES } from '../auth/roles.js';

const DEPARTMENTS = ['Maintenance', 'Workshop', 'Warehouse', 'Finance', 'Administration', 'Management', 'Sales'];

function normalizeUsername(value) {
  const username = requireText(value, 'username', { minLength: 3, maxLength: 64 });
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]*$/u.test(username)) {
    throw new HttpError(400, 'username contains unsupported characters.');
  }
  return username;
}

function normalizeRegions(value) {
  if (!Array.isArray(value) || value.length > 100) {
    throw new HttpError(400, 'assignedRegions must be an array with no more than 100 regions.');
  }
  const values = [];
  const seen = new Set();
  for (const [index, item] of value.entries()) {
    const region = requireText(item, `assignedRegions[${index}]`, { maxLength: 160 });
    const key = region.normalize('NFKC').toLocaleLowerCase('ar');
    if (seen.has(key)) continue;
    seen.add(key);
    values.push(region);
  }
  return values;
}

function profileInput(input, { partial = false } = {}) {
  const body = requireObject(input);
  const aliases = {
    fullName: 'name', jobTitle: 'job_title', nationalId: 'national_id', hireDate: 'hire_date',
    monthlySalaryCents: 'monthly_salary_cents', dailyRateCents: 'daily_rate_cents',
  };
  const normalized = { ...body };
  for (const [camel, snake] of Object.entries(aliases)) {
    if (normalized[camel] === undefined) continue;
    if (normalized[snake] !== undefined) throw new HttpError(400, `Provide only one of ${camel} or ${snake}.`);
    normalized[snake] = normalized[camel];
    delete normalized[camel];
  }
  const allowed = ['classification', 'name', 'department', 'job_title', 'phone', 'national_id', 'hire_date',
    'monthly_salary_cents', 'daily_rate_cents', 'active', 'enableLogin', 'username', 'password', 'role', 'assignedRegions',
    'canSelfApproveVisits'];
  allowOnlyKeys(normalized, allowed);
  const result = {};
  if (!partial || normalized.name !== undefined) result.name = requireText(normalized.name, 'name', { minLength: 2, maxLength: 160 });
  if (!partial || normalized.department !== undefined) {
    const department = requireText(normalized.department, 'department', { maxLength: 80 });
    if (!DEPARTMENTS.includes(department)) throw new HttpError(400, `department must be one of: ${DEPARTMENTS.join(', ')}.`);
    result.department = department;
  }
  for (const field of ['job_title', 'phone', 'national_id']) {
    if (!partial || normalized[field] !== undefined) {
      result[field] = optionalText(normalized[field], field, { maxLength: field === 'phone' ? 80 : field === 'national_id' ? 80 : 120 });
    }
  }
  if (!partial || normalized.hire_date !== undefined) result.hire_date = isoDate(normalized.hire_date, 'hire_date');
  if (!partial || normalized.monthly_salary_cents !== undefined) {
    result.monthly_salary_cents = nonNegativeInteger(normalized.monthly_salary_cents ?? 0, 'monthly_salary_cents');
  }
  if (!partial || normalized.daily_rate_cents !== undefined) {
    result.daily_rate_cents = nonNegativeInteger(normalized.daily_rate_cents ?? 0, 'daily_rate_cents');
  }
  if (normalized.active !== undefined) {
    if (typeof normalized.active !== 'boolean') throw new HttpError(400, 'active must be a boolean.');
    result.active = normalized.active ? 1 : 0;
  }
  if (normalized.classification !== undefined) result.classification = normalized.classification;
  if (normalized.enableLogin !== undefined) {
    if (typeof normalized.enableLogin !== 'boolean') throw new HttpError(400, 'enableLogin must be a boolean.');
    result.enableLogin = normalized.enableLogin;
  }
  if (normalized.username !== undefined) result.username = normalizeUsername(normalized.username);
  if (normalized.password !== undefined) {
    if (typeof normalized.password !== 'string' || normalized.password.length < 4 || Buffer.byteLength(normalized.password, 'utf8') > 72) {
      throw new HttpError(400, 'يجب أن تتكون كلمة المرور من 4 خانات على الأقل وألا تتجاوز 72 بايتاً.');
    }
    result.password = normalized.password;
  }
  if (normalized.role !== undefined) result.role = normalized.role;
  if (normalized.assignedRegions !== undefined) result.assignedRegions = normalizeRegions(normalized.assignedRegions);
  if (normalized.canSelfApproveVisits !== undefined) {
    if (typeof normalized.canSelfApproveVisits !== 'boolean') throw new HttpError(400, 'canSelfApproveVisits must be a boolean.');
    result.canSelfApproveVisits = normalized.canSelfApproveVisits;
  }
  return result;
}

function regionsFor(row) {
  try {
    const parsed = JSON.parse(row.assigned_regions_json ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((region) => typeof region === 'string') : [];
  } catch { return []; }
}

function mapStaff(row) {
  const role = row.user_role ?? null;
  return {
    id: Number(row.id),
    name: row.name,
    department: row.department_label || row.department,
    department_label: row.department_label,
    job_title: row.job_title,
    phone: row.phone,
    national_id: row.national_id,
    hire_date: row.hire_date,
    monthly_salary_cents: Number(row.base_salary_cents ?? 0),
    daily_rate_cents: Number(row.daily_rate_cents ?? 0),
    active: Number(row.active ?? 0),
    can_login: Number(row.can_login ?? 0),
    user_id: row.user_id === null || row.user_id === undefined ? null : Number(row.user_id),
    classification: Number(row.can_login) !== 1 ? 'worker' : role === 'rep' ? 'representative' : 'system',
    username: row.username ?? null,
    role,
    login_active: row.login_active === null || row.login_active === undefined ? null : Number(row.login_active),
    assignedRegions: regionsFor(row),
    canSelfApproveVisits: Number(row.can_self_approve_visits) === 1,
    created_at: toIsoString(row.created_at),
  };
}

const STAFF_SELECT = `SELECT employee.*, actor_user.username, actor_user.role AS user_role,
  actor_user.active AS login_active, actor_user.assigned_regions_json, actor_user.can_self_approve_visits
  FROM employees employee LEFT JOIN users actor_user ON actor_user.id = employee.user_id`;

export async function listStaffNeon(category, executor = pgExecutor, { includeInactive = true } = {}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const filters = ['employee.deleted_at IS NULL'];
  if (!includeInactive) filters.push('employee.active = 1');
  if (category && category !== 'all') {
    if (category === 'representatives') filters.push("employee.user_id IS NOT NULL AND actor_user.role = 'rep'");
    else if (category === 'workers') filters.push('employee.can_login = 0');
    else if (category === 'administration') filters.push("employee.user_id IS NOT NULL AND actor_user.role != 'rep'");
    else throw new HttpError(400, 'category must be all, representatives, workers, or administration.');
  }
  const rows = await executor.query(
    `${STAFF_SELECT} WHERE ${filters.join(' AND ')}
     ORDER BY employee.active DESC, employee.department_label NULLS FIRST, employee.department, lower(employee.name), employee.id`,
  );
  return rows.map(mapStaff);
}

async function staffByIdNeon(id, executor) {
  const row = await executor.queryOne(`${STAFF_SELECT} WHERE employee.id = $1 AND employee.deleted_at IS NULL`, [id]);
  if (!row) throw new HttpError(404, 'Staff member was not found.');
  return mapStaff(row);
}

function cleanDepartment(value) {
  if (['Management', 'Sales'].includes(value)) {
    return { department: value === 'Management' ? 'Administration' : 'Finance', department_label: value };
  }
  return { department: value, department_label: null };
}

export async function createStaffMemberNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const value = profileInput(input);
  if (!['representative', 'worker', 'system'].includes(value.classification)) {
    throw new HttpError(400, 'classification must be representative, worker, or system.');
  }
  const withLogin = value.classification !== 'worker';
  if (!withLogin && (value.username !== undefined || value.password !== undefined || value.role !== undefined || value.assignedRegions !== undefined || value.canSelfApproveVisits !== undefined)) {
    throw new HttpError(400, 'Workers do not have login credentials or assigned user roles.');
  }
  if (withLogin && (!value.username || !value.password)) {
    throw new HttpError(400, 'Login staff require a username and a password of at least 4 characters.');
  }
  const role = value.classification === 'representative' ? 'rep' : value.role;
  if (value.classification === 'system' && !SYSTEM_ROLES.includes(role)) {
    throw new HttpError(400, `System role must be one of: ${SYSTEM_ROLES.join(', ')}.`);
  }
  let regions = value.assignedRegions ?? [];
  if (role !== 'rep' && regions.length) throw new HttpError(400, 'Assigned regions are only valid for representatives.');
  if (role === 'rep' && !regions.length) regions = ['*'];
  const active = value.active ?? 1;
  const passwordHash = withLogin ? await bcrypt.hash(value.password, 12) : null;

  try {
    const employeeId = await withTransaction(executor, async (tx) => {
      let userId = null;
      let createdUserRow = null;
      if (withLogin) {
        createdUserRow = await tx.queryOne(
          `INSERT INTO users
            (username, password_hash, full_name, role, active, assigned_regions_json, can_self_approve_visits)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           RETURNING id, full_name, role, active, deleted_at, created_at`,
          [
            value.username, passwordHash, value.name, role, active, JSON.stringify(regions),
            role === 'rep' && value.canSelfApproveVisits === true ? 1 : 0,
          ],
        );
        userId = Number(createdUserRow.id);
      }
      const department = cleanDepartment(value.department);
      const createdEmployee = await tx.queryOne(
        `INSERT INTO employees
          (name, department, department_label, job_title, phone, national_id, hire_date, base_salary_cents,
           daily_rate_cents, can_login, user_id, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING id`,
        [
          value.name, department.department, department.department_label, value.job_title, value.phone,
          value.national_id, value.hire_date, value.monthly_salary_cents, value.daily_rate_cents,
          withLogin ? 1 : 0, userId, active,
        ],
      );
      const id = Number(createdEmployee.id);
      if (userId) {
        await syncEmployeeForUserNeon(tx, createdUserRow, { actorId, audit: true });
        await tx.execute(
          `UPDATE employees SET name = $1, department = $2, department_label = $3, job_title = $4,
             phone = $5, national_id = $6, hire_date = $7, base_salary_cents = $8, daily_rate_cents = $9, active = $10
           WHERE id = $11`,
          [
            value.name, department.department, department.department_label, value.job_title,
            value.phone, value.national_id, value.hire_date, value.monthly_salary_cents,
            value.daily_rate_cents, active, id,
          ],
        );
        await recordAuditAsync({
          tx, actorId, action: 'create', entityType: 'user', entityId: String(userId),
          newValues: {
            username: value.username, full_name: value.name, role, active, assigned_regions: regions,
            can_self_approve_visits: role === 'rep' && value.canSelfApproveVisits === true,
          },
        });
      }
      await recordAuditAsync({
        tx, actorId, action: 'create', entityType: 'employee', entityId: String(id),
        newValues: { ...value, password: undefined, can_login: withLogin ? 1 : 0, user_id: userId, active },
      });
      return id;
    });
    return staffByIdNeon(employeeId, executor);
  } catch (error) {
    if (error.code === '23505') throw new HttpError(409, 'That username is already in use.');
    throw error;
  }
}

async function revokeUserNeon(userId, actorId, tx, { softDelete = false } = {}) {
  const user = await tx.queryOne('SELECT id, role, active FROM users WHERE id = $1 AND deleted_at IS NULL', [userId]);
  if (!user) return;
  if (user.role === 'admin' && Number(user.active) === 1) {
    if (Number(actorId) === Number(userId)) {
      throw new HttpError(409, 'You cannot disable your own administrator account.');
    }
    const row = await tx.queryOne(
      `SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin' AND active = 1 AND deleted_at IS NULL AND id != $1`,
      [userId],
    );
    if (!row?.count) throw new HttpError(409, 'At least one active administrator must remain.');
  }
  await tx.execute(
    `UPDATE users SET active = 0, is_online = 0,
       deleted_at = CASE WHEN $1 = 1 THEN NOW() ELSE deleted_at END WHERE id = $2`,
    [softDelete ? 1 : 0, userId],
  );
  const sessions = await tx.execute('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
  await tx.execute('UPDATE rep_duty_sessions SET ended_at = NOW(), updated_at = NOW() WHERE rep_user_id = $1 AND ended_at IS NULL', [userId]);
  await recordAuditAsync({
    tx, actorId, action: 'staff_login_revoked', entityType: 'user', entityId: String(userId),
    oldValues: { active: user.active },
    newValues: { active: 0, revoked_sessions: sessions.rowCount, soft_deleted: softDelete },
  });
}

export async function updateStaffMemberNeon(employeeIdValue, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const employeeId = positiveId(employeeIdValue, 'staffId');
  const changes = profileInput(input, { partial: true });
  if (!Object.keys(changes).length) throw new HttpError(400, 'At least one staff field must be provided.');
  const current = await executor.queryOne(
    `SELECT employee.*, actor_user.username, actor_user.role AS user_role, actor_user.active AS login_active,
       actor_user.is_online AS login_online, actor_user.deleted_at AS login_deleted_at,
       actor_user.assigned_regions_json, actor_user.can_self_approve_visits
     FROM employees employee LEFT JOIN users actor_user ON actor_user.id = employee.user_id
     WHERE employee.id = $1 AND employee.deleted_at IS NULL`,
    [employeeId],
  );
  if (!current) throw new HttpError(404, 'Staff member was not found.');
  const currentRole = current.user_role ?? null;
  let requestedRole = changes.role ?? currentRole;
  const disablingLogin = changes.enableLogin === false && current.user_id !== null && Number(current.can_login) === 1;
  const enablingLogin = changes.enableLogin === true && Number(current.can_login) !== 1;
  if (enablingLogin) {
    if (!changes.username || !changes.password) throw new HttpError(400, 'Enabling login requires a username and a password of at least 4 characters.');
    requestedRole = changes.classification === 'representative' ? 'rep' : requestedRole;
    if (!requestedRole) requestedRole = changes.classification === 'representative' ? 'rep' : 'operations';
  }
  if (changes.classification !== undefined && !['representative', 'worker', 'system'].includes(changes.classification)) {
    throw new HttpError(400, 'classification must be representative, worker, or system.');
  }
  if (changes.classification === 'worker' && current.user_id !== null && changes.enableLogin !== false) {
    throw new HttpError(400, 'Disable login before changing this person to a worker profile.');
  }
  if (changes.classification === 'representative') requestedRole = 'rep';
  if (changes.classification === 'system' && requestedRole === 'rep') requestedRole = 'operations';
  if (requestedRole !== null && !['rep', ...SYSTEM_ROLES].includes(requestedRole)) throw new HttpError(400, 'role is not supported.');
  let regions = changes.assignedRegions ?? regionsFor(current);
  if (requestedRole !== 'rep') regions = [];
  else if (!regions.length) regions = ['*'];
  if (changes.canSelfApproveVisits !== undefined && requestedRole !== 'rep') {
    throw new HttpError(400, 'canSelfApproveVisits can only be set for a representative.');
  }
  const nextSelfApproval = requestedRole === 'rep'
    ? changes.canSelfApproveVisits ?? (Number(current.can_self_approve_visits) === 1)
    : false;
  const passwordHash = changes.password === undefined ? null : await bcrypt.hash(changes.password, 12);
  const next = {
    name: changes.name ?? current.name,
    department: changes.department ?? (requestedRole === 'rep' ? 'Maintenance' : current.department_label || current.department),
    job_title: changes.job_title === undefined ? current.job_title : changes.job_title,
    phone: changes.phone === undefined ? current.phone : changes.phone,
    national_id: changes.national_id === undefined ? current.national_id : changes.national_id,
    hire_date: changes.hire_date === undefined ? current.hire_date : changes.hire_date,
    monthly_salary_cents: changes.monthly_salary_cents ?? Number(current.base_salary_cents),
    daily_rate_cents: changes.daily_rate_cents ?? Number(current.daily_rate_cents),
    active: changes.active ?? Number(current.active),
  };
  const storedDepartment = cleanDepartment(next.department);

  try {
    await withTransaction(executor, async (tx) => {
      let userId = current.user_id === null || current.user_id === undefined ? null : Number(current.user_id);
      if (disablingLogin) {
        await revokeUserNeon(userId, actorId, tx);
      } else if (enablingLogin) {
        if (!requestedRole) throw new HttpError(400, 'Choose a system role to enable login.');
        if (!changes.username || !passwordHash) {
          throw new HttpError(400, 'Enabling login requires a username and a password of at least 4 characters.');
        }
        if (userId !== null) {
          const beforeUser = await tx.queryOne('SELECT username, full_name, role, active, can_self_approve_visits FROM users WHERE id = $1', [userId]);
          await tx.execute(
            `UPDATE users SET username = $1, password_hash = $2, full_name = $3, role = $4, active = $5,
               is_online = 0, deleted_at = NULL, assigned_regions_json = $6, can_self_approve_visits = $7 WHERE id = $8`,
            [changes.username, passwordHash, next.name, requestedRole, next.active, JSON.stringify(regions), nextSelfApproval ? 1 : 0, userId],
          );
          await tx.execute('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
          await recordAuditAsync({
            tx, actorId, action: 'staff_login_reenabled', entityType: 'user', entityId: String(userId),
            oldValues: beforeUser,
            newValues: { username: changes.username, full_name: next.name, role: requestedRole, active: next.active, assigned_regions: regions, can_self_approve_visits: nextSelfApproval },
          });
        } else {
          const resUser = await tx.queryOne(
            `INSERT INTO users
              (username, password_hash, full_name, role, active, assigned_regions_json, can_self_approve_visits)
             VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
            [changes.username, passwordHash, next.name, requestedRole, next.active, JSON.stringify(regions), nextSelfApproval ? 1 : 0],
          );
          userId = Number(resUser.id);
          await recordAuditAsync({
            tx, actorId, action: 'create_from_staff', entityType: 'user', entityId: String(userId),
            newValues: { username: changes.username, full_name: next.name, role: requestedRole, active: next.active, assigned_regions: regions, can_self_approve_visits: nextSelfApproval },
          });
        }
      } else if (userId !== null && Number(current.can_login) === 1) {
        const nextUsername = changes.username ?? current.username;
        const identityChanged = nextUsername !== current.username || requestedRole !== currentRole || Boolean(passwordHash);
        const nextUserActive = next.active;
        if (currentRole === 'admin' && Number(current.login_active) === 1 && nextUserActive === 0) {
          const row = await tx.queryOne(
            `SELECT COUNT(*)::int AS count FROM users WHERE role = 'admin' AND active = 1 AND deleted_at IS NULL AND id != $1`,
            [userId],
          );
          if (!row?.count) throw new HttpError(409, 'At least one active administrator must remain.');
        }
        if (Number(actorId) === userId && (nextUserActive === 0 || requestedRole !== 'admin')) {
          throw new HttpError(409, 'You cannot deactivate or demote your own administrator account.');
        }
        await tx.execute(
          `UPDATE users SET username = $1, full_name = $2, role = $3, active = $4, is_online = $5,
             password_hash = COALESCE($6, password_hash), assigned_regions_json = $7, can_self_approve_visits = $8 WHERE id = $9`,
          [
            nextUsername, next.name, requestedRole, nextUserActive,
            requestedRole === 'rep' && nextUserActive === 1 && !identityChanged ? Number(current.login_online ?? 0) : 0,
            passwordHash, JSON.stringify(regions), nextSelfApproval ? 1 : 0, userId,
          ],
        );
        if (next.active === 0 || identityChanged) {
          await tx.execute('UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL', [userId]);
        }
        if (next.active === 0) {
          await tx.execute('UPDATE rep_duty_sessions SET ended_at = NOW(), updated_at = NOW() WHERE rep_user_id = $1 AND ended_at IS NULL', [userId]);
        }
        await recordAuditAsync({
          tx, actorId, action: 'update', entityType: 'user', entityId: String(userId),
          oldValues: {
            username: current.username, full_name: current.name, role: currentRole, active: current.login_active,
            can_self_approve_visits: Number(current.can_self_approve_visits) === 1,
          },
          newValues: {
            username: nextUsername, full_name: next.name, role: requestedRole, active: nextUserActive,
            assigned_regions: regions, can_self_approve_visits: nextSelfApproval, password_changed: Boolean(passwordHash),
          },
        });
      } else if (userId !== null) {
        await tx.execute('UPDATE users SET full_name = $1, active = 0, is_online = 0 WHERE id = $2', [next.name, userId]);
      }

      if (userId !== null) {
        await tx.execute(
          `UPDATE employees SET name = $1, department = $2, department_label = $3, job_title = $4, phone = $5,
             national_id = $6, hire_date = $7, base_salary_cents = $8, daily_rate_cents = $9, can_login = $10, user_id = $11, active = $12
           WHERE id = $13`,
          [
            next.name, storedDepartment.department, storedDepartment.department_label,
            next.job_title, next.phone, next.national_id, next.hire_date, next.monthly_salary_cents,
            next.daily_rate_cents, !disablingLogin && (enablingLogin || Number(current.can_login) === 1) ? 1 : 0,
            userId, next.active, employeeId,
          ],
        );
      } else {
        await tx.execute(
          `UPDATE employees SET name = $1, department = $2, department_label = $3, job_title = $4, phone = $5,
             national_id = $6, hire_date = $7, base_salary_cents = $8, daily_rate_cents = $9, can_login = 0, user_id = NULL, active = $10
           WHERE id = $11`,
          [
            next.name, storedDepartment.department, storedDepartment.department_label,
            next.job_title, next.phone, next.national_id, next.hire_date, next.monthly_salary_cents,
            next.daily_rate_cents, next.active, employeeId,
          ],
        );
      }
      await recordAuditAsync({
        tx, actorId, action: 'update', entityType: 'employee', entityId: String(employeeId),
        oldValues: {
          name: current.name, department: current.department_label ?? current.department,
          job_title: current.job_title, phone: current.phone, national_id: current.national_id,
          hire_date: current.hire_date, monthly_salary_cents: Number(current.base_salary_cents),
          active: Number(current.active), can_login: Number(current.can_login), user_id: current.user_id,
        },
        newValues: {
          ...next, department: next.department,
          can_login: userId !== null && !disablingLogin && (enablingLogin || Number(current.can_login) === 1) ? 1 : 0,
          user_id: userId,
        },
      });
    });
    return staffByIdNeon(employeeId, executor);
  } catch (error) {
    if (error.code === '23505') throw new HttpError(409, 'That username is already in use.');
    throw error;
  }
}
