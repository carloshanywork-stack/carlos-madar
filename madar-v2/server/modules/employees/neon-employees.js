import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { assertCashAvailableNeon, insertTreasuryEntryNeon } from '../finance/neon-treasury.js';
import {
  assertOperationalLedgerEventReadyNeon,
  postOperationalLedgerEventNeon,
} from '../finance/neon-operational-ledger.js';
import {
  allowOnlyKeys,
  HttpError,
  isoDate,
  nonNegativeInteger,
  optionalText,
  positiveId,
  requireObject,
  requireText,
} from '../http.js';

const DEPARTMENTS = ['Maintenance', 'Workshop', 'Warehouse', 'Finance', 'Administration', 'Management', 'Sales'];
const ATTENDANCE_STATUSES = ['present', 'absent', 'late', 'leave'];

function departmentStorageValue(value) {
  if (!DEPARTMENTS.includes(value)) throw new HttpError(400, `department must be one of: ${DEPARTMENTS.join(', ')}.`);
  if (value === 'Management') return { department: 'Administration', departmentLabel: value };
  if (value === 'Sales') return { department: 'Finance', departmentLabel: value };
  return { department: value, departmentLabel: null };
}

function mapEmployee(row) {
  return {
    ...row,
    id: Number(row.id),
    base_salary_cents: Number(row.base_salary_cents ?? 0),
    daily_rate_cents: Number(row.daily_rate_cents ?? 0),
    can_login: Number(row.can_login ?? 0),
    user_id: row.user_id === null || row.user_id === undefined ? null : Number(row.user_id),
    active: Number(row.active ?? 0),
    created_at: toIsoString(row.created_at),
    deleted_at: toIsoString(row.deleted_at),
    department: row.department_label || row.department,
    monthly_salary_cents: Number(row.base_salary_cents ?? 0),
  };
}

function employeeInput(input, { partial = false } = {}) {
  const body = requireObject(input);
  const aliases = {
    monthlySalaryCents: 'monthly_salary_cents',
    dailyRateCents: 'daily_rate_cents',
    jobTitle: 'job_title',
    nationalId: 'national_id',
    hireDate: 'hire_date',
  };
  const normalized = { ...body };
  for (const [camel, snake] of Object.entries(aliases)) {
    if (normalized[camel] !== undefined) {
      if (normalized[snake] !== undefined) throw new HttpError(400, `Provide only one of ${camel} or ${snake}.`);
      normalized[snake] = normalized[camel];
      delete normalized[camel];
    }
  }
  allowOnlyKeys(normalized, ['name', 'department', 'job_title', 'phone', 'national_id', 'hire_date', 'monthly_salary_cents', 'daily_rate_cents', 'active']);
  const result = {};
  if (!partial || normalized.name !== undefined) result.name = requireText(normalized.name, 'name', { minLength: 2, maxLength: 160 });
  if (!partial || normalized.department !== undefined) {
    result.department = departmentStorageValue(requireText(normalized.department, 'department', { maxLength: 80 }));
  }
  for (const field of ['job_title', 'phone']) {
    if (!partial || normalized[field] !== undefined) result[field] = optionalText(normalized[field], field, { maxLength: field === 'phone' ? 80 : 120 });
  }
  if (!partial || normalized.national_id !== undefined) {
    result.national_id = optionalText(normalized.national_id, 'national_id', { maxLength: 80 });
  }
  if (!partial || normalized.hire_date !== undefined) {
    result.hire_date = isoDate(normalized.hire_date, 'hire_date');
  }
  if (!partial || normalized.monthly_salary_cents !== undefined) {
    result.monthly_salary_cents = normalized.monthly_salary_cents === undefined ? 0 : nonNegativeInteger(normalized.monthly_salary_cents, 'monthly_salary_cents');
  }
  if (!partial || normalized.daily_rate_cents !== undefined) {
    result.daily_rate_cents = normalized.daily_rate_cents === undefined ? 0 : nonNegativeInteger(normalized.daily_rate_cents, 'daily_rate_cents');
  }
  if (normalized.active !== undefined) {
    if (typeof normalized.active !== 'boolean') throw new HttpError(400, 'active must be a boolean.');
    result.active = normalized.active ? 1 : 0;
  }
  return result;
}

export async function listEmployeesNeon(department, executor = pgExecutor, { includeInactive = false, includeLoginUsers = false } = {}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const parameters = [];
  const filters = ['deleted_at IS NULL'];
  if (!includeInactive) filters.push('active = 1');
  if (!includeLoginUsers) filters.push('can_login = 0');
  if (department !== undefined && department !== '') {
    const normalized = requireText(department, 'department', { maxLength: 80 });
    if (!DEPARTMENTS.includes(normalized)) throw new HttpError(400, `department must be one of: ${DEPARTMENTS.join(', ')}.`);
    const storedDepartment = normalized === 'Management' ? 'Administration' : normalized === 'Sales' ? 'Finance' : normalized;
    const label = ['Management', 'Sales'].includes(normalized) ? normalized : null;
    if (label) {
      parameters.push(storedDepartment, label);
      filters.push(`(department = $${parameters.length - 1} OR department_label = $${parameters.length})`);
    } else {
      parameters.push(storedDepartment);
      filters.push(`department = $${parameters.length}`);
    }
  }
  const rows = await executor.query(
    `SELECT id, name, department, department_label, job_title, phone, national_id, hire_date,
       base_salary_cents, daily_rate_cents, can_login, user_id, active, created_at, deleted_at
     FROM employees WHERE ${filters.join(' AND ')}
     ORDER BY department_label NULLS FIRST, department, lower(name), id`,
    parameters,
  );
  return rows.map(mapEmployee);
}

export async function createEmployeeNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const employee = employeeInput(input);
  const stored = employee.department;
  const createdId = await withTransaction(executor, async (tx) => {
    const row = await tx.queryOne(
      `INSERT INTO employees (name, department, department_label, job_title, phone, national_id, hire_date,
         base_salary_cents, daily_rate_cents, active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        employee.name, stored.department, stored.departmentLabel, employee.job_title, employee.phone,
        employee.national_id, employee.hire_date, employee.monthly_salary_cents, employee.daily_rate_cents, employee.active ?? 1,
      ],
    );
    const id = Number(row.id);
    await recordAuditAsync({
      tx,
      actorId,
      action: 'create',
      entityType: 'employee',
      entityId: String(id),
      newValues: { ...employee, department: stored.departmentLabel ?? stored.department },
    });
    return id;
  });
  const all = await listEmployeesNeon(undefined, executor, { includeInactive: true, includeLoginUsers: true });
  return all.find((row) => row.id === createdId);
}

async function revokeLinkedLoginNeon(employee, actorId, tx) {
  if (!employee.user_id) return;
  const user = await tx.queryOne('SELECT id, active, deleted_at FROM users WHERE id = $1', [employee.user_id]);
  if (!user) return;
  if (!user.deleted_at && Number(user.active) !== 0) {
    await tx.execute('UPDATE users SET active = 0, is_online = 0 WHERE id = $1', [user.id]);
  }
  const revoked = await tx.execute(
    'UPDATE sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
    [user.id],
  );
  if (Number(user.active) !== 0 || revoked.rowCount > 0) {
    await recordAuditAsync({
      tx,
      actorId,
      action: 'employee_login_revoked',
      entityType: 'user',
      entityId: String(user.id),
      oldValues: { active: user.active, open_sessions: revoked.rowCount },
      newValues: { active: 0, revoked_sessions: revoked.rowCount },
    });
  }
}

export async function updateEmployeeNeon(employeeId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(employeeId, 'employeeId');
  const changes = employeeInput(input, { partial: true });
  if (!Object.keys(changes).length) throw new HttpError(400, 'At least one employee field must be provided.');
  const current = await executor.queryOne('SELECT * FROM employees WHERE id = $1 AND deleted_at IS NULL', [id]);
  if (!current) throw new HttpError(404, 'Employee was not found.');

  const next = {
    name: changes.name ?? current.name,
    department: changes.department?.department ?? current.department,
    department_label: changes.department ? changes.department.departmentLabel : current.department_label,
    job_title: changes.job_title === undefined ? current.job_title : changes.job_title,
    phone: changes.phone === undefined ? current.phone : changes.phone,
    national_id: changes.national_id === undefined ? current.national_id : changes.national_id,
    hire_date: changes.hire_date === undefined ? current.hire_date : changes.hire_date,
    base_salary_cents: changes.monthly_salary_cents ?? Number(current.base_salary_cents),
    daily_rate_cents: changes.daily_rate_cents ?? Number(current.daily_rate_cents),
    active: changes.active ?? Number(current.active),
  };

  await withTransaction(executor, async (tx) => {
    await tx.execute(
      `UPDATE employees SET name = $1, department = $2, department_label = $3, job_title = $4, phone = $5,
         national_id = $6, hire_date = $7, base_salary_cents = $8, daily_rate_cents = $9, active = $10 WHERE id = $11`,
      [
        next.name, next.department, next.department_label, next.job_title, next.phone,
        next.national_id, next.hire_date, next.base_salary_cents, next.daily_rate_cents, next.active, id,
      ],
    );
    if (changes.active === 0) await revokeLinkedLoginNeon(current, actorId, tx);
    await recordAuditAsync({
      tx,
      actorId,
      action: 'update',
      entityType: 'employee',
      entityId: String(id),
      oldValues: {
        name: current.name, department: current.department_label ?? current.department, job_title: current.job_title,
        phone: current.phone, national_id: current.national_id, hire_date: current.hire_date,
        monthly_salary_cents: Number(current.base_salary_cents), daily_rate_cents: Number(current.daily_rate_cents), active: Number(current.active),
      },
      newValues: {
        name: next.name, department: next.department_label ?? next.department, job_title: next.job_title,
        phone: next.phone, national_id: next.national_id, hire_date: next.hire_date,
        monthly_salary_cents: next.base_salary_cents, daily_rate_cents: next.daily_rate_cents, active: next.active,
      },
    });
  });

  const all = await listEmployeesNeon(undefined, executor, { includeInactive: true, includeLoginUsers: true });
  return all.find((employee) => employee.id === id);
}

export async function deactivateEmployeeNeon(employeeId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(employeeId, 'employeeId');
  const current = await executor.queryOne(
    'SELECT id, name, department, department_label, active, user_id FROM employees WHERE id = $1 AND deleted_at IS NULL',
    [id],
  );
  if (!current) throw new HttpError(404, 'Employee was not found.');

  await withTransaction(executor, async (tx) => {
    await tx.execute('UPDATE employees SET active = 0, deleted_at = NOW() WHERE id = $1', [id]);
    await revokeLinkedLoginNeon(current, actorId, tx);
    await recordAuditAsync({
      tx,
      actorId,
      action: 'deactivate',
      entityType: 'employee',
      entityId: String(id),
      oldValues: { ...current, id: Number(current.id), active: Number(current.active) },
      newValues: { active: 0, deleted_at: 'NOW()' },
    });
  });
  return { id, active: 0 };
}

function parseMonth(value) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) throw new HttpError(400, 'month must use YYYY-MM format.');
  const [year, month] = value.split('-').map(Number);
  const start = `${value}-01`;
  const end = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
  return { month: value, start, end };
}

async function assertAttendanceMonthOpenNeon(month, executor) {
  const payrollRun = await executor.queryOne('SELECT status FROM payroll_runs WHERE month_year = $1', [month]);
  if (payrollRun?.status === 'finalized') {
    throw new HttpError(409, `Attendance for ${month} is locked because payroll has been finalized.`);
  }
}

function splitManualOvertime(workDate, overtimeHours) {
  const weekday = new Date(`${workDate}T00:00:00.000Z`).getUTCDay();
  return weekday === 5
    ? { normalOvertimeHours: 0, holidayOvertimeHours: overtimeHours }
    : { normalOvertimeHours: overtimeHours, holidayOvertimeHours: 0 };
}

function attendanceRecord(record, index, { includeDate = false } = {}) {
  const item = requireObject(record, `records[${index}]`);
  allowOnlyKeys(item, ['employeeId', 'status', 'overtimeHours', 'notes', ...(includeDate ? ['date'] : [])]);
  const employeeId = positiveId(item.employeeId, `records[${index}].employeeId`);
  if (!ATTENDANCE_STATUSES.includes(item.status)) throw new HttpError(400, `records[${index}].status is not valid.`);
  const overtimeHours = item.overtimeHours === undefined ? 0 : item.overtimeHours;
  if (typeof overtimeHours !== 'number' || !Number.isFinite(overtimeHours) || overtimeHours < 0 || overtimeHours > 24) {
    throw new HttpError(400, `records[${index}].overtimeHours must be between 0 and 24.`);
  }
  const normalized = {
    employeeId,
    status: item.status,
    overtimeHours,
    notes: optionalText(item.notes, `records[${index}].notes`, { maxLength: 1000 }),
  };
  if (includeDate) {
    normalized.date = isoDate(item.date, `records[${index}].date`);
    if (!normalized.date) throw new HttpError(400, `records[${index}].date is required.`);
  }
  return normalized;
}

export async function getAttendanceNeon(dateValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const date = isoDate(dateValue, 'date');
  if (!date) throw new HttpError(400, 'date is required.');
  const rows = await executor.query(
    `SELECT employee.id AS employee_id, employee.name, COALESCE(employee.department_label, employee.department) AS department,
       employee.user_id, actor_user.role AS user_role, attendance.id, attendance.status,
       COALESCE(attendance.overtime_hours, 0) AS overtime_hours, attendance.notes, attendance.work_date,
       COALESCE(attendance.normal_overtime_hours, 0) AS normal_overtime_hours,
       COALESCE(attendance.holiday_overtime_hours, 0) AS holiday_overtime_hours,
       attendance.clock_in_time, attendance.clock_in_source, attendance.clock_in_lat, attendance.clock_in_lng,
       attendance.clock_out_time, attendance.clock_out_source, attendance.clock_out_admin_note,
       COALESCE(attendance.total_hours, 0) AS total_hours,
       COALESCE(attendance.regular_hours, 0) AS regular_hours, COALESCE(attendance.overtime_status, 'none') AS overtime_status,
       attendance.overtime_approved_by
     FROM employees employee
     LEFT JOIN employee_daily_attendance attendance ON attendance.employee_id = employee.id AND attendance.work_date = $1
     LEFT JOIN users actor_user ON actor_user.id = employee.user_id
     WHERE employee.active = 1 AND employee.deleted_at IS NULL
     ORDER BY department, lower(employee.name), employee.id`,
    [date],
  );
  return {
    date,
    employees: rows.map((row) => ({
      ...row,
      employee_id: Number(row.employee_id),
      user_id: row.user_id === null ? null : Number(row.user_id),
      id: row.id === null ? null : Number(row.id),
      overtime_hours: Number(row.overtime_hours ?? 0),
      normal_overtime_hours: Number(row.normal_overtime_hours ?? 0),
      holiday_overtime_hours: Number(row.holiday_overtime_hours ?? 0),
      total_hours: Number(row.total_hours ?? 0),
      regular_hours: Number(row.regular_hours ?? 0),
    })),
  };
}

export async function saveAttendanceNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['date', 'records']);
  const date = isoDate(body.date, 'date');
  if (!date) throw new HttpError(400, 'date is required.');
  await assertAttendanceMonthOpenNeon(date.slice(0, 7), executor);
  if (!Array.isArray(body.records) || body.records.length > 1000) throw new HttpError(400, 'records must be an array of at most 1,000 attendance records.');
  const records = body.records.map((record, index) => attendanceRecord(record, index));
  if (new Set(records.map((r) => r.employeeId)).size !== records.length) {
    throw new HttpError(400, 'Each employee may appear only once in an attendance submission.');
  }

  await withTransaction(executor, async (tx) => {
    for (const record of records) {
      const employee = await tx.queryOne('SELECT name FROM employees WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [record.employeeId]);
      if (!employee) throw new HttpError(404, `Active employee ${record.employeeId} was not found.`);
      const old = await tx.queryOne(
        `SELECT status, overtime_hours, notes, clock_in_time, clock_out_time
         FROM employee_daily_attendance WHERE employee_id = $1 AND work_date = $2`,
        [record.employeeId, date],
      );
      const split = splitManualOvertime(date, record.overtimeHours);
      await tx.execute(
        `INSERT INTO employee_daily_attendance (employee_id, work_date, status, overtime_hours,
           normal_overtime_hours, holiday_overtime_hours, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT(employee_id, work_date) DO UPDATE SET status = EXCLUDED.status,
           overtime_hours = CASE
             WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
               THEN employee_daily_attendance.overtime_hours
             ELSE EXCLUDED.overtime_hours
           END,
           normal_overtime_hours = CASE
             WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
               THEN employee_daily_attendance.normal_overtime_hours ELSE EXCLUDED.normal_overtime_hours
           END,
           holiday_overtime_hours = CASE
             WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
               THEN employee_daily_attendance.holiday_overtime_hours ELSE EXCLUDED.holiday_overtime_hours
           END,
           notes = EXCLUDED.notes`,
        [record.employeeId, date, record.status, record.overtimeHours, split.normalOvertimeHours, split.holidayOvertimeHours, record.notes],
      );
      await recordAuditAsync({
        tx,
        actorId,
        action: old ? 'update_attendance' : 'record_attendance',
        entityType: 'employee_attendance',
        entityId: String(record.employeeId),
        oldValues: old,
        newValues: {
          date, ...record,
          overtimeHours: old?.clock_in_time || old?.clock_out_time ? Number(old.overtime_hours) : record.overtimeHours,
        },
      });
    }
  });
  return getAttendanceNeon(date, executor);
}

export async function getMonthlyAttendanceNeon(monthValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const { month, start, end } = parseMonth(monthValue);
  const [year, monthNumber] = month.split('-').map(Number);
  const daysInMonth = new Date(year, monthNumber, 0).getDate();
  const employees = await executor.query(
    `SELECT id AS employee_id, name, COALESCE(department_label, department) AS department
     FROM employees
     WHERE active = 1 AND deleted_at IS NULL
     ORDER BY lower(COALESCE(department_label, department)), lower(name), id`,
  );
  const records = await executor.query(
    `SELECT attendance.employee_id, attendance.work_date AS date, attendance.status,
       attendance.overtime_hours, attendance.normal_overtime_hours, attendance.holiday_overtime_hours,
       attendance.notes, attendance.clock_in_time, attendance.clock_out_time, attendance.clock_out_admin_note,
       attendance.total_hours, attendance.regular_hours, attendance.overtime_status
     FROM employee_daily_attendance attendance
     JOIN employees employee ON employee.id = attendance.employee_id
     WHERE work_date >= $1 AND work_date < $2
       AND employee.active = 1 AND employee.deleted_at IS NULL
     ORDER BY attendance.work_date, attendance.employee_id`,
    [start, end],
  );
  return {
    month,
    daysInMonth,
    employees: employees.map((e) => ({ ...e, employee_id: Number(e.employee_id) })),
    records: records.map((r) => ({
      ...r,
      employee_id: Number(r.employee_id),
      overtime_hours: Number(r.overtime_hours ?? 0),
      normal_overtime_hours: Number(r.normal_overtime_hours ?? 0),
      holiday_overtime_hours: Number(r.holiday_overtime_hours ?? 0),
      total_hours: Number(r.total_hours ?? 0),
      regular_hours: Number(r.regular_hours ?? 0),
    })),
  };
}

export async function markAllPresentNeon(dateValue, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const date = isoDate(dateValue, 'date');
  if (!date) throw new HttpError(400, 'date is required.');
  await assertAttendanceMonthOpenNeon(date.slice(0, 7), executor);
  const employees = await executor.query('SELECT id FROM employees WHERE active = 1 AND deleted_at IS NULL ORDER BY id');
  await withTransaction(executor, async (tx) => {
    for (const employee of employees) {
      const empId = Number(employee.id);
      const old = await tx.queryOne(
        'SELECT status, overtime_hours, notes FROM employee_daily_attendance WHERE employee_id = $1 AND work_date = $2',
        [empId, date],
      );
      await tx.execute(
        `INSERT INTO employee_daily_attendance (employee_id, work_date, status, overtime_hours)
         VALUES ($1, $2, 'present', 0)
         ON CONFLICT(employee_id, work_date) DO UPDATE SET status = 'present'`,
        [empId, date],
      );
      await recordAuditAsync({
        tx,
        actorId,
        action: old ? 'update_attendance' : 'record_attendance',
        entityType: 'employee_attendance',
        entityId: String(empId),
        oldValues: old,
        newValues: { date, employeeId: empId, status: 'present', overtimeHours: Number(old?.overtime_hours ?? 0), notes: old?.notes ?? null },
      });
    }
  });
  return { success: true, count: employees.length, date };
}

export async function saveMonthlyAttendanceNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['month', 'records']);
  const { month, start, end } = parseMonth(body.month);
  if (!Array.isArray(body.records) || body.records.length > 31_000) {
    throw new HttpError(400, 'records must be an array of at most 31,000 attendance records.');
  }
  const records = body.records.map((record, index) => attendanceRecord(record, index, { includeDate: true }));
  if (records.some((record) => record.date < start || record.date >= end)) {
    throw new HttpError(400, 'Every attendance date must fall within the selected month.');
  }
  const keys = records.map((record) => `${record.employeeId}:${record.date}`);
  if (new Set(keys).size !== records.length) throw new HttpError(400, 'Each employee may appear only once per date.');
  await assertAttendanceMonthOpenNeon(month, executor);

  await withTransaction(executor, async (tx) => {
    for (const record of records) {
      const employee = await tx.queryOne('SELECT name FROM employees WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [record.employeeId]);
      if (!employee) throw new HttpError(404, `Active employee ${record.employeeId} was not found.`);
      const old = await tx.queryOne(
        'SELECT status, overtime_hours, notes, clock_in_time, clock_out_time FROM employee_daily_attendance WHERE employee_id = $1 AND work_date = $2',
        [record.employeeId, record.date],
      );
      const split = splitManualOvertime(record.date, record.overtimeHours);
      await tx.execute(
        `INSERT INTO employee_daily_attendance (employee_id, work_date, status, overtime_hours,
           normal_overtime_hours, holiday_overtime_hours, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT(employee_id, work_date) DO UPDATE SET status = EXCLUDED.status,
           overtime_hours = CASE
             WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
               THEN employee_daily_attendance.overtime_hours ELSE EXCLUDED.overtime_hours
           END,
           normal_overtime_hours = CASE
             WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
               THEN employee_daily_attendance.normal_overtime_hours ELSE EXCLUDED.normal_overtime_hours
           END,
           holiday_overtime_hours = CASE
             WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
               THEN employee_daily_attendance.holiday_overtime_hours ELSE EXCLUDED.holiday_overtime_hours
           END,
           notes = EXCLUDED.notes`,
        [record.employeeId, record.date, record.status, record.overtimeHours, split.normalOvertimeHours, split.holidayOvertimeHours, record.notes],
      );
      await recordAuditAsync({
        tx,
        actorId,
        action: old ? 'update_attendance' : 'record_attendance',
        entityType: 'employee_attendance',
        entityId: String(record.employeeId),
        oldValues: old,
        newValues: {
          date: record.date, ...record,
          overtimeHours: old?.clock_in_time || old?.clock_out_time ? Number(old.overtime_hours) : record.overtimeHours,
        },
      });
    }
  });
  return getMonthlyAttendanceNeon(month, executor);
}

async function activeEmployeeNeon(employeeId, executor) {
  const id = positiveId(employeeId, 'employeeId');
  const employee = await executor.queryOne('SELECT id, name FROM employees WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [id]);
  if (!employee) throw new HttpError(404, 'Active employee was not found.');
  return { ...employee, id: Number(employee.id) };
}

export async function listEmployeeToolsNeon(employeeId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const employee = await activeEmployeeNeon(employeeId, executor);
  const rows = await executor.query(
    `SELECT id, employee_id, tool_name, serial_number, issued_at, returned_at, notes
     FROM employee_tool_custody WHERE employee_id = $1 ORDER BY issued_at DESC, id DESC`,
    [employee.id],
  );
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    employee_id: Number(r.employee_id),
    issued_at: toIsoString(r.issued_at),
    returned_at: toIsoString(r.returned_at),
  }));
}

export async function issueEmployeeToolNeon(employeeId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const employee = await activeEmployeeNeon(employeeId, executor);
  const body = requireObject(input);
  allowOnlyKeys(body, ['tool_name', 'serial_number', 'notes', 'toolName', 'serialNumber']);
  const toolName = requireText(body.tool_name ?? body.toolName, 'tool_name', { maxLength: 160 });
  const serialNumber = optionalText(body.serial_number ?? body.serialNumber, 'serial_number', { maxLength: 120 });
  const notes = optionalText(body.notes, 'notes', { maxLength: 1000 });

  const row = await withTransaction(executor, async (tx) => {
    const created = await tx.queryOne(
      `INSERT INTO employee_tool_custody (employee_id, tool_name, serial_number, notes)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [employee.id, toolName, serialNumber, notes],
    );
    await recordAuditAsync({
      tx,
      actorId,
      action: 'issue_tool',
      entityType: 'employee_tool_custody',
      entityId: String(created.id),
      newValues: { employee_id: employee.id, tool_name: toolName, serial_number: serialNumber, notes },
    });
    return created;
  });
  return { ...row, id: Number(row.id), employee_id: Number(row.employee_id), issued_at: toIsoString(row.issued_at), returned_at: toIsoString(row.returned_at) };
}

export async function returnEmployeeToolNeon(toolId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(toolId, 'toolId');
  const tool = await executor.queryOne('SELECT * FROM employee_tool_custody WHERE id = $1', [id]);
  if (!tool) throw new HttpError(404, 'Tool custody record was not found.');
  if (tool.returned_at) throw new HttpError(409, 'This tool has already been returned.');

  const row = await withTransaction(executor, async (tx) => {
    const updated = await tx.queryOne(
      'UPDATE employee_tool_custody SET returned_at = NOW() WHERE id = $1 AND returned_at IS NULL RETURNING *',
      [id],
    );
    await recordAuditAsync({
      tx,
      actorId,
      action: 'return_tool',
      entityType: 'employee_tool_custody',
      entityId: String(id),
      oldValues: { returned_at: null },
      newValues: { returned_at: toIsoString(updated.returned_at) },
    });
    return updated;
  });
  return { ...row, id: Number(row.id), employee_id: Number(row.employee_id), issued_at: toIsoString(row.issued_at), returned_at: toIsoString(row.returned_at) };
}

async function payrollDetailMapsNeon(month, executor) {
  const [adjustments, advances] = await Promise.all([
    executor.query(
      `SELECT employee_id, kind, amount_cents, description, created_at
       FROM employee_payroll_adjustments WHERE month_year = $1 AND deleted_at IS NULL ORDER BY id`,
      [month],
    ),
    executor.query(
      `SELECT id, employee_id, amount_cents, notes, created_at
       FROM employee_salary_advances WHERE month_year = $1 AND settled_at IS NULL ORDER BY id`,
      [month],
    ),
  ]);
  const adjustmentMap = new Map();
  for (const row of adjustments) {
    const empId = Number(row.employee_id);
    if (!adjustmentMap.has(empId)) adjustmentMap.set(empId, []);
    adjustmentMap.get(empId).push({ ...row, employee_id: empId, amount_cents: Number(row.amount_cents), created_at: toIsoString(row.created_at) });
  }
  const advanceMap = new Map();
  for (const row of advances) {
    const empId = Number(row.employee_id);
    if (!advanceMap.has(empId)) advanceMap.set(empId, []);
    advanceMap.get(empId).push({ ...row, id: Number(row.id), employee_id: empId, amount_cents: Number(row.amount_cents), created_at: toIsoString(row.created_at) });
  }
  return { adjustmentMap, advanceMap };
}

async function calculateDraftPayrollNeon(monthValue, executor) {
  const { month, start, end } = parseMonth(monthValue);
  const detailMaps = await payrollDetailMapsNeon(month, executor);
  const existingRun = await executor.queryOne('SELECT * FROM payroll_runs WHERE month_year = $1', [month]);
  if (existingRun?.status === 'finalized') {
    const rawLines = await executor.query(
      `SELECT line.*, COALESCE(line.employee_name, employee.name) AS name,
         COALESCE(line.department, COALESCE(employee.department_label, employee.department)) AS department
       FROM payroll_lines line
       JOIN employees employee ON employee.id = line.employee_id
       WHERE line.run_id = $1 ORDER BY lower(employee.name), employee.id`,
      [existingRun.id],
    );
    const lines = rawLines.map((line) => {
      const empId = Number(line.employee_id);
      return {
        ...line,
        id: Number(line.id),
        run_id: Number(line.run_id),
        employee_id: empId,
        base_salary_cents: Number(line.base_salary_cents ?? 0),
        present_days: Number(line.present_days ?? 0),
        absent_days: Number(line.absent_days ?? 0),
        overtime_hours: Number(line.overtime_hours ?? 0),
        overtime_amount_cents: Number(line.overtime_amount_cents ?? 0),
        deductions_cents: Number(line.deductions_cents ?? 0),
        net_salary_cents: Number(line.net_salary_cents ?? 0),
        bonus_cents: Number(line.bonus_cents ?? 0),
        advances_cents: Number(line.advances_cents ?? 0),
        normal_overtime_hours: Number(line.normal_overtime_hours ?? 0),
        holiday_overtime_hours: Number(line.holiday_overtime_hours ?? 0),
        normal_overtime_amount_cents: Number(line.normal_overtime_amount_cents ?? 0),
        holiday_overtime_amount_cents: Number(line.holiday_overtime_amount_cents ?? 0),
        absence_deduction_cents: Number(line.absence_deduction_cents ?? 0),
        other_deductions_cents: Number(line.other_deductions_cents ?? 0),
        adjustments: detailMaps.adjustmentMap.get(empId) ?? [],
        advance_details: detailMaps.advanceMap.get(empId) ?? [],
      };
    });
    const linkCountRow = await executor.queryOne('SELECT COUNT(*)::int AS c FROM payroll_line_advances WHERE payroll_run_id = $1', [existingRun.id]);
    const advanceLinkCount = Number(linkCountRow?.c ?? 0);
    return {
      run: {
        ...existingRun,
        id: Number(existingRun.id),
        finalized_at: toIsoString(existingRun.finalized_at),
        disbursed_at: toIsoString(existingRun.disbursed_at),
        reconciled_at: toIsoString(existingRun.reconciled_at),
      },
      month,
      lines,
      totals: {
        total_base_cents: Number(existingRun.total_base_cents),
        total_overtime_cents: Number(existingRun.total_overtime_cents),
        total_deductions_cents: Number(existingRun.total_deductions_cents),
        total_bonus_cents: Number(existingRun.total_bonus_cents),
        total_advances_cents: Number(existingRun.total_advances_cents),
        net_total_cents: Number(existingRun.net_total_cents),
      },
      pending_overtime_count: 0,
      finalized: true,
      disbursed: Boolean(existingRun.disbursed_at),
      disbursed_at: toIsoString(existingRun.disbursed_at),
      disbursed_treasury_entry_id: existingRun.disbursed_treasury_entry_id ? Number(existingRun.disbursed_treasury_entry_id) : null,
      needs_reconciliation: Number(existingRun.total_advances_cents) > 0 && advanceLinkCount === 0,
      reconciled_at: toIsoString(existingRun.reconciled_at),
      advance_link_count: advanceLinkCount,
    };
  }

  const employees = await executor.query(
    `SELECT id, name, COALESCE(department_label, department) AS department, base_salary_cents AS monthly_salary_cents,
       daily_rate_cents, phone, job_title
     FROM employees WHERE active = 1 AND deleted_at IS NULL ORDER BY lower(name), id`,
  );
  const attendance = await executor.query(
    `SELECT employee_id,
       SUM(CASE WHEN status IN ('present', 'late') THEN 1 ELSE 0 END)::int AS present_days,
       SUM(CASE WHEN status = 'absent' THEN 1 ELSE 0 END)::int AS absent_days,
       COALESCE(SUM(CASE WHEN (clock_in_time IS NULL AND clock_out_time IS NULL) OR overtime_status = 'approved'
         THEN CASE WHEN normal_overtime_hours + holiday_overtime_hours > 0 THEN normal_overtime_hours
           WHEN EXTRACT(DOW FROM work_date::date) = 5 THEN 0 ELSE overtime_hours END ELSE 0 END), 0) AS normal_overtime_hours,
       COALESCE(SUM(CASE WHEN (clock_in_time IS NULL AND clock_out_time IS NULL) OR overtime_status = 'approved'
         THEN CASE WHEN normal_overtime_hours + holiday_overtime_hours > 0 THEN holiday_overtime_hours
           WHEN EXTRACT(DOW FROM work_date::date) = 5 THEN overtime_hours ELSE 0 END ELSE 0 END), 0) AS holiday_overtime_hours
     FROM employee_daily_attendance WHERE work_date >= $1 AND work_date < $2 GROUP BY employee_id`,
    [start, end],
  );
  const pendingRow = await executor.queryOne(
    `SELECT COUNT(*)::int AS count FROM employee_daily_attendance
     WHERE work_date >= $1 AND work_date < $2 AND overtime_status = 'pending'`,
    [start, end],
  );
  const pendingOvertimeCount = Number(pendingRow?.count ?? 0);
  const byEmployee = new Map(attendance.map((row) => [Number(row.employee_id), row]));
  const adjustments = await executor.query(
    `SELECT employee_id,
       COALESCE(SUM(CASE WHEN kind = 'bonus' THEN amount_cents ELSE 0 END), 0) AS bonus_cents,
       COALESCE(SUM(CASE WHEN kind = 'deduction' THEN amount_cents ELSE 0 END), 0) AS other_deductions_cents
     FROM employee_payroll_adjustments
     WHERE month_year = $1 AND deleted_at IS NULL GROUP BY employee_id`,
    [month],
  );
  const adjustmentsByEmployee = new Map(adjustments.map((row) => [Number(row.employee_id), row]));
  const advances = await executor.query(
    `SELECT employee_id, COALESCE(SUM(amount_cents), 0) AS advances_cents
     FROM employee_salary_advances WHERE month_year = $1 AND settled_at IS NULL GROUP BY employee_id`,
    [month],
  );
  const advancesByEmployee = new Map(advances.map((row) => [Number(row.employee_id), row]));

  const lines = employees.map((employee) => {
    const empId = Number(employee.id);
    const record = byEmployee.get(empId) ?? {
      present_days: 0, absent_days: 0, normal_overtime_hours: 0, holiday_overtime_hours: 0,
    };
    const adjustment = adjustmentsByEmployee.get(empId) ?? { bonus_cents: 0, other_deductions_cents: 0 };
    const advance = advancesByEmployee.get(empId)?.advances_cents ?? 0;
    const baseSalaryCents = Number(employee.monthly_salary_cents);
    const dailyRateCents = Math.round(baseSalaryCents / 26);
    const normalOvertimeHours = Number(record.normal_overtime_hours);
    const holidayOvertimeHours = Number(record.holiday_overtime_hours);
    const normalOvertimeAmountCents = Math.round(normalOvertimeHours * baseSalaryCents / 234 * 1.5);
    const holidayOvertimeAmountCents = Math.round(holidayOvertimeHours * baseSalaryCents / 234 * 2);
    const overtimeAmountCents = normalOvertimeAmountCents + holidayOvertimeAmountCents;
    const absenceDeductionCents = Math.min(baseSalaryCents, Math.round(Number(record.absent_days) * dailyRateCents));
    const otherDeductionsCents = Number(adjustment.other_deductions_cents);
    const bonusCents = Number(adjustment.bonus_cents);
    const advancesCents = Number(advance);
    const deductionsCents = absenceDeductionCents + otherDeductionsCents + advancesCents;
    const netSalaryCents = baseSalaryCents - deductionsCents + overtimeAmountCents + bonusCents;
    if (![baseSalaryCents, normalOvertimeAmountCents, holidayOvertimeAmountCents, overtimeAmountCents,
      absenceDeductionCents, otherDeductionsCents, bonusCents, advancesCents, deductionsCents, netSalaryCents].every(Number.isSafeInteger)) {
      throw new HttpError(400, `Payroll for ${employee.name} exceeds the safe cents range.`);
    }
    if (netSalaryCents < 0) {
      throw new HttpError(409, `Payroll for ${employee.name} has deductions and advances greater than earnings; adjust the settlement before finalizing.`);
    }
    return {
      employee_id: empId, name: employee.name, department: employee.department,
      base_salary_cents: baseSalaryCents,
      present_days: Number(record.present_days), absent_days: Number(record.absent_days),
      normal_overtime_hours: normalOvertimeHours, holiday_overtime_hours: holidayOvertimeHours,
      overtime_hours: normalOvertimeHours + holidayOvertimeHours,
      normal_overtime_amount_cents: normalOvertimeAmountCents,
      holiday_overtime_amount_cents: holidayOvertimeAmountCents,
      overtime_amount_cents: overtimeAmountCents,
      absence_deduction_cents: absenceDeductionCents,
      other_deductions_cents: otherDeductionsCents,
      deductions_cents: deductionsCents,
      bonus_cents: bonusCents,
      advances_cents: advancesCents,
      net_salary_cents: netSalaryCents,
      adjustments: detailMaps.adjustmentMap.get(empId) ?? [],
      advance_details: detailMaps.advanceMap.get(empId) ?? [],
    };
  });

  const sum = (key) => lines.reduce((total, line) => total + BigInt(line[key]), 0n);
  const totals = {
    total_base_cents: sum('base_salary_cents'),
    total_overtime_cents: sum('overtime_amount_cents'),
    total_deductions_cents: sum('deductions_cents'),
    total_bonus_cents: sum('bonus_cents'),
    total_advances_cents: sum('advances_cents'),
    net_total_cents: sum('net_salary_cents'),
  };
  for (const [key, value] of Object.entries(totals)) {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new HttpError(400, `Payroll ${key} exceeds the safe cents range.`);
    totals[key] = Number(value);
  }
  return {
    run: existingRun ? { ...existingRun, id: Number(existingRun.id) } : null,
    month,
    lines,
    totals,
    pending_overtime_count: pendingOvertimeCount,
    finalized: false,
    disbursed: false,
    disbursed_at: null,
    disbursed_treasury_entry_id: null,
    needs_reconciliation: false,
    reconciled_at: null,
    advance_link_count: 0,
  };
}

export async function getPayrollNeon(monthValue, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return calculateDraftPayrollNeon(monthValue, executor);
}

export async function createEmployeeAdvanceNeon(employeeIdValue, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const employeeId = positiveId(employeeIdValue, 'employeeId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['month', 'amountCents', 'notes']);
  const { month } = parseMonth(body.month);
  const amountCents = nonNegativeInteger(body.amountCents, 'amountCents');
  if (amountCents < 1) throw new HttpError(400, 'amountCents must be greater than zero.');
  const notes = optionalText(body.notes, 'notes', { maxLength: 1000 });
  await assertAttendanceMonthOpenNeon(month, executor);

  return withTransaction(executor, async (tx) => {
    const entryDate = new Date().toISOString().slice(0, 10);
    await assertOperationalLedgerEventReadyNeon('salary_advance', entryDate, tx);
    const employee = await tx.queryOne('SELECT id, name FROM employees WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [employeeId]);
    if (!employee) throw new HttpError(404, 'Active employee was not found.');
    await assertCashAvailableNeon(amountCents, tx);
    const entryId = await insertTreasuryEntryNeon({
      executor: tx,
      kind: 'expense',
      category: 'سلفة راتب',
      amountCents,
      employeeId,
      reference: `Salary advance ${month}`,
      notes,
      actorId,
    });
    const inserted = await tx.queryOne(
      `INSERT INTO employee_salary_advances
        (employee_id, month_year, amount_cents, treasury_entry_id, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [employeeId, month, amountCents, entryId, notes, actorId],
    );
    const id = Number(inserted.id);
    const entryRow = await tx.queryOne("SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS entry_date FROM treasury_entries WHERE id = $1", [entryId]);
    await postOperationalLedgerEventNeon({
      eventKey: 'salary_advance',
      sourceId: id,
      sourceKey: `salary_advance:${id}`,
      entryDate: entryRow.entry_date,
      description: `سلفة راتب ${month} للموظف ${employee.name}`,
      actorId,
      amounts: { amountCents },
    }, tx);
    await recordAuditAsync({
      tx,
      actorId,
      action: 'salary_advance',
      entityType: 'employee_salary_advance',
      entityId: String(id),
      newValues: { employee_id: employeeId, month, amount_cents: amountCents, treasury_entry_id: entryId, notes },
    });
    return {
      ...inserted,
      id,
      employee_id: Number(inserted.employee_id),
      amount_cents: Number(inserted.amount_cents),
      treasury_entry_id: Number(inserted.treasury_entry_id),
      created_at: toIsoString(inserted.created_at),
      settled_at: toIsoString(inserted.settled_at),
    };
  });
}

export async function createPayrollAdjustmentNeon(employeeIdValue, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const employeeId = positiveId(employeeIdValue, 'employeeId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['month', 'kind', 'amountCents', 'description']);
  const { month } = parseMonth(body.month);
  if (!['bonus', 'deduction'].includes(body.kind)) throw new HttpError(400, 'kind must be bonus or deduction.');
  const amountCents = nonNegativeInteger(body.amountCents, 'amountCents');
  if (amountCents < 1) throw new HttpError(400, 'amountCents must be greater than zero.');
  const description = requireText(body.description, 'description', { maxLength: 500 });
  await assertAttendanceMonthOpenNeon(month, executor);

  return withTransaction(executor, async (tx) => {
    const employee = await tx.queryOne('SELECT id FROM employees WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [employeeId]);
    if (!employee) throw new HttpError(404, 'Active employee was not found.');
    const created = await tx.queryOne(
      `INSERT INTO employee_payroll_adjustments
        (employee_id, month_year, kind, amount_cents, description, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [employeeId, month, body.kind, amountCents, description, actorId],
    );
    const adjustmentId = Number(created.id);
    await recordAuditAsync({
      tx,
      actorId,
      action: `payroll_${body.kind}`,
      entityType: 'employee_payroll_adjustment',
      entityId: String(adjustmentId),
      newValues: { employee_id: employeeId, month, kind: body.kind, amount_cents: amountCents, description },
    });
    return {
      ...created,
      id: adjustmentId,
      employee_id: Number(created.employee_id),
      amount_cents: Number(created.amount_cents),
      created_at: toIsoString(created.created_at),
    };
  });
}

export async function finalizePayrollNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['month']);
  const draft = await calculateDraftPayrollNeon(body.month, executor);
  if (draft.finalized) throw new HttpError(409, `Payroll for ${draft.month} has already been finalized.`);
  if (draft.pending_overtime_count > 0) {
    throw new HttpError(409, `Review ${draft.pending_overtime_count} pending overtime record(s) before finalizing payroll for ${draft.month}.`);
  }
  const { start, end } = parseMonth(draft.month);
  const accrualDate = new Date(new Date(`${end}T00:00:00.000Z`).getTime() - 86_400_000).toISOString().slice(0, 10);

  await withTransaction(executor, async (tx) => {
    await assertOperationalLedgerEventReadyNeon('payroll_accrual', accrualDate, tx);
    const pendingRow = await tx.queryOne(
      `SELECT COUNT(*)::int AS count FROM employee_daily_attendance
       WHERE work_date >= $1 AND work_date < $2 AND overtime_status = 'pending'`,
      [start, end],
    );
    const pendingOvertime = Number(pendingRow?.count ?? 0);
    if (pendingOvertime > 0) {
      throw new HttpError(409, `Review ${pendingOvertime} pending overtime record(s) before finalizing payroll for ${draft.month}.`);
    }
    const existing = draft.run?.id;
    let id;
    if (existing) {
      await tx.execute(
        `UPDATE payroll_runs SET total_base_cents = $1, total_overtime_cents = $2,
           total_deductions_cents = $3, total_bonus_cents = $4, total_advances_cents = $5, net_total_cents = $6 WHERE id = $7`,
        [
          draft.totals.total_base_cents, draft.totals.total_overtime_cents,
          draft.totals.total_deductions_cents, draft.totals.total_bonus_cents,
          draft.totals.total_advances_cents, draft.totals.net_total_cents, existing,
        ],
      );
      await tx.execute('DELETE FROM payroll_lines WHERE run_id = $1', [existing]);
      id = existing;
    } else {
      const result = await tx.queryOne(
        `INSERT INTO payroll_runs (month_year, total_base_cents, total_overtime_cents,
           total_deductions_cents, total_bonus_cents, total_advances_cents, net_total_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [
          draft.month, draft.totals.total_base_cents, draft.totals.total_overtime_cents,
          draft.totals.total_deductions_cents, draft.totals.total_bonus_cents,
          draft.totals.total_advances_cents, draft.totals.net_total_cents,
        ],
      );
      id = Number(result.id);
    }

    await tx.execute('DELETE FROM payroll_line_advances WHERE payroll_run_id = $1', [id]);
    for (const line of draft.lines) {
      const insertedLine = await tx.queryOne(
        `INSERT INTO payroll_lines (run_id, employee_id, base_salary_cents, present_days, absent_days,
           overtime_hours, overtime_amount_cents, deductions_cents, net_salary_cents, normal_overtime_hours,
           holiday_overtime_hours, normal_overtime_amount_cents, holiday_overtime_amount_cents, bonus_cents,
           advances_cents, absence_deduction_cents, other_deductions_cents, employee_name, department)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
         RETURNING id`,
        [
          id, line.employee_id, line.base_salary_cents, line.present_days, line.absent_days, line.overtime_hours,
          line.overtime_amount_cents, line.deductions_cents, line.net_salary_cents, line.normal_overtime_hours,
          line.holiday_overtime_hours, line.normal_overtime_amount_cents, line.holiday_overtime_amount_cents,
          line.bonus_cents, line.advances_cents, line.absence_deduction_cents, line.other_deductions_cents,
          line.name, line.department,
        ],
      );
      const lineId = Number(insertedLine.id);
      let linkedCents = 0;
      for (const advance of line.advance_details ?? []) {
        await tx.execute(
          `INSERT INTO payroll_line_advances (payroll_run_id, payroll_line_id, advance_id, amount_cents)
           VALUES ($1, $2, $3, $4)`,
          [id, lineId, advance.id, advance.amount_cents],
        );
        linkedCents += Number(advance.amount_cents);
      }
      if (linkedCents !== Number(line.advances_cents)) {
        throw new HttpError(409, `Advance binding for ${line.name} does not match the payroll line.`, {
          apiCode: 'PAYROLL_ADVANCE_MISMATCH',
        });
      }
    }

    await tx.execute(
      `UPDATE payroll_runs SET status = 'finalized', finalized_at = NOW(),
         reconciled_at = NULL, reconciled_by = NULL, reconcile_reason = NULL WHERE id = $1`,
      [id],
    );
    const grossCents = draft.totals.total_base_cents + draft.totals.total_overtime_cents + draft.totals.total_bonus_cents;
    const deductionsCents = grossCents - draft.totals.total_advances_cents - draft.totals.net_total_cents;
    if (!Number.isSafeInteger(grossCents) || deductionsCents < 0 || !Number.isSafeInteger(deductionsCents)) {
      throw new HttpError(409, `Payroll for ${draft.month} cannot be represented as balanced ledger amounts.`);
    }
    await postOperationalLedgerEventNeon({
      eventKey: 'payroll_accrual',
      sourceId: id,
      sourceKey: `payroll_accrual:run:${id}`,
      entryDate: accrualDate,
      description: `استحقاق رواتب ${draft.month}`,
      actorId,
      amounts: {
        grossCents,
        netCents: draft.totals.net_total_cents,
        advancesCents: draft.totals.total_advances_cents,
        deductionsCents,
      },
    }, tx);
    await recordAuditAsync({
      tx,
      actorId,
      action: 'finalize_payroll',
      entityType: 'payroll_run',
      entityId: String(id),
      newValues: { month: draft.month, ...draft.totals, employee_count: draft.lines.length },
    });
  });

  return calculateDraftPayrollNeon(draft.month, executor);
}

export async function disbursePayrollNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['month']);
  const { month } = parseMonth(body.month);

  return withTransaction(executor, async (tx) => {
    const run = await tx.queryOne('SELECT * FROM payroll_runs WHERE month_year = $1', [month]);
    if (!run) throw new HttpError(404, `No payroll run for ${month}.`);
    if (run.status !== 'finalized') throw new HttpError(409, `Payroll for ${month} must be accrued (finalized) before disbursement.`);
    if (run.disbursed_at) throw new HttpError(409, `Payroll for ${month} has already been disbursed.`);
    await assertOperationalLedgerEventReadyNeon('payroll_disbursement', new Date().toISOString().slice(0, 10), tx);
    const lines = await tx.query('SELECT * FROM payroll_lines WHERE run_id = $1 ORDER BY id', [run.id]);
    const netTotal = Number(run.net_total_cents);
    if (netTotal < 0) throw new HttpError(409, `Payroll for ${month} has a negative net total.`);

    const links = await tx.query(
      `SELECT link.*, advance.employee_id, advance.settled_at
       FROM payroll_line_advances link
       JOIN employee_salary_advances advance ON advance.id = link.advance_id
       WHERE link.payroll_run_id = $1 ORDER BY link.id`,
      [run.id],
    );
    const linkedCents = links.reduce((total, link) => total + Number(link.amount_cents), 0);
    const advanceTotal = Number(run.total_advances_cents ?? 0);
    if (advanceTotal > 0 && links.length === 0) {
      throw new HttpError(409, `Payroll for ${month} was accrued before advance binding existed; reconcile it before disbursement.`, {
        apiCode: 'PAYROLL_RECONCILIATION_REQUIRED',
      });
    }
    if (linkedCents !== advanceTotal) {
      throw new HttpError(409, `Payroll for ${month} advance binding (${linkedCents}) does not match the run total (${advanceTotal}).`, {
        apiCode: 'PAYROLL_ADVANCE_MISMATCH',
      });
    }
    const alreadySettled = links.find((link) => link.settled_at);
    if (alreadySettled) {
      throw new HttpError(409, `Advance ${alreadySettled.advance_id} was already settled by another payroll run.`, {
        apiCode: 'PAYROLL_ADVANCE_ALREADY_SETTLED',
      });
    }

    await assertCashAvailableNeon(netTotal, tx);
    const entryId = await insertTreasuryEntryNeon({
      executor: tx,
      kind: 'expense',
      category: 'صرف رواتب',
      amountCents: netTotal,
      reference: `Payroll ${month}`,
      notes: `صرف رواتب ${month}`,
      actorId,
    });
    const entryRow = await tx.queryOne("SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS entry_date FROM treasury_entries WHERE id = $1", [entryId]);
    await postOperationalLedgerEventNeon({
      eventKey: 'payroll_disbursement',
      sourceId: entryId,
      sourceKey: `payroll_disbursement:treasury:${entryId}`,
      entryDate: entryRow.entry_date,
      description: `صرف رواتب ${month}`,
      actorId,
      amounts: { amountCents: netTotal },
    }, tx);
    await tx.execute('UPDATE payroll_runs SET disbursed_at = NOW(), disbursed_treasury_entry_id = $1 WHERE id = $2', [entryId, run.id]);

    let settledCount = 0;
    for (const link of links) {
      const res = await tx.execute(
        'UPDATE employee_salary_advances SET settled_at = NOW() WHERE id = $1 AND settled_at IS NULL',
        [link.advance_id],
      );
      settledCount += res.rowCount;
    }
    if (settledCount !== links.length) {
      throw new HttpError(409, 'Payroll advance settlement changed concurrently; the disbursement was rolled back.', {
        apiCode: 'PAYROLL_ADVANCE_ALREADY_SETTLED',
      });
    }
    await recordAuditAsync({
      tx,
      actorId,
      action: 'disburse_payroll',
      entityType: 'payroll_run',
      entityId: String(run.id),
      newValues: { month, net_total_cents: netTotal, treasury_entry_id: entryId, employee_count: lines.length },
    });
    return {
      disbursed: true,
      month,
      treasuryEntryId: entryId,
      net_total_cents: netTotal,
      payslips: lines.map((l) => ({
        employee_id: Number(l.employee_id),
        name: l.employee_name,
        department: l.department,
        base_salary_cents: Number(l.base_salary_cents),
        absent_days: Number(l.absent_days),
        absence_deduction_cents: Number(l.absence_deduction_cents),
        normal_overtime_hours: Number(l.normal_overtime_hours),
        holiday_overtime_hours: Number(l.holiday_overtime_hours),
        normal_overtime_amount_cents: Number(l.normal_overtime_amount_cents),
        holiday_overtime_amount_cents: Number(l.holiday_overtime_amount_cents),
        bonus_cents: Number(l.bonus_cents),
        other_deductions_cents: Number(l.other_deductions_cents),
        advances_cents: Number(l.advances_cents),
        net_salary_cents: Number(l.net_salary_cents),
      })),
    };
  });
}

export async function reconcilePayrollAdvancesNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['month', 'reason']);
  const { month } = parseMonth(body.month);
  const reason = requireText(body.reason, 'reason', { maxLength: 500 });

  return withTransaction(executor, async (tx) => {
    const run = await tx.queryOne('SELECT * FROM payroll_runs WHERE month_year = $1', [month]);
    if (!run) throw new HttpError(404, `No payroll run for ${month}.`);
    if (run.status !== 'finalized') throw new HttpError(409, `Payroll for ${month} must be accrued before reconciliation.`);
    if (run.disbursed_at) throw new HttpError(409, `Payroll for ${month} has already been disbursed.`);
    const linkRow = await tx.queryOne('SELECT COUNT(*)::int AS c FROM payroll_line_advances WHERE payroll_run_id = $1', [run.id]);
    if (Number(linkRow?.c ?? 0) > 0) {
      throw new HttpError(409, `Payroll for ${month} already has advance bindings.`, { apiCode: 'PAYROLL_RECONCILIATION_NOT_REQUIRED' });
    }
    const lines = await tx.query('SELECT * FROM payroll_lines WHERE run_id = $1 ORDER BY id', [run.id]);
    let bound = 0;
    const problems = [];
    for (const line of lines) {
      const expected = Number(line.advances_cents ?? 0);
      if (expected === 0) continue;
      const advances = await tx.query(
        `SELECT id, amount_cents FROM employee_salary_advances
         WHERE employee_id = $1 AND month_year = $2 AND settled_at IS NULL
           AND id NOT IN (SELECT advance_id FROM payroll_line_advances)
         ORDER BY id`,
        [line.employee_id, month],
      );
      let sum = 0;
      for (const advance of advances) {
        if (sum + Number(advance.amount_cents) > expected) continue;
        await tx.execute(
          'INSERT INTO payroll_line_advances (payroll_run_id, payroll_line_id, advance_id, amount_cents) VALUES ($1, $2, $3, $4)',
          [run.id, line.id, advance.id, advance.amount_cents],
        );
        sum += Number(advance.amount_cents);
        bound += 1;
      }
      if (sum !== expected) {
        problems.push({ employee_id: Number(line.employee_id), expected, bound: sum });
      }
    }
    if (problems.length > 0) {
      throw new HttpError(409, 'Advance reconciliation could not match every line; correct the advances first.', {
        apiCode: 'PAYROLL_RECONCILIATION_MISMATCH',
        details: problems,
      });
    }
    await tx.execute(
      'UPDATE payroll_runs SET reconciled_at = NOW(), reconciled_by = $1, reconcile_reason = $2 WHERE id = $3',
      [actorId, reason, run.id],
    );
    await recordAuditAsync({
      tx,
      actorId,
      action: 'reconcile_payroll_advances',
      entityType: 'payroll_run',
      entityId: String(run.id),
      newValues: { month, reason, bound_advances: bound },
    });
    return { month, boundAdvances: bound, reconciled: true };
  });
}
