import { db } from '../../database/connection.js';
import { recordAudit } from '../audit.js';
import { assertCashAvailable, insertTreasuryEntry } from '../finance/treasury.service.js';
import {
  assertOperationalLedgerEventReady,
  postOperationalLedgerEvent,
} from '../finance/operational-ledger.service.js';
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
    department: row.department_label || row.department,
    monthly_salary_cents: row.base_salary_cents,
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
  if (!partial || normalized.name !== undefined) result.name = requireText(normalized.name, 'name', { maxLength: 160 });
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

export function listEmployees(department, database = db, { includeInactive = false, includeLoginUsers = false } = {}) {
  const parameters = [];
  const filters = ['deleted_at IS NULL'];
  if (!includeInactive) filters.push('active = 1');
  // Account-linked profiles remain part of attendance/payroll, but should not
  // appear as ordinary staff choices on custody, sales, and order selectors.
  if (!includeLoginUsers) filters.push('can_login = 0');
  if (department !== undefined && department !== '') {
    const normalized = requireText(department, 'department', { maxLength: 80 });
    if (!DEPARTMENTS.includes(normalized)) throw new HttpError(400, `department must be one of: ${DEPARTMENTS.join(', ')}.`);
    filters.push('(department = ? OR department_label = ?)');
    const storedDepartment = normalized === 'Management' ? 'Administration' : normalized === 'Sales' ? 'Finance' : normalized;
    parameters.push(storedDepartment, ['Management', 'Sales'].includes(normalized) ? normalized : null);
  }
  return database.prepare(`
    SELECT id, name, department, department_label, job_title, phone, national_id, hire_date,
      base_salary_cents, daily_rate_cents, can_login, user_id, active, created_at, deleted_at
    FROM employees WHERE ${filters.join(' AND ')}
    ORDER BY department_label, department, name COLLATE NOCASE, id
  `).all(...parameters).map(mapEmployee);
}

export function createEmployee(input, actorId = null, database = db) {
  const employee = employeeInput(input);
  const stored = employee.department;
  const result = database.transaction(() => {
    const insert = database.prepare(`
      INSERT INTO employees (name, department, department_label, job_title, phone, national_id, hire_date,
        base_salary_cents, daily_rate_cents, active)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(employee.name, stored.department, stored.departmentLabel, employee.job_title, employee.phone,
      employee.national_id, employee.hire_date, employee.monthly_salary_cents, employee.daily_rate_cents, employee.active ?? 1);
    const id = Number(insert.lastInsertRowid);
    recordAudit({ database, actorId, action: 'create', entityType: 'employee', entityId: id,
      newValues: { ...employee, department: stored.departmentLabel ?? stored.department } });
    return id;
  }).immediate();
  return listEmployees(undefined, database, { includeInactive: true, includeLoginUsers: true })
    .find((employeeRow) => employeeRow.id === result);
}

function revokeLinkedLogin(employee, actorId, database) {
  if (!employee.user_id) return;
  const user = database.prepare('SELECT id, active, deleted_at FROM users WHERE id = ?').get(employee.user_id);
  if (!user) return;
  if (!user.deleted_at && user.active !== 0) {
    database.prepare('UPDATE users SET active = 0, is_online = 0 WHERE id = ?').run(user.id);
  }
  const revokedSessions = database.prepare(`
    UPDATE sessions SET revoked_at = CURRENT_TIMESTAMP WHERE user_id = ? AND revoked_at IS NULL
  `).run(user.id).changes;
  if (user.active !== 0 || revokedSessions > 0) {
    recordAudit({ database, actorId, action: 'employee_login_revoked',
      entityType: 'user', entityId: user.id,
      oldValues: { active: user.active, open_sessions: revokedSessions },
      newValues: { active: 0, revoked_sessions: revokedSessions } });
  }
}

export function updateEmployee(employeeId, input, actorId = null, database = db) {
  const id = positiveId(employeeId, 'employeeId');
  const changes = employeeInput(input, { partial: true });
  if (!Object.keys(changes).length) throw new HttpError(400, 'At least one employee field must be provided.');
  const current = database.prepare('SELECT * FROM employees WHERE id = ? AND deleted_at IS NULL').get(id);
  if (!current) throw new HttpError(404, 'Employee was not found.');
  const next = {
    name: changes.name ?? current.name,
    department: changes.department?.department ?? current.department,
    department_label: changes.department ? changes.department.departmentLabel : current.department_label,
    job_title: changes.job_title === undefined ? current.job_title : changes.job_title,
    phone: changes.phone === undefined ? current.phone : changes.phone,
    national_id: changes.national_id === undefined ? current.national_id : changes.national_id,
    hire_date: changes.hire_date === undefined ? current.hire_date : changes.hire_date,
    base_salary_cents: changes.monthly_salary_cents ?? current.base_salary_cents,
    daily_rate_cents: changes.daily_rate_cents ?? current.daily_rate_cents,
    active: changes.active ?? current.active,
  };
  database.transaction(() => {
    database.prepare(`UPDATE employees SET name = ?, department = ?, department_label = ?, job_title = ?, phone = ?,
      national_id = ?, hire_date = ?, base_salary_cents = ?, daily_rate_cents = ?, active = ? WHERE id = ?`)
      .run(next.name, next.department, next.department_label, next.job_title, next.phone,
        next.national_id, next.hire_date, next.base_salary_cents, next.daily_rate_cents, next.active, id);
    if (changes.active === 0) revokeLinkedLogin(current, actorId, database);
    recordAudit({ database, actorId, action: 'update', entityType: 'employee', entityId: id,
      oldValues: { name: current.name, department: current.department_label ?? current.department, job_title: current.job_title,
        phone: current.phone, national_id: current.national_id, hire_date: current.hire_date,
        monthly_salary_cents: current.base_salary_cents, daily_rate_cents: current.daily_rate_cents, active: current.active },
      newValues: { name: next.name, department: next.department_label ?? next.department, job_title: next.job_title,
        phone: next.phone, national_id: next.national_id, hire_date: next.hire_date,
        monthly_salary_cents: next.base_salary_cents, daily_rate_cents: next.daily_rate_cents, active: next.active } });
  }).immediate();
  return listEmployees(undefined, database, { includeInactive: true, includeLoginUsers: true })
    .find((employee) => employee.id === id);
}

export function deactivateEmployee(employeeId, actorId = null, database = db) {
  const id = positiveId(employeeId, 'employeeId');
  const current = database.prepare('SELECT id, name, department, department_label, active, user_id FROM employees WHERE id = ? AND deleted_at IS NULL').get(id);
  if (!current) throw new HttpError(404, 'Employee was not found.');
  database.transaction(() => {
    database.prepare('UPDATE employees SET active = 0, deleted_at = CURRENT_TIMESTAMP WHERE id = ?').run(id);
    revokeLinkedLogin(current, actorId, database);
    recordAudit({ database, actorId, action: 'deactivate', entityType: 'employee', entityId: id,
      oldValues: { ...current }, newValues: { active: 0, deleted_at: 'CURRENT_TIMESTAMP' } });
  }).immediate();
  return { id, active: 0 };
}

export function getAttendance(dateValue, database = db) {
  const date = isoDate(dateValue, 'date');
  if (!date) throw new HttpError(400, 'date is required.');
  const employees = database.prepare(`
    SELECT employee.id AS employee_id, employee.name, COALESCE(employee.department_label, employee.department) AS department,
      employee.user_id, user.role AS user_role, attendance.id, attendance.status,
      COALESCE(attendance.overtime_hours, 0) AS overtime_hours, attendance.notes, attendance.work_date,
      COALESCE(attendance.normal_overtime_hours, 0) AS normal_overtime_hours,
      COALESCE(attendance.holiday_overtime_hours, 0) AS holiday_overtime_hours,
      attendance.clock_in_time, attendance.clock_in_source, attendance.clock_in_lat, attendance.clock_in_lng,
      attendance.clock_out_time, attendance.clock_out_source, attendance.clock_out_admin_note,
      COALESCE(attendance.total_hours, 0) AS total_hours,
      COALESCE(attendance.regular_hours, 0) AS regular_hours, COALESCE(attendance.overtime_status, 'none') AS overtime_status,
      attendance.overtime_approved_by
    FROM employees employee
    LEFT JOIN employee_daily_attendance attendance ON attendance.employee_id = employee.id AND attendance.work_date = ?
    LEFT JOIN users user ON user.id = employee.user_id
    WHERE employee.active = 1 AND employee.deleted_at IS NULL
    ORDER BY department, employee.name COLLATE NOCASE, employee.id
  `).all(date);
  return { date, employees };
}

export function saveAttendance(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['date', 'records']);
  const date = isoDate(body.date, 'date');
  if (!date) throw new HttpError(400, 'date is required.');
  assertAttendanceMonthOpen(date.slice(0, 7), database);
  if (!Array.isArray(body.records) || body.records.length > 1000) throw new HttpError(400, 'records must be an array of at most 1,000 attendance records.');
  const records = body.records.map((record, index) => {
    const item = requireObject(record, `records[${index}]`);
    allowOnlyKeys(item, ['employeeId', 'status', 'overtimeHours', 'notes']);
    const employeeId = positiveId(item.employeeId, `records[${index}].employeeId`);
    if (!ATTENDANCE_STATUSES.includes(item.status)) throw new HttpError(400, `records[${index}].status is not valid.`);
    const overtimeHours = item.overtimeHours === undefined ? 0 : item.overtimeHours;
    if (typeof overtimeHours !== 'number' || !Number.isFinite(overtimeHours) || overtimeHours < 0 || overtimeHours > 24) {
      throw new HttpError(400, `records[${index}].overtimeHours must be between 0 and 24.`);
    }
    return { employeeId, status: item.status, overtimeHours, notes: optionalText(item.notes, `records[${index}].notes`, { maxLength: 1000 }) };
  });
  if (new Set(records.map((record) => record.employeeId)).size !== records.length) throw new HttpError(400, 'Each employee may appear only once in an attendance submission.');
  const upsert = database.prepare(`
    INSERT INTO employee_daily_attendance (employee_id, work_date, status, overtime_hours,
      normal_overtime_hours, holiday_overtime_hours, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(employee_id, work_date) DO UPDATE SET status = excluded.status,
      overtime_hours = CASE
        WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
          THEN employee_daily_attendance.overtime_hours
        ELSE excluded.overtime_hours
      END, normal_overtime_hours = CASE
        WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
          THEN employee_daily_attendance.normal_overtime_hours ELSE excluded.normal_overtime_hours
      END, holiday_overtime_hours = CASE
        WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
          THEN employee_daily_attendance.holiday_overtime_hours ELSE excluded.holiday_overtime_hours
      END, notes = excluded.notes
  `);
  database.transaction(() => {
    for (const record of records) {
      const employee = database.prepare('SELECT name FROM employees WHERE id = ? AND active = 1 AND deleted_at IS NULL').get(record.employeeId);
      if (!employee) throw new HttpError(404, `Active employee ${record.employeeId} was not found.`);
      const old = database.prepare(`SELECT status, overtime_hours, notes, clock_in_time, clock_out_time
        FROM employee_daily_attendance WHERE employee_id = ? AND work_date = ?`).get(record.employeeId, date) ?? null;
      const split = splitManualOvertime(date, record.overtimeHours);
      upsert.run(record.employeeId, date, record.status, record.overtimeHours,
        split.normalOvertimeHours, split.holidayOvertimeHours, record.notes);
      recordAudit({ database, actorId, action: old ? 'update_attendance' : 'record_attendance', entityType: 'employee_attendance',
        entityId: record.employeeId, oldValues: old, newValues: { date, ...record,
          overtimeHours: old?.clock_in_time || old?.clock_out_time ? old.overtime_hours : record.overtimeHours } });
    }
  }).immediate();
  return getAttendance(date, database);
}

function activeEmployee(employeeId, database) {
  const id = positiveId(employeeId, 'employeeId');
  const employee = database.prepare('SELECT id, name FROM employees WHERE id = ? AND active = 1 AND deleted_at IS NULL').get(id);
  if (!employee) throw new HttpError(404, 'Active employee was not found.');
  return employee;
}

export function listEmployeeTools(employeeId, database = db) {
  const employee = activeEmployee(employeeId, database);
  return database.prepare(`SELECT id, employee_id, tool_name, serial_number, issued_at, returned_at, notes
    FROM employee_tool_custody WHERE employee_id = ? ORDER BY issued_at DESC, id DESC`).all(employee.id);
}

export function issueEmployeeTool(employeeId, input, actorId = null, database = db) {
  const employee = activeEmployee(employeeId, database);
  const body = requireObject(input);
  allowOnlyKeys(body, ['tool_name', 'serial_number', 'notes', 'toolName', 'serialNumber']);
  const toolName = requireText(body.tool_name ?? body.toolName, 'tool_name', { maxLength: 160 });
  const serialNumber = optionalText(body.serial_number ?? body.serialNumber, 'serial_number', { maxLength: 120 });
  const notes = optionalText(body.notes, 'notes', { maxLength: 1000 });
  const result = database.transaction(() => {
    const created = database.prepare(`INSERT INTO employee_tool_custody (employee_id, tool_name, serial_number, notes)
      VALUES (?, ?, ?, ?)`).run(employee.id, toolName, serialNumber, notes);
    const id = Number(created.lastInsertRowid);
    recordAudit({ database, actorId, action: 'issue_tool', entityType: 'employee_tool_custody', entityId: id,
      newValues: { employee_id: employee.id, tool_name: toolName, serial_number: serialNumber, notes } });
    return id;
  }).immediate();
  return database.prepare('SELECT * FROM employee_tool_custody WHERE id = ?').get(result);
}

export function returnEmployeeTool(toolId, actorId = null, database = db) {
  const id = positiveId(toolId, 'toolId');
  const tool = database.prepare('SELECT * FROM employee_tool_custody WHERE id = ?').get(id);
  if (!tool) throw new HttpError(404, 'Tool custody record was not found.');
  if (tool.returned_at) throw new HttpError(409, 'This tool has already been returned.');
  database.transaction(() => {
    database.prepare('UPDATE employee_tool_custody SET returned_at = CURRENT_TIMESTAMP WHERE id = ? AND returned_at IS NULL').run(id);
    recordAudit({ database, actorId, action: 'return_tool', entityType: 'employee_tool_custody', entityId: id,
      oldValues: { returned_at: null }, newValues: { returned_at: 'CURRENT_TIMESTAMP' } });
  }).immediate();
  return database.prepare('SELECT * FROM employee_tool_custody WHERE id = ?').get(id);
}

function parseMonth(value) {
  if (typeof value !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) throw new HttpError(400, 'month must use YYYY-MM format.');
  const [year, month] = value.split('-').map(Number);
  const start = `${value}-01`;
  const end = month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
  return { month: value, start, end };
}

function assertAttendanceMonthOpen(month, database) {
  const payrollRun = database.prepare('SELECT status FROM payroll_runs WHERE month_year = ?').get(month);
  if (payrollRun?.status === 'finalized') {
    throw new HttpError(409, `Attendance for ${month} is locked because payroll has been finalized.`);
  }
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

function splitManualOvertime(workDate, overtimeHours) {
  const weekday = new Date(`${workDate}T00:00:00.000Z`).getUTCDay();
  return weekday === 5
    ? { normalOvertimeHours: 0, holidayOvertimeHours: overtimeHours }
    : { normalOvertimeHours: overtimeHours, holidayOvertimeHours: 0 };
}

export function getMonthlyAttendance(monthValue, database = db) {
  const { month, start, end } = parseMonth(monthValue);
  const [year, monthNumber] = month.split('-').map(Number);
  const daysInMonth = new Date(year, monthNumber, 0).getDate();
  const employees = database.prepare(`
    SELECT id AS employee_id, name, COALESCE(department_label, department) AS department
    FROM employees
    WHERE active = 1 AND deleted_at IS NULL
    ORDER BY COALESCE(department_label, department) COLLATE NOCASE, name COLLATE NOCASE, id
  `).all();
  const records = database.prepare(`
    SELECT attendance.employee_id, attendance.work_date AS date, attendance.status,
      attendance.overtime_hours, attendance.normal_overtime_hours, attendance.holiday_overtime_hours,
      attendance.notes, attendance.clock_in_time, attendance.clock_out_time, attendance.clock_out_admin_note,
      attendance.total_hours, attendance.regular_hours, attendance.overtime_status
    FROM employee_daily_attendance attendance
    JOIN employees employee ON employee.id = attendance.employee_id
    WHERE work_date >= ? AND work_date < ?
      AND employee.active = 1 AND employee.deleted_at IS NULL
    ORDER BY attendance.work_date, attendance.employee_id
  `).all(start, end);
  return { month, daysInMonth, employees, records };
}

export function markAllPresent(dateValue, actorId = null, database = db) {
  const date = isoDate(dateValue, 'date');
  if (!date) throw new HttpError(400, 'date is required.');
  const month = date.slice(0, 7);
  assertAttendanceMonthOpen(month, database);
  const employees = database.prepare(`
    SELECT id FROM employees WHERE active = 1 AND deleted_at IS NULL ORDER BY id
  `).all();
  const existingAttendance = database.prepare(`
    SELECT status, overtime_hours, notes FROM employee_daily_attendance
    WHERE employee_id = ? AND work_date = ?
  `);
  const upsert = database.prepare(`
    INSERT INTO employee_daily_attendance (employee_id, work_date, status, overtime_hours)
    VALUES (?, ?, 'present', 0)
    ON CONFLICT(employee_id, work_date) DO UPDATE SET status = 'present'
  `);
  database.transaction(() => {
    for (const employee of employees) {
      const old = existingAttendance.get(employee.id, date) ?? null;
      upsert.run(employee.id, date);
      recordAudit({ database, actorId, action: old ? 'update_attendance' : 'record_attendance',
        entityType: 'employee_attendance', entityId: employee.id, oldValues: old,
        newValues: { date, employeeId: employee.id, status: 'present',
          overtimeHours: old?.overtime_hours ?? 0, notes: old?.notes ?? null } });
    }
  }).immediate();
  return { success: true, count: employees.length, date };
}

export function saveMonthlyAttendance(input, actorId = null, database = db) {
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
  assertAttendanceMonthOpen(month, database);
  const upsert = database.prepare(`
    INSERT INTO employee_daily_attendance (employee_id, work_date, status, overtime_hours,
      normal_overtime_hours, holiday_overtime_hours, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(employee_id, work_date) DO UPDATE SET status = excluded.status,
      overtime_hours = CASE
        WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
          THEN employee_daily_attendance.overtime_hours
        ELSE excluded.overtime_hours
      END, normal_overtime_hours = CASE
        WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
          THEN employee_daily_attendance.normal_overtime_hours ELSE excluded.normal_overtime_hours
      END, holiday_overtime_hours = CASE
        WHEN employee_daily_attendance.clock_in_time IS NOT NULL OR employee_daily_attendance.clock_out_time IS NOT NULL
          THEN employee_daily_attendance.holiday_overtime_hours ELSE excluded.holiday_overtime_hours
      END, notes = excluded.notes
  `);
  database.transaction(() => {
    for (const record of records) {
      const employee = database.prepare('SELECT name FROM employees WHERE id = ? AND active = 1 AND deleted_at IS NULL')
        .get(record.employeeId);
      if (!employee) throw new HttpError(404, `Active employee ${record.employeeId} was not found.`);
      const old = database.prepare(`SELECT status, overtime_hours, notes, clock_in_time, clock_out_time FROM employee_daily_attendance
        WHERE employee_id = ? AND work_date = ?`).get(record.employeeId, record.date) ?? null;
      const split = splitManualOvertime(record.date, record.overtimeHours);
      upsert.run(record.employeeId, record.date, record.status, record.overtimeHours,
        split.normalOvertimeHours, split.holidayOvertimeHours, record.notes);
      recordAudit({ database, actorId, action: old ? 'update_attendance' : 'record_attendance',
        entityType: 'employee_attendance', entityId: record.employeeId, oldValues: old,
        newValues: { date: record.date, ...record,
          overtimeHours: old?.clock_in_time || old?.clock_out_time ? old.overtime_hours : record.overtimeHours } });
    }
  }).immediate();
  return getMonthlyAttendance(month, database);
}

function payrollDetailMaps(month, database) {
  const adjustments = database.prepare(`SELECT employee_id, kind, amount_cents, description, created_at
    FROM employee_payroll_adjustments WHERE month_year = ? AND deleted_at IS NULL
    ORDER BY id`).all(month);
  const advances = database.prepare(`SELECT id, employee_id, amount_cents, notes, created_at
    FROM employee_salary_advances WHERE month_year = ? AND settled_at IS NULL ORDER BY id`).all(month);
  const adjustmentMap = new Map();
  for (const row of adjustments) {
    if (!adjustmentMap.has(row.employee_id)) adjustmentMap.set(row.employee_id, []);
    adjustmentMap.get(row.employee_id).push(row);
  }
  const advanceMap = new Map();
  for (const row of advances) {
    if (!advanceMap.has(row.employee_id)) advanceMap.set(row.employee_id, []);
    advanceMap.get(row.employee_id).push(row);
  }
  return { adjustmentMap, advanceMap };
}

function calculateDraftPayroll(monthValue, database) {
  const { month, start, end } = parseMonth(monthValue);
  const detailMaps = payrollDetailMaps(month, database);
  const existingRun = database.prepare('SELECT * FROM payroll_runs WHERE month_year = ?').get(month);
  if (existingRun?.status === 'finalized') {
    const lines = database.prepare(`SELECT line.*, COALESCE(line.employee_name, employee.name) AS name,
      COALESCE(line.department, COALESCE(employee.department_label, employee.department)) AS department
      FROM payroll_lines line JOIN employees employee ON employee.id = line.employee_id WHERE line.run_id = ? ORDER BY employee.name COLLATE NOCASE, employee.id`)
      .all(existingRun.id).map((line) => ({
        ...line,
        bonus_cents: line.bonus_cents ?? 0,
        advances_cents: line.advances_cents ?? 0,
        normal_overtime_hours: line.normal_overtime_hours ?? 0,
        holiday_overtime_hours: line.holiday_overtime_hours ?? 0,
        normal_overtime_amount_cents: line.normal_overtime_amount_cents ?? 0,
        holiday_overtime_amount_cents: line.holiday_overtime_amount_cents ?? 0,
        absence_deduction_cents: line.absence_deduction_cents ?? 0,
        other_deductions_cents: line.other_deductions_cents ?? 0,
        adjustments: detailMaps.adjustmentMap.get(line.employee_id) ?? [],
        advance_details: detailMaps.advanceMap.get(line.employee_id) ?? [],
      }));
    const advanceLinkCount = database.prepare('SELECT COUNT(*) c FROM payroll_line_advances WHERE payroll_run_id = ?')
      .get(existingRun.id).c;
    return {
      run: existingRun,
      month,
      lines,
      totals: {
        total_base_cents: existingRun.total_base_cents,
        total_overtime_cents: existingRun.total_overtime_cents,
        total_deductions_cents: existingRun.total_deductions_cents,
        total_bonus_cents: existingRun.total_bonus_cents,
        total_advances_cents: existingRun.total_advances_cents,
        net_total_cents: existingRun.net_total_cents,
      },
      pending_overtime_count: 0,
      finalized: true,
      disbursed: Boolean(existingRun.disbursed_at),
      disbursed_at: existingRun.disbursed_at ?? null,
      disbursed_treasury_entry_id: existingRun.disbursed_treasury_entry_id ?? null,
      needs_reconciliation: Number(existingRun.total_advances_cents) > 0
        && Number(advanceLinkCount) === 0,
      reconciled_at: existingRun.reconciled_at ?? null,
      advance_link_count: Number(advanceLinkCount),
    };
  }
  const employees = database.prepare(`
    SELECT id, name, COALESCE(department_label, department) AS department, base_salary_cents AS monthly_salary_cents,
      daily_rate_cents, phone, job_title
    FROM employees WHERE active = 1 AND deleted_at IS NULL ORDER BY name COLLATE NOCASE, id
  `).all();
  const attendance = database.prepare(`
    SELECT employee_id, SUM(CASE WHEN status IN ('present', 'late') THEN 1 ELSE 0 END) AS present_days,
      SUM(CASE WHEN status = 'absent' THEN 1 ELSE 0 END) AS absent_days,
      COALESCE(SUM(CASE WHEN (clock_in_time IS NULL AND clock_out_time IS NULL) OR overtime_status = 'approved'
        THEN CASE WHEN normal_overtime_hours + holiday_overtime_hours > 0 THEN normal_overtime_hours
          WHEN strftime('%w', work_date) = '5' THEN 0 ELSE overtime_hours END ELSE 0 END), 0) AS normal_overtime_hours,
      COALESCE(SUM(CASE WHEN (clock_in_time IS NULL AND clock_out_time IS NULL) OR overtime_status = 'approved'
        THEN CASE WHEN normal_overtime_hours + holiday_overtime_hours > 0 THEN holiday_overtime_hours
          WHEN strftime('%w', work_date) = '5' THEN overtime_hours ELSE 0 END ELSE 0 END), 0) AS holiday_overtime_hours
    FROM employee_daily_attendance WHERE work_date >= ? AND work_date < ? GROUP BY employee_id
  `).all(start, end);
  const pendingOvertimeCount = database.prepare(`SELECT COUNT(*) AS count FROM employee_daily_attendance
    WHERE work_date >= ? AND work_date < ? AND overtime_status = 'pending'`).get(start, end).count;
  const byEmployee = new Map(attendance.map((row) => [row.employee_id, row]));
  const adjustments = database.prepare(`SELECT employee_id,
      COALESCE(SUM(CASE WHEN kind = 'bonus' THEN amount_cents ELSE 0 END), 0) AS bonus_cents,
      COALESCE(SUM(CASE WHEN kind = 'deduction' THEN amount_cents ELSE 0 END), 0) AS other_deductions_cents
    FROM employee_payroll_adjustments
    WHERE month_year = ? AND deleted_at IS NULL GROUP BY employee_id`).all(month);
  const adjustmentsByEmployee = new Map(adjustments.map((row) => [row.employee_id, row]));
  const advances = database.prepare(`SELECT employee_id, COALESCE(SUM(amount_cents), 0) AS advances_cents
    FROM employee_salary_advances WHERE month_year = ? AND settled_at IS NULL GROUP BY employee_id`).all(month);
  const advancesByEmployee = new Map(advances.map((row) => [row.employee_id, row]));
  const lines = employees.map((employee) => {
    const record = byEmployee.get(employee.id) ?? {
      present_days: 0, absent_days: 0, normal_overtime_hours: 0, holiday_overtime_hours: 0,
    };
    const adjustment = adjustmentsByEmployee.get(employee.id) ?? { bonus_cents: 0, other_deductions_cents: 0 };
    const advance = advancesByEmployee.get(employee.id)?.advances_cents ?? 0;
    const baseSalaryCents = employee.monthly_salary_cents;
    const dailyRateCents = Math.round(baseSalaryCents / 26);
    const normalOvertimeHours = Number(record.normal_overtime_hours);
    const holidayOvertimeHours = Number(record.holiday_overtime_hours);
    const normalOvertimeAmountCents = Math.round(normalOvertimeHours * baseSalaryCents / 234 * 1.5);
    const holidayOvertimeAmountCents = Math.round(holidayOvertimeHours * baseSalaryCents / 234 * 2);
    const overtimeAmountCents = normalOvertimeAmountCents + holidayOvertimeAmountCents;
    const absenceDeductionCents = Math.min(baseSalaryCents, Math.round(record.absent_days * dailyRateCents));
    const otherDeductionsCents = Number(adjustment.other_deductions_cents);
    const bonusCents = Number(adjustment.bonus_cents);
    const advancesCents = Number(advance);
    const deductionsCents = absenceDeductionCents + otherDeductionsCents + advancesCents;
    const netSalaryCents = baseSalaryCents - deductionsCents + overtimeAmountCents + bonusCents;
    if (![baseSalaryCents, normalOvertimeAmountCents, holidayOvertimeAmountCents, overtimeAmountCents,
      absenceDeductionCents, otherDeductionsCents, bonusCents, advancesCents, deductionsCents, netSalaryCents]
      .every(Number.isSafeInteger)) {
      throw new HttpError(400, `Payroll for ${employee.name} exceeds the safe cents range.`);
    }
    if (netSalaryCents < 0) {
      throw new HttpError(409, `Payroll for ${employee.name} has deductions and advances greater than earnings; adjust the settlement before finalizing.`);
    }
    return {
      employee_id: employee.id, name: employee.name, department: employee.department,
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
      adjustments: detailMaps.adjustmentMap.get(employee.id) ?? [],
      advance_details: detailMaps.advanceMap.get(employee.id) ?? [],
    };
  });
  const sum = (key) => lines.reduce((total, line) => total + BigInt(line[key]), 0n);
  const totals = { total_base_cents: sum('base_salary_cents'), total_overtime_cents: sum('overtime_amount_cents'),
    total_deductions_cents: sum('deductions_cents'), total_bonus_cents: sum('bonus_cents'),
    total_advances_cents: sum('advances_cents'), net_total_cents: sum('net_salary_cents') };
  for (const [key, value] of Object.entries(totals)) {
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new HttpError(400, `Payroll ${key} exceeds the safe cents range.`);
    totals[key] = Number(value);
  }
  return {
    run: existingRun ?? null,
    month,
    lines,
    totals,
    pending_overtime_count: Number(pendingOvertimeCount),
    finalized: false,
    disbursed: false,
    disbursed_at: null,
    disbursed_treasury_entry_id: null,
    needs_reconciliation: false,
    reconciled_at: null,
    advance_link_count: 0,
  };
}

export function getPayroll(monthValue, database = db) {
  return calculateDraftPayroll(monthValue, database);
}

export function createEmployeeAdvance(employeeIdValue, input, actorId = null, database = db) {
  const employeeId = positiveId(employeeIdValue, 'employeeId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['month', 'amountCents', 'notes']);
  const { month } = parseMonth(body.month);
  const amountCents = nonNegativeInteger(body.amountCents, 'amountCents');
  if (amountCents < 1) throw new HttpError(400, 'amountCents must be greater than zero.');
  const notes = optionalText(body.notes, 'notes', { maxLength: 1000 });
  assertAttendanceMonthOpen(month, database);
  const advanceId = database.transaction(() => {
    const entryDate = new Date().toISOString().slice(0, 10);
    assertOperationalLedgerEventReady('salary_advance', entryDate, database);
    const employee = database.prepare(`SELECT id, name FROM employees
      WHERE id = ? AND active = 1 AND deleted_at IS NULL`).get(employeeId);
    if (!employee) throw new HttpError(404, 'Active employee was not found.');
    assertCashAvailable(amountCents, database);
    const entryId = insertTreasuryEntry({
      database, kind: 'expense', category: 'سلفة راتب', amountCents, employeeId,
      reference: `Salary advance ${month}`, notes, actorId,
    });
    const inserted = database.prepare(`INSERT INTO employee_salary_advances
      (employee_id, month_year, amount_cents, treasury_entry_id, notes, created_by)
      VALUES (?, ?, ?, ?, ?, ?)`).run(employeeId, month, amountCents, entryId, notes, actorId);
    const id = Number(inserted.lastInsertRowid);
    const postingDate = database.prepare('SELECT date(created_at) AS entry_date FROM treasury_entries WHERE id = ?')
      .get(entryId).entry_date;
    postOperationalLedgerEvent({
      eventKey: 'salary_advance',
      sourceId: id,
      sourceKey: 'salary_advance:' + id,
      entryDate: postingDate,
      description: 'سلفة راتب ' + month + ' للموظف ' + employee.name,
      actorId,
      amounts: { amountCents },
    }, database);
    recordAudit({ database, actorId, action: 'salary_advance', entityType: 'employee_salary_advance', entityId: id,
      newValues: { employee_id: employeeId, month, amount_cents: amountCents, treasury_entry_id: entryId, notes } });
    return id;
  }).immediate();
  return database.prepare('SELECT * FROM employee_salary_advances WHERE id = ?').get(advanceId);
}

export function createPayrollAdjustment(employeeIdValue, input, actorId = null, database = db) {
  const employeeId = positiveId(employeeIdValue, 'employeeId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['month', 'kind', 'amountCents', 'description']);
  const { month } = parseMonth(body.month);
  if (!['bonus', 'deduction'].includes(body.kind)) throw new HttpError(400, 'kind must be bonus or deduction.');
  const amountCents = nonNegativeInteger(body.amountCents, 'amountCents');
  if (amountCents < 1) throw new HttpError(400, 'amountCents must be greater than zero.');
  const description = requireText(body.description, 'description', { maxLength: 500 });
  assertAttendanceMonthOpen(month, database);
  const id = database.transaction(() => {
    const employee = database.prepare(`SELECT id FROM employees
      WHERE id = ? AND active = 1 AND deleted_at IS NULL`).get(employeeId);
    if (!employee) throw new HttpError(404, 'Active employee was not found.');
    const created = database.prepare(`INSERT INTO employee_payroll_adjustments
      (employee_id, month_year, kind, amount_cents, description, created_by)
      VALUES (?, ?, ?, ?, ?, ?)`).run(employeeId, month, body.kind, amountCents, description, actorId);
    const adjustmentId = Number(created.lastInsertRowid);
    recordAudit({ database, actorId, action: `payroll_${body.kind}`, entityType: 'employee_payroll_adjustment',
      entityId: adjustmentId, newValues: { employee_id: employeeId, month, kind: body.kind,
        amount_cents: amountCents, description } });
    return adjustmentId;
  }).immediate();
  return database.prepare('SELECT * FROM employee_payroll_adjustments WHERE id = ?').get(id);
}

export function finalizePayroll(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['month']);
  const draft = calculateDraftPayroll(body.month, database);
  if (draft.finalized) throw new HttpError(409, `Payroll for ${draft.month} has already been finalized.`);
  if (draft.pending_overtime_count > 0) {
    throw new HttpError(409, `Review ${draft.pending_overtime_count} pending overtime record(s) before finalizing payroll for ${draft.month}.`);
  }
  const { start, end } = parseMonth(draft.month);
  const accrualDate = new Date(new Date(end + 'T00:00:00.000Z').getTime() - 86_400_000)
    .toISOString().slice(0, 10);
  const runId = database.transaction(() => {
    assertOperationalLedgerEventReady('payroll_accrual', accrualDate, database);
    if (draft.run?.status === 'finalized') throw new HttpError(409, `Payroll for ${draft.month} has already been finalized.`);
    const pendingOvertime = database.prepare(`SELECT COUNT(*) AS count FROM employee_daily_attendance
      WHERE work_date >= ? AND work_date < ? AND overtime_status = 'pending'`).get(start, end).count;
    if (pendingOvertime > 0) {
      throw new HttpError(409, `Review ${pendingOvertime} pending overtime record(s) before finalizing payroll for ${draft.month}.`);
    }
    const existing = draft.run?.id;
    let id;
    if (existing) {
      database.prepare(`UPDATE payroll_runs SET total_base_cents = ?, total_overtime_cents = ?,
        total_deductions_cents = ?, total_bonus_cents = ?, total_advances_cents = ?, net_total_cents = ? WHERE id = ?`)
        .run(draft.totals.total_base_cents, draft.totals.total_overtime_cents,
          draft.totals.total_deductions_cents, draft.totals.total_bonus_cents,
          draft.totals.total_advances_cents, draft.totals.net_total_cents, existing);
      database.prepare('DELETE FROM payroll_lines WHERE run_id = ?').run(existing);
      id = existing;
    } else {
      const result = database.prepare(`INSERT INTO payroll_runs (month_year, total_base_cents, total_overtime_cents,
        total_deductions_cents, total_bonus_cents, total_advances_cents, net_total_cents)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(draft.month, draft.totals.total_base_cents,
        draft.totals.total_overtime_cents, draft.totals.total_deductions_cents,
        draft.totals.total_bonus_cents, draft.totals.total_advances_cents, draft.totals.net_total_cents);
      id = Number(result.lastInsertRowid);
    }
    const insertLine = database.prepare(`INSERT INTO payroll_lines (run_id, employee_id, base_salary_cents, present_days, absent_days,
      overtime_hours, overtime_amount_cents, deductions_cents, net_salary_cents, normal_overtime_hours,
      holiday_overtime_hours, normal_overtime_amount_cents, holiday_overtime_amount_cents, bonus_cents,
      advances_cents, absence_deduction_cents, other_deductions_cents, employee_name, department)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    database.prepare('DELETE FROM payroll_line_advances WHERE payroll_run_id = ?').run(id);
    const insertAdvanceLink = database.prepare(`INSERT INTO payroll_line_advances
      (payroll_run_id, payroll_line_id, advance_id, amount_cents) VALUES (?, ?, ?, ?)`);
    for (const line of draft.lines) {
      const inserted = insertLine.run(id, line.employee_id, line.base_salary_cents, line.present_days, line.absent_days, line.overtime_hours,
        line.overtime_amount_cents, line.deductions_cents, line.net_salary_cents, line.normal_overtime_hours,
        line.holiday_overtime_hours, line.normal_overtime_amount_cents, line.holiday_overtime_amount_cents,
        line.bonus_cents, line.advances_cents, line.absence_deduction_cents, line.other_deductions_cents,
        line.name, line.department);
      const lineId = Number(inserted.lastInsertRowid);
      let linkedCents = 0;
      for (const advance of line.advance_details ?? []) {
        insertAdvanceLink.run(id, lineId, advance.id, advance.amount_cents);
        linkedCents += Number(advance.amount_cents);
      }
      if (linkedCents !== Number(line.advances_cents)) {
        throw new HttpError(409, `Advance binding for ${line.name} does not match the payroll line.`, {
          apiCode: 'PAYROLL_ADVANCE_MISMATCH',
        });
      }
    }
    database.prepare(`UPDATE payroll_runs SET status = 'finalized', finalized_at = CURRENT_TIMESTAMP,
      reconciled_at = NULL, reconciled_by = NULL, reconcile_reason = NULL WHERE id = ?`).run(id);
    const grossCents = draft.totals.total_base_cents + draft.totals.total_overtime_cents + draft.totals.total_bonus_cents;
    const deductionsCents = grossCents - draft.totals.total_advances_cents - draft.totals.net_total_cents;
    if (!Number.isSafeInteger(grossCents) || deductionsCents < 0 || !Number.isSafeInteger(deductionsCents)) {
      throw new HttpError(409, `Payroll for ${draft.month} cannot be represented as balanced ledger amounts.`);
    }
    postOperationalLedgerEvent({
      eventKey: 'payroll_accrual',
      sourceId: id,
      sourceKey: 'payroll_accrual:run:' + id,
      entryDate: accrualDate,
      description: 'استحقاق رواتب ' + draft.month,
      actorId,
      amounts: {
        grossCents,
        netCents: draft.totals.net_total_cents,
        advancesCents: draft.totals.total_advances_cents,
        deductionsCents,
      },
    }, database);
    recordAudit({ database, actorId, action: 'finalize_payroll', entityType: 'payroll_run', entityId: id,
      newValues: { month: draft.month, ...draft.totals, employee_count: draft.lines.length } });
    return id;
  }).immediate();
  return calculateDraftPayroll(draft.month, database);
}


/**
 * P6 disbursement: separate event AFTER accrual (`finalizePayroll`).
 * Requires a finalized run; rejects a second disbursement; cash payout from treasury;
 * resets (settles) this month's advances for the new cycle; returns a printable payslip snapshot.
 */
export function disbursePayroll(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['month']);
  const { month } = parseMonth(body.month);
  return database.transaction(() => {
    const run = database.prepare('SELECT * FROM payroll_runs WHERE month_year = ?').get(month);
    if (!run) throw new HttpError(404, `No payroll run for ${month}.`);
    if (run.status !== 'finalized') throw new HttpError(409, `Payroll for ${month} must be accrued (finalized) before disbursement.`);
    if (run.disbursed_at) throw new HttpError(409, `Payroll for ${month} has already been disbursed.`);
    assertOperationalLedgerEventReady('payroll_disbursement', new Date().toISOString().slice(0, 10), database);
    const lines = database.prepare('SELECT * FROM payroll_lines WHERE run_id = ? ORDER BY id').all(run.id);
    const netTotal = Number(run.net_total_cents);
    if (netTotal < 0) throw new HttpError(409, `Payroll for ${month} has a negative net total.`);

    // Every deducted advance must be bound to its exact line before cash moves.
    const links = database.prepare(`SELECT link.*, advance.employee_id, advance.settled_at
      FROM payroll_line_advances link
      JOIN employee_salary_advances advance ON advance.id = link.advance_id
      WHERE link.payroll_run_id = ? ORDER BY link.id`).all(run.id);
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

    // single cash payout from treasury
    assertCashAvailable(netTotal, database);
    const entryId = insertTreasuryEntry({
      database, kind: 'expense', category: 'صرف رواتب', amountCents: netTotal,
      reference: `Payroll ${month}`, notes: `صرف رواتب ${month}`, actorId,
    });
    const entryDate = database.prepare('SELECT date(created_at) AS entry_date FROM treasury_entries WHERE id = ?')
      .get(entryId).entry_date;
    postOperationalLedgerEvent({
      eventKey: 'payroll_disbursement',
      sourceId: entryId,
      sourceKey: 'payroll_disbursement:treasury:' + entryId,
      entryDate,
      description: 'صرف رواتب ' + month,
      actorId,
      amounts: { amountCents: netTotal },
    }, database);
    database.prepare(`UPDATE payroll_runs SET disbursed_at = CURRENT_TIMESTAMP, disbursed_treasury_entry_id = ? WHERE id = ?`)
      .run(entryId, run.id);
    // Settle exactly the advances deducted by this run; anything else stays open.
    const settle = database.prepare(`UPDATE employee_salary_advances SET settled_at = CURRENT_TIMESTAMP
      WHERE id = ? AND settled_at IS NULL`);
    let settledCount = 0;
    for (const link of links) settledCount += settle.run(link.advance_id).changes;
    if (settledCount !== links.length) {
      throw new HttpError(409, 'Payroll advance settlement changed concurrently; the disbursement was rolled back.', {
        apiCode: 'PAYROLL_ADVANCE_ALREADY_SETTLED',
      });
    }
    recordAudit({ database, actorId, action: 'disburse_payroll', entityType: 'payroll_run', entityId: run.id,
      newValues: { month, net_total_cents: netTotal, treasury_entry_id: entryId, employee_count: lines.length } });
    return {
      disbursed: true, month, treasuryEntryId: entryId, net_total_cents: netTotal,
      payslips: lines.map((l) => ({
        employee_id: l.employee_id, name: l.employee_name, department: l.department,
        base_salary_cents: l.base_salary_cents, absent_days: l.absent_days, absence_deduction_cents: l.absence_deduction_cents,
        normal_overtime_hours: l.normal_overtime_hours, holiday_overtime_hours: l.holiday_overtime_hours,
        normal_overtime_amount_cents: l.normal_overtime_amount_cents, holiday_overtime_amount_cents: l.holiday_overtime_amount_cents,
        bonus_cents: l.bonus_cents, other_deductions_cents: l.other_deductions_cents,
        advances_cents: l.advances_cents, net_salary_cents: l.net_salary_cents,
      })),
    };
  })();
}

/**
 * Explicit reconciliation for payroll runs accrued before advance binding existed,
 * or after a manual correction. Binds the run's deducted advances to its lines and
 * records who approved the reconciliation and why. Never moves cash.
 */
export function reconcilePayrollAdvances(input, actorId = null, database = db) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['month', 'reason']);
  const { month } = parseMonth(body.month);
  const reason = requireText(body.reason, 'reason', { maxLength: 500 });
  return database.transaction(() => {
    const run = database.prepare('SELECT * FROM payroll_runs WHERE month_year = ?').get(month);
    if (!run) throw new HttpError(404, `No payroll run for ${month}.`);
    if (run.status !== 'finalized') throw new HttpError(409, `Payroll for ${month} must be accrued before reconciliation.`);
    if (run.disbursed_at) throw new HttpError(409, `Payroll for ${month} has already been disbursed.`);
    const existingLinks = database.prepare('SELECT COUNT(*) c FROM payroll_line_advances WHERE payroll_run_id = ?')
      .get(run.id).c;
    if (existingLinks > 0) {
      throw new HttpError(409, `Payroll for ${month} already has advance bindings.`, { apiCode: 'PAYROLL_RECONCILIATION_NOT_REQUIRED' });
    }
    const lines = database.prepare('SELECT * FROM payroll_lines WHERE run_id = ? ORDER BY id').all(run.id);
    const insertLink = database.prepare(`INSERT INTO payroll_line_advances
      (payroll_run_id, payroll_line_id, advance_id, amount_cents) VALUES (?, ?, ?, ?)`);
    let bound = 0;
    const problems = [];
    for (const line of lines) {
      const expected = Number(line.advances_cents ?? 0);
      if (expected === 0) continue;
      const advances = database.prepare(`SELECT id, amount_cents FROM employee_salary_advances
        WHERE employee_id = ? AND month_year = ? AND settled_at IS NULL
          AND id NOT IN (SELECT advance_id FROM payroll_line_advances)
        ORDER BY id`).all(line.employee_id, month);
      let sum = 0;
      for (const advance of advances) {
        if (sum + Number(advance.amount_cents) > expected) continue;
        insertLink.run(run.id, line.id, advance.id, advance.amount_cents);
        sum += Number(advance.amount_cents);
        bound += 1;
      }
      if (sum !== expected) {
        problems.push({ employee_id: line.employee_id, expected, bound: sum });
      }
    }
    if (problems.length > 0) {
      throw new HttpError(409, 'Advance reconciliation could not match every line; correct the advances first.', {
        apiCode: 'PAYROLL_RECONCILIATION_MISMATCH',
        details: problems,
      });
    }
    database.prepare(`UPDATE payroll_runs SET reconciled_at = CURRENT_TIMESTAMP, reconciled_by = ?, reconcile_reason = ?
      WHERE id = ?`).run(actorId, reason, run.id);
    recordAudit({ database, actorId, action: 'reconcile_payroll_advances', entityType: 'payroll_run', entityId: run.id,
      newValues: { month, reason, bound_advances: bound } });
    return { month, boundAdvances: bound, reconciled: true };
  }).immediate();
}
