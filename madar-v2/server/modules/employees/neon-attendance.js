import { createHash } from 'node:crypto';
import { env } from '../../config/env.js';
import { pgExecutor, withTransaction, toIsoString } from '../../database/neon-executor.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, allowOnlyKeys, positiveId, requireObject, requireText } from '../http.js';
import { publishOperationsEvent } from '../operations-events.js';
import { calculateShiftHours } from './attendance.js';

const DEFAULT_TIME_ZONE = 'Africa/Cairo';
const hourMs = 60 * 60 * 1000;

function formatter(timeZone) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
}

function localParts(timestamp, timeZone) {
  return Object.fromEntries(
    formatter(timeZone)
      .formatToParts(new Date(timestamp))
      .filter((part) => part.type !== 'literal')
      .map(({ type, value }) => [type, Number(value)]),
  );
}

function dateKey({ year, month, day }) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function localDate(timestamp, timeZone) {
  return dateKey(localParts(timestamp, timeZone));
}

function nextCalendarDate({ year, month, day }) {
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

function zonedLocalEpoch({ year, month, day }, hour, timeZone, minute = 0, second = 0) {
  const desired = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = desired;
  const dateFormatter = formatter(timeZone);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const parts = Object.fromEntries(
      dateFormatter
        .formatToParts(new Date(guess))
        .filter((part) => part.type !== 'literal')
        .map(({ type, value }) => [type, Number(value)]),
    );
    const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const correction = desired - represented;
    guess += correction;
    if (correction === 0) break;
  }
  return guess;
}

function roundHours(milliseconds) {
  return Math.round((milliseconds / hourMs) * 100) / 100;
}

function parseBusinessLocalDateTime(value, timeZone) {
  const text = requireText(value, 'clockOutLocal', { maxLength: 32 });
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:T| )(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) {
    throw new HttpError(400, 'clockOutLocal must match YYYY-MM-DDTHH:MM.');
  }
  const [, yearText, monthText, dayText, hourText, minuteText, secondText = '00'] = match;
  const day = { year: Number(yearText), month: Number(monthText), day: Number(dayText) };
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  if (day.month < 1 || day.month > 12 || day.day < 1 || day.day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new HttpError(400, 'clockOutLocal must be a valid local date and time.');
  }
  const epoch = zonedLocalEpoch(day, hour, timeZone, minute, second);
  const parts = localParts(epoch, timeZone);
  if (parts.year !== day.year || parts.month !== day.month || parts.day !== day.day
      || parts.hour !== hour || parts.minute !== minute || parts.second !== second) {
    throw new HttpError(400, 'clockOutLocal must be a valid local date and time.');
  }
  return new Date(epoch);
}

function calculateOvertimeSessionHours(clockInTime, clockOutTime, timeZone = DEFAULT_TIME_ZONE) {
  const start = Date.parse(clockInTime);
  const end = Date.parse(clockOutTime);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    throw new HttpError(400, 'Clock-out must be later than clock-in.');
  }
  if (end - start > 366 * 24 * hourMs) {
    throw new HttpError(409, 'This overtime session spans more than one year and requires administrative correction.');
  }
  const firstDay = localParts(start, timeZone);
  const finalDay = localParts(Math.max(start, end - 1), timeZone);
  let day = { year: firstDay.year, month: firstDay.month, day: firstDay.day };
  const lastKey = dateKey(finalDay);
  let normalMilliseconds = 0;
  let holidayMilliseconds = 0;

  for (let count = 0; count < 366; count += 1) {
    const nextDay = nextCalendarDate(day);
    const dayStart = zonedLocalEpoch(day, 0, timeZone);
    const dayEnd = zonedLocalEpoch(nextDay, 0, timeZone);
    const overlap = Math.max(0, Math.min(end, dayEnd) - Math.max(start, dayStart));
    const weekday = new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay();
    if (weekday === 5) holidayMilliseconds += overlap;
    else normalMilliseconds += overlap;
    if (dateKey(day) === lastKey) break;
    day = nextDay;
  }

  return {
    totalHours: roundHours(end - start),
    regularHours: 0,
    overtimeHours: roundHours(normalMilliseconds + holidayMilliseconds),
    normalOvertimeHours: roundHours(normalMilliseconds),
    holidayOvertimeHours: roundHours(holidayMilliseconds),
  };
}

function normalizeLocation(input) {
  const body = requireObject(input, 'location');
  allowOnlyKeys(body, ['latitude', 'longitude', 'accuracy', 'updatedAt', 'speed', 'isMock', 'is_mock', 'mocked', 'mock_flag']);
  const isMock = body.isMock === true || body.is_mock === true || body.mocked === true || body.mock_flag === true;
  if (isMock) {
    throw new HttpError(400, 'تحديد الموقع الجغرافي الوهمي (Mock GPS) غير مسموح به في تسجيل الحضور.');
  }
  const latitude = body.latitude;
  const longitude = body.longitude;
  const accuracy = body.accuracy;
  const speed = typeof body.speed === 'number' && Number.isFinite(body.speed) && body.speed >= 0 ? body.speed : 0;
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90
      || typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180
      || typeof accuracy !== 'number' || !Number.isFinite(accuracy) || accuracy < 0 || accuracy > 250) {
    throw new HttpError(400, 'location must contain valid coordinates and GPS accuracy of 250 meters or better.');
  }
  const updatedAt = requireText(body.updatedAt, 'location.updatedAt', { maxLength: 64 });
  if (!Number.isFinite(Date.parse(updatedAt))) throw new HttpError(400, 'location.updatedAt must be a valid date and time.');
  return { latitude, longitude, accuracy, speed, updatedAt };
}

function mapAttendanceRow(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    employee_id: Number(row.employee_id),
    total_hours: Number(row.total_hours ?? 0),
    regular_hours: Number(row.regular_hours ?? 0),
    overtime_hours: Number(row.overtime_hours ?? 0),
    normal_overtime_hours: Number(row.normal_overtime_hours ?? 0),
    holiday_overtime_hours: Number(row.holiday_overtime_hours ?? 0),
    overtime_approved_by: row.overtime_approved_by != null ? Number(row.overtime_approved_by) : null,
    overtime_session_id: row.overtime_session_id != null ? Number(row.overtime_session_id) : null,
    overtime_total_hours: row.overtime_total_hours != null ? Number(row.overtime_total_hours) : null,
    overtime_session_hours: row.overtime_session_hours != null ? Number(row.overtime_session_hours) : null,
    overtime_normal_hours: row.overtime_normal_hours != null ? Number(row.overtime_normal_hours) : null,
    overtime_holiday_hours: row.overtime_holiday_hours != null ? Number(row.overtime_holiday_hours) : null,
    overtime_request_id: row.overtime_request_id != null ? Number(row.overtime_request_id) : null,
    clock_in_time: toIsoString(row.clock_in_time),
    clock_out_time: toIsoString(row.clock_out_time),
    overtime_clock_in_time: toIsoString(row.overtime_clock_in_time),
    overtime_clock_out_time: toIsoString(row.overtime_clock_out_time),
    overtime_requested_at: toIsoString(row.overtime_requested_at),
    created_at: toIsoString(row.created_at),
  };
}

function mapOvertimeRequestRow(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    employee_id: Number(row.employee_id),
    requested_by: Number(row.requested_by),
    supervisor_id: row.supervisor_id != null ? Number(row.supervisor_id) : null,
    attendance_id: row.attendance_id != null ? Number(row.attendance_id) : null,
    overtime_session_id: row.overtime_session_id != null ? Number(row.overtime_session_id) : null,
    total_hours: row.total_hours != null ? Number(row.total_hours) : null,
    regular_hours: row.regular_hours != null ? Number(row.regular_hours) : null,
    overtime_hours: row.overtime_hours != null ? Number(row.overtime_hours) : null,
    decided_at: toIsoString(row.decided_at),
    created_at: toIsoString(row.created_at),
    updated_at: toIsoString(row.updated_at),
    clock_in_time: toIsoString(row.clock_in_time),
    clock_out_time: toIsoString(row.clock_out_time),
    overtime_clock_in_time: toIsoString(row.overtime_clock_in_time),
    overtime_clock_out_time: toIsoString(row.overtime_clock_out_time),
  };
}

export async function getAttendanceBusinessTimeZoneNeon(executor = pgExecutor) {
  const row = await executor.queryOne("SELECT value FROM settings WHERE key = 'timezone'");
  const configured = row?.value;
  if (typeof configured === 'string' && configured.trim()) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: configured }).format(new Date());
      return configured;
    } catch {
      // Ignore invalid setting and use default.
    }
  }
  return DEFAULT_TIME_ZONE;
}

export async function getAttendanceBusinessDateNeon(executor = pgExecutor, now = new Date()) {
  const tz = await getAttendanceBusinessTimeZoneNeon(executor);
  return localDate(now, tz);
}

export async function getEmployeeLinkedUserIdNeon(employeeId, executor = pgExecutor) {
  const row = await executor.queryOne('SELECT user_id FROM employees WHERE id = $1', [Number(employeeId)]);
  return row?.user_id ? Number(row.user_id) : null;
}

async function assertAttendanceMonthOpenNeon(date, executor) {
  const row = await executor.queryOne('SELECT status FROM payroll_runs WHERE month_year = $1', [date.slice(0, 7)]);
  if (row?.status === 'finalized') {
    throw new HttpError(409, `Attendance for ${date.slice(0, 7)} is locked because payroll has been finalized.`);
  }
}

async function activeEmployeeNeon(employeeId, executor) {
  const employee = await executor.queryOne(
    'SELECT id, name, user_id FROM employees WHERE id = $1 AND active = 1 AND deleted_at IS NULL',
    [employeeId],
  );
  if (!employee) throw new HttpError(404, 'Active employee was not found.');
  return { ...employee, id: Number(employee.id), user_id: employee.user_id != null ? Number(employee.user_id) : null };
}

async function employeeForRepNeon(userId, executor) {
  const employee = await executor.queryOne(
    'SELECT id, name FROM employees WHERE user_id = $1 AND active = 1 AND deleted_at IS NULL',
    [userId],
  );
  if (!employee) throw new HttpError(409, 'This representative does not have an active employee profile.');
  return { ...employee, id: Number(employee.id) };
}

async function getAttendanceRecordNeon(employeeId, date, executor) {
  const row = await executor.queryOne(
    `SELECT attendance.*, employee.name,
        COALESCE(employee.department_label, employee.department) AS department,
        usr.role AS user_role,
        overtime_session.id AS overtime_session_id,
        overtime_session.status AS overtime_session_status,
        overtime_session.clock_in_time AS overtime_clock_in_time,
        overtime_session.clock_out_time AS overtime_clock_out_time,
        overtime_session.clock_in_source AS overtime_clock_in_source,
        overtime_session.clock_out_source AS overtime_clock_out_source,
        overtime_session.clock_in_lat AS overtime_clock_in_lat,
        overtime_session.clock_in_lng AS overtime_clock_in_lng,
        overtime_session.clock_in_accuracy AS overtime_clock_in_accuracy,
        overtime_session.clock_out_lat AS overtime_clock_out_lat,
        overtime_session.clock_out_lng AS overtime_clock_out_lng,
        overtime_session.clock_out_accuracy AS overtime_clock_out_accuracy,
        overtime_session.clock_out_admin_note AS overtime_clock_out_admin_note,
        overtime_session.total_hours AS overtime_total_hours,
        overtime_session.overtime_hours AS overtime_session_hours,
        overtime_session.normal_overtime_hours AS overtime_normal_hours,
        overtime_session.holiday_overtime_hours AS overtime_holiday_hours,
        overtime_session.clock_in_biometric_verified AS overtime_clock_in_biometric_verified,
        overtime_session.clock_out_biometric_verified AS overtime_clock_out_biometric_verified,
        overtime_request.id AS overtime_request_id,
        overtime_request.status AS overtime_request_status,
        overtime_request.reason AS overtime_request_reason,
        overtime_request.created_at AS overtime_requested_at
     FROM employee_daily_attendance attendance
     JOIN employees employee ON employee.id = attendance.employee_id
     LEFT JOIN users usr ON usr.id = employee.user_id
     LEFT JOIN attendance_overtime_sessions overtime_session
       ON overtime_session.employee_id = attendance.employee_id
       AND overtime_session.work_date = attendance.work_date
       AND overtime_session.status != 'cancelled'
     LEFT JOIN LATERAL (
       SELECT id, status, reason, created_at
       FROM attendance_overtime_requests request
       WHERE request.employee_id = attendance.employee_id
         AND request.work_date = attendance.work_date
       ORDER BY request.id DESC
       LIMIT 1
     ) overtime_request ON true
     WHERE attendance.employee_id = $1 AND attendance.work_date = $2`,
    [employeeId, date],
  );
  return mapAttendanceRow(row);
}

async function latestOvertimeRequestNeon(employeeId, date, executor) {
  const row = await executor.queryOne(
    `SELECT * FROM attendance_overtime_requests
     WHERE employee_id = $1 AND work_date = $2
     ORDER BY id DESC LIMIT 1`,
    [employeeId, date],
  );
  return mapOvertimeRequestRow(row);
}

async function overtimeSessionForDateNeon(employeeId, date, executor) {
  return executor.queryOne(
    `SELECT * FROM attendance_overtime_sessions
     WHERE employee_id = $1 AND work_date = $2 AND status != 'cancelled'
     ORDER BY id DESC LIMIT 1`,
    [employeeId, date],
  );
}

async function openAttendanceNeon(employeeId, executor) {
  return executor.queryOne(
    `SELECT * FROM employee_daily_attendance
     WHERE employee_id = $1 AND clock_in_time IS NOT NULL AND clock_out_time IS NULL
     ORDER BY work_date DESC, id DESC LIMIT 1`,
    [employeeId],
  );
}

async function openOvertimeSessionNeon(employeeId, executor) {
  return executor.queryOne(
    `SELECT session.*, request.status AS request_status
     FROM attendance_overtime_sessions session
     JOIN attendance_overtime_requests request ON request.id = session.request_id
     WHERE session.employee_id = $1 AND session.status = 'open'
     ORDER BY session.id DESC LIMIT 1`,
    [employeeId],
  );
}

async function recordAttendanceDutyNeon(executor, userId, action, occurredAt, location) {
  if (action === 'in') {
    await executor.execute(
      `UPDATE rep_duty_sessions SET ended_at = $1, updated_at = CURRENT_TIMESTAMP
       WHERE rep_user_id = $2 AND ended_at IS NULL
         AND ($1::timestamptz - started_at::timestamptz) > INTERVAL '20 hours'`,
      [occurredAt, userId],
    );
    let open = await executor.queryOne(
      'SELECT id FROM rep_duty_sessions WHERE rep_user_id = $1 AND ended_at IS NULL',
      [userId],
    );
    let sessionId = open ? Number(open.id) : null;
    if (!open) {
      const inserted = await executor.queryOne(
        `INSERT INTO rep_duty_sessions (rep_user_id, started_at, start_location_json)
         VALUES ($1, $2, $3) RETURNING id`,
        [userId, occurredAt, location ? JSON.stringify(location) : null],
      );
      sessionId = Number(inserted.id);
    }
    if (location && Number.isFinite(Number(location.latitude)) && Number.isFinite(Number(location.longitude))) {
      const normalized = {
        latitude: Number(location.latitude),
        longitude: Number(location.longitude),
        accuracy: Number(location.accuracy) || 10,
        speed: Number(location.speed) || 0,
        updatedAt: location.updatedAt || occurredAt,
      };
      await executor.execute(
        `UPDATE users SET is_online = 1,
            last_location_json = CASE
              WHEN last_location_json IS NULL
                OR ((last_location_json::jsonb ->> 'updatedAt')::timestamptz <= $1::timestamptz)
                THEN $2
              ELSE last_location_json END
         WHERE id = $3 AND role = 'rep' AND active = 1 AND deleted_at IS NULL`,
        [normalized.updatedAt, JSON.stringify(normalized), userId],
      );
      const workDate = (normalized.updatedAt || occurredAt).slice(0, 10);
      await executor.execute(
        `INSERT INTO rep_gps_points
           (user_id, duty_session_id, work_date, latitude, longitude, accuracy, speed, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT DO NOTHING`,
        [userId, sessionId, workDate, normalized.latitude, normalized.longitude, normalized.accuracy, normalized.speed, normalized.updatedAt],
      ).catch(() => {});
    } else {
      await executor.execute(
        `UPDATE users SET is_online = 1
         WHERE id = $1 AND role = 'rep' AND active = 1 AND deleted_at IS NULL`,
        [userId],
      );
    }
  } else {
    await executor.execute(
      `UPDATE rep_duty_sessions SET ended_at = $1, end_location_json = $2, updated_at = CURRENT_TIMESTAMP
       WHERE rep_user_id = $3 AND ended_at IS NULL AND started_at::timestamptz <= $1::timestamptz`,
      [occurredAt, location ? JSON.stringify(location) : null, userId],
    );
    if (location && Number.isFinite(Number(location.latitude)) && Number.isFinite(Number(location.longitude))) {
      const normalized = {
        latitude: Number(location.latitude),
        longitude: Number(location.longitude),
        accuracy: Number(location.accuracy) || 10,
        speed: Number(location.speed) || 0,
        updatedAt: location.updatedAt || occurredAt,
      };
      await executor.execute(
        `UPDATE users SET is_online = 0,
            last_location_json = CASE
              WHEN last_location_json IS NULL
                OR ((last_location_json::jsonb ->> 'updatedAt')::timestamptz <= $1::timestamptz)
                THEN $2
              ELSE last_location_json END
         WHERE id = $3 AND role = 'rep' AND active = 1 AND deleted_at IS NULL`,
        [normalized.updatedAt, JSON.stringify(normalized), userId],
      );
      const workDate = (normalized.updatedAt || occurredAt).slice(0, 10);
      await executor.execute(
        `INSERT INTO rep_location_breadcrumbs
           (user_id, duty_session_id, work_date, latitude, longitude, accuracy, speed, recorded_at)
         VALUES ($1, NULL, $2, $3, $4, $5, $6, $7)
         ON CONFLICT DO NOTHING`,
        [userId, workDate, normalized.latitude, normalized.longitude, normalized.accuracy, normalized.speed, normalized.updatedAt],
      ).catch(() => {});
    } else {
      await executor.execute(
        "UPDATE users SET is_online = 0 WHERE id = $1 AND role = 'rep'",
        [userId],
      );
    }
  }
}

export async function cancelDailyAttendanceNeon(employeeIdValue, workDateValue, actorId = null, executor = pgExecutor) {
  const employeeId = positiveId(employeeIdValue, 'employeeId');
  const workDate = requireText(workDateValue, 'workDate', { maxLength: 10 });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(workDate) || Number.isNaN(Date.parse(`${workDate}T00:00:00Z`))) {
    throw new HttpError(400, 'workDate must be a valid YYYY-MM-DD date.');
  }
  return withTransaction(executor, async (tx) => {
    const current = await tx.queryOne(
      'SELECT * FROM employee_daily_attendance WHERE employee_id = $1 AND work_date = $2',
      [employeeId, workDate],
    );
    if (!current) throw new HttpError(404, 'Attendance record was not found.');
    if (current.status === 'cancelled') return current;

    const overtimeRequest = await latestOvertimeRequestNeon(employeeId, workDate, tx);
    if (overtimeRequest && ['pending', 'approved', 'used'].includes(overtimeRequest.status)) {
      await tx.execute(
        `UPDATE attendance_overtime_requests SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [overtimeRequest.id],
      );
    }
    const overtimeSession = await overtimeSessionForDateNeon(employeeId, workDate, tx);
    if (overtimeSession) {
      await tx.execute(
        `UPDATE attendance_overtime_sessions SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [overtimeSession.id],
      );
    }
    await tx.execute(
      `UPDATE employee_daily_attendance SET status = 'cancelled',
         clock_in_time = NULL, clock_out_time = NULL, total_hours = 0, regular_hours = 0,
         overtime_hours = 0, normal_overtime_hours = 0, holiday_overtime_hours = 0,
         overtime_status = 'none', overtime_approved_by = NULL,
         notes = CASE WHEN COALESCE(notes, '') = ''
           THEN 'تم إلغاء الحضور بواسطة الإدارة'
           ELSE notes || ' | تم إلغاء الحضور بواسطة الإدارة' END
       WHERE employee_id = $1 AND work_date = $2`,
      [employeeId, workDate],
    );
    const updated = await tx.queryOne(
      'SELECT * FROM employee_daily_attendance WHERE employee_id = $1 AND work_date = $2',
      [employeeId, workDate],
    );
    await recordAuditAsync({
      tx,
      actorId,
      action: 'cancel_attendance',
      entityType: 'employee_daily_attendance',
      entityId: updated.id,
      oldValues: current,
      newValues: updated,
    });
    return updated;
  });
}

export async function revokeDailyAttendanceNeon(employeeIdValue, actorId = null, executor = pgExecutor, now = new Date()) {
  const employeeId = positiveId(employeeIdValue, 'employeeId');
  const workDate = await getAttendanceBusinessDateNeon(executor, now);
  return withTransaction(executor, async (tx) => {
    const current = await tx.queryOne(
      'SELECT * FROM employee_daily_attendance WHERE employee_id = $1 AND work_date = $2',
      [employeeId, workDate],
    );
    if (!current) throw new HttpError(404, 'لا يوجد سجل حضور لهذا الموظف اليوم.');
    if (current.status === 'revoked') return current;

    const overtimeRequest = await latestOvertimeRequestNeon(employeeId, workDate, tx);
    if (overtimeRequest && ['pending', 'approved', 'used'].includes(overtimeRequest.status)) {
      await tx.execute(
        `UPDATE attendance_overtime_requests SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [overtimeRequest.id],
      );
    }
    const overtimeSession = await overtimeSessionForDateNeon(employeeId, workDate, tx);
    if (overtimeSession) {
      await tx.execute(
        `UPDATE attendance_overtime_sessions SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [overtimeSession.id],
      );
    }
    await tx.execute(
      `UPDATE employee_daily_attendance SET status = 'revoked',
         clock_in_time = NULL, clock_out_time = NULL, total_hours = 0, regular_hours = 0,
         overtime_hours = 0, normal_overtime_hours = 0, holiday_overtime_hours = 0,
         overtime_status = 'none', overtime_approved_by = NULL,
         notes = CASE WHEN COALESCE(notes, '') = ''
           THEN 'تم إلغاء الحضور بواسطة الإدارة'
           ELSE notes || ' | تم إلغاء الحضور بواسطة الإدارة' END
       WHERE employee_id = $1 AND work_date = $2`,
      [employeeId, workDate],
    );
    const updated = await tx.queryOne(
      'SELECT * FROM employee_daily_attendance WHERE employee_id = $1 AND work_date = $2',
      [employeeId, workDate],
    );
    await recordAuditAsync({
      tx,
      actorId,
      action: 'revoke_attendance',
      entityType: 'employee_daily_attendance',
      entityId: updated.id,
      oldValues: current,
      newValues: updated,
    });
    return updated;
  });
}

export async function getOverdueAttendanceNeon(executor = pgExecutor, now = new Date()) {
  const timeZone = await getAttendanceBusinessTimeZoneNeon(executor);
  const records = await executor.query(
    `SELECT attendance.id, attendance.employee_id, attendance.work_date,
        attendance.clock_in_time, employee.name,
        COALESCE(employee.department_label, employee.department) AS department
     FROM employee_daily_attendance attendance
     JOIN employees employee ON employee.id = attendance.employee_id
     WHERE attendance.clock_in_time IS NOT NULL AND attendance.clock_out_time IS NULL
       AND employee.active = 1 AND employee.deleted_at IS NULL
     ORDER BY attendance.work_date, LOWER(employee.name)`,
  );
  return records.flatMap((record) => {
    const [year, month, dayOfMonth] = record.work_date.split('-').map(Number);
    const day = { year, month, day: dayOfMonth };
    const endOfShift = zonedLocalEpoch(day, 18, timeZone);
    const overdueMilliseconds = now.valueOf() - endOfShift;
    return overdueMilliseconds > 0 ? [{
      id: Number(record.id),
      employee_id: Number(record.employee_id),
      name: record.name,
      department: record.department,
      work_date: record.work_date,
      clock_in_time: toIsoString(record.clock_in_time),
      overdue_hours: roundHours(overdueMilliseconds),
      overdue_minutes: Math.floor(overdueMilliseconds / 60_000),
    }] : [];
  });
}

async function clockInOvertimeNeon(employeeId, attendance, request, source, location, actorId, tx,
  { now, biometricVerified = false, offlineSync = false, actionUuid = null } = {}) {
  const clockInTime = now.toISOString();
  const claimed = await tx.execute(
    `UPDATE attendance_overtime_requests
     SET status = 'used', updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status = 'approved'`,
    [request.id],
  );
  if (!claimed.rowCount) throw new HttpError(409, 'This overtime request is no longer approved.');
  await tx.execute(
    `INSERT INTO attendance_overtime_sessions
       (request_id, employee_id, work_date, status, clock_in_time, clock_in_source,
        clock_in_lat, clock_in_lng, clock_in_accuracy, clock_in_location_at, clock_in_biometric_verified)
     VALUES ($1, $2, $3, 'open', $4, $5, $6, $7, $8, $9, $10)`,
    [
      request.id, employeeId, attendance.work_date, clockInTime, source,
      location?.latitude ?? null, location?.longitude ?? null, location?.accuracy ?? null,
      location?.updatedAt ?? null, biometricVerified ? 1 : 0,
    ],
  );
  const current = await getAttendanceRecordNeon(employeeId, attendance.work_date, tx);
  await recordAuditAsync({
    tx,
    actorId,
    action: 'overtime_clock_in',
    entityType: 'employee_attendance',
    entityId: attendance.id,
    oldValues: { overtime_request_status: request.status, overtime_clock_in_time: null },
    newValues: {
      overtime_request_id: request.id,
      overtime_clock_in_time: clockInTime,
      overtime_clock_in_source: source,
      overtime_clock_in_lat: location?.latitude ?? null,
      overtime_clock_in_lng: location?.longitude ?? null,
      overtime_clock_in_accuracy: location?.accuracy ?? null,
      overtime_clock_in_location_at: location?.updatedAt ?? null,
      overtime_clock_in_biometric_verified: Boolean(biometricVerified),
      offline_sync: Boolean(offlineSync),
      ...(actionUuid ? { client_action_uuid: actionUuid } : {}),
    },
  });
  return current;
}

async function clockInTxNeon(employeeIdValue, source, location, actorId, tx,
  { now = new Date(), markOnTime = false, biometricVerified = false, offlineSync = false, actionUuid = null } = {}) {
  const employeeId = positiveId(employeeIdValue, 'employeeId');
  const employee = await activeEmployeeNeon(employeeId, tx);
  const timeZone = await getAttendanceBusinessTimeZoneNeon(tx);
  if (source === 'app' && now.valueOf() > Date.now() + 5 * 60 * 1000) {
    throw new HttpError(400, 'Clock-in time cannot be more than five minutes in the future.');
  }
  const date = localDate(now, timeZone);
  const clockInTime = now.toISOString();
  await assertAttendanceMonthOpenNeon(date, tx);
  if (await openAttendanceNeon(employeeId, tx)) {
    throw new HttpError(409, 'This employee already has an open attendance record.');
  }
  if (await openOvertimeSessionNeon(employeeId, tx)) {
    throw new HttpError(409, 'This employee already has an open overtime attendance session.');
  }

  const previous = await getAttendanceRecordNeon(employeeId, date, tx);
  if (previous?.clock_in_time) {
    const overtimeRequest = await latestOvertimeRequestNeon(employeeId, date, tx);
    const overtimeSession = await overtimeSessionForDateNeon(employeeId, date, tx);
    if (overtimeRequest?.status !== 'approved' || overtimeSession) {
      if (overtimeSession) {
        throw new HttpError(409, 'Attendance has already been clocked in for today and the additional overtime session has already been used.');
      }
      throw new HttpError(409, overtimeRequest?.status === 'rejected'
        ? 'The overtime request for today was rejected. Request overtime again before a second clock-in.'
        : 'Attendance has already been clocked in for today. Request and receive overtime approval before a second clock-in.');
    }
    return clockInOvertimeNeon(employee.id, previous, overtimeRequest, source, location, actorId, tx, {
      now, biometricVerified, offlineSync, actionUuid,
    });
  }

  const local = localParts(now.valueOf(), timeZone);
  const weekday = new Date(Date.UTC(local.year, local.month - 1, local.day)).getUTCDay();
  const status = markOnTime || weekday === 5 || local.hour < 9 || (local.hour === 9 && local.minute === 0)
    ? 'present'
    : 'late';

  await tx.execute(
    `INSERT INTO employee_daily_attendance
       (employee_id, work_date, status, overtime_hours, notes, clock_in_time, clock_in_source,
        clock_in_lat, clock_in_lng, clock_in_accuracy, clock_in_location_at,
        clock_out_time, clock_out_source, total_hours, regular_hours,
        overtime_status, overtime_approved_by, clock_in_biometric_verified, clock_out_biometric_verified)
     VALUES ($1, $2, $3, 0, $4, $5, $6, $7, $8, $9, $10, NULL, NULL, 0, 0, 'none', NULL, $11, 0)
     ON CONFLICT(employee_id, work_date) DO UPDATE SET
       status = EXCLUDED.status, overtime_hours = 0, normal_overtime_hours = 0, holiday_overtime_hours = 0,
       clock_in_time = EXCLUDED.clock_in_time,
       clock_in_source = EXCLUDED.clock_in_source, clock_in_lat = EXCLUDED.clock_in_lat,
       clock_in_lng = EXCLUDED.clock_in_lng, clock_in_accuracy = EXCLUDED.clock_in_accuracy,
       clock_in_biometric_verified = EXCLUDED.clock_in_biometric_verified,
       clock_in_location_at = EXCLUDED.clock_in_location_at, clock_out_time = NULL, clock_out_source = NULL,
       clock_out_lat = NULL, clock_out_lng = NULL, clock_out_accuracy = NULL, clock_out_location_at = NULL,
       clock_out_biometric_verified = 0,
       total_hours = 0, regular_hours = 0, overtime_status = 'none', overtime_approved_by = NULL`,
    [
      employee.id, date, status, previous?.notes ?? null, clockInTime, source,
      location?.latitude ?? null, location?.longitude ?? null, location?.accuracy ?? null, location?.updatedAt ?? null,
      biometricVerified ? 1 : 0,
    ],
  );
  const current = await getAttendanceRecordNeon(employee.id, date, tx);
  await recordAuditAsync({
    tx,
    actorId,
    action: 'clock_in',
    entityType: 'employee_attendance',
    entityId: current.id,
    oldValues: previous ? {
      status: previous.status,
      overtime_hours: previous.overtime_hours,
      clock_in_time: previous.clock_in_time,
    } : null,
    newValues: {
      employee_id: employee.id,
      date,
      clock_in_time: clockInTime,
      clock_in_source: source,
      clock_in_lat: location?.latitude ?? null,
      clock_in_lng: location?.longitude ?? null,
      clock_in_accuracy: location?.accuracy ?? null,
      clock_in_location_at: location?.updatedAt ?? null,
      clock_in_biometric_verified: Boolean(biometricVerified),
      offline_sync: Boolean(offlineSync),
      ...(actionUuid ? { client_action_uuid: actionUuid } : {}),
      status,
    },
  });
  return current;
}

async function clockOutOvertimeNeon(employeeId, session, source, location, actorId, tx,
  { now = new Date(), adminNote = null, customTime = false, biometricVerified = false, offlineSync = false, actionUuid = null } = {}) {
  await assertAttendanceMonthOpenNeon(session.work_date, tx);
  const clockOutTime = now.toISOString();
  if (source === 'app' && now.valueOf() > Date.now() + 5 * 60 * 1000) {
    throw new HttpError(400, 'Clock-out time cannot be more than five minutes in the future.');
  }
  const timeZone = await getAttendanceBusinessTimeZoneNeon(tx);
  if (customTime && localDate(now, timeZone).slice(0, 7) !== session.work_date.slice(0, 7)) {
    throw new HttpError(409, 'Clock-out must remain in the same payroll month as the open overtime session.');
  }
  if (source === 'admin' && now.valueOf() > Date.now()) {
    throw new HttpError(400, 'Administrative clock-out time cannot be in the future.');
  }
  const daily = await tx.queryOne(
    'SELECT id FROM employee_daily_attendance WHERE employee_id = $1 AND work_date = $2',
    [employeeId, session.work_date],
  );
  if (!daily) throw new HttpError(409, 'The original attendance record for this overtime session is missing.');
  const hours = calculateOvertimeSessionHours(toIsoString(session.clock_in_time), clockOutTime, timeZone);

  const result = await tx.execute(
    `UPDATE attendance_overtime_sessions
     SET clock_out_time = $1, clock_out_source = $2, clock_out_lat = $3, clock_out_lng = $4,
         clock_out_accuracy = $5, clock_out_location_at = $6, clock_out_biometric_verified = $7,
         clock_out_admin_note = $8, total_hours = $9, overtime_hours = $10,
         normal_overtime_hours = $11, holiday_overtime_hours = $12, status = 'closed',
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $13 AND status = 'open' AND clock_out_time IS NULL`,
    [
      clockOutTime, source, location?.latitude ?? null, location?.longitude ?? null,
      location?.accuracy ?? null, location?.updatedAt ?? null, biometricVerified ? 1 : 0,
      source === 'admin' ? adminNote : null, hours.totalHours, hours.overtimeHours,
      hours.normalOvertimeHours, hours.holidayOvertimeHours, session.id,
    ],
  );
  if (!result.rowCount) throw new HttpError(409, 'This overtime session has already been clocked out.');

  await tx.execute(
    `UPDATE employee_daily_attendance SET
       total_hours = ROUND((COALESCE(total_hours, 0) + $1)::numeric, 2),
       overtime_hours = ROUND((COALESCE(overtime_hours, 0) + $2)::numeric, 2),
       normal_overtime_hours = ROUND((COALESCE(normal_overtime_hours, 0) + $3)::numeric, 2),
       holiday_overtime_hours = ROUND((COALESCE(holiday_overtime_hours, 0) + $4)::numeric, 2),
       overtime_status = CASE WHEN ROUND((COALESCE(overtime_hours, 0) + $5)::numeric, 2) > 0 THEN 'pending' ELSE 'none' END,
       overtime_approved_by = NULL
     WHERE id = $6`,
    [hours.totalHours, hours.overtimeHours, hours.normalOvertimeHours, hours.holidayOvertimeHours, hours.overtimeHours, daily.id],
  );
  const updated = await getAttendanceRecordNeon(employeeId, session.work_date, tx);
  updated.last_clock_out_kind = 'overtime';
  updated.last_clock_out_time = clockOutTime;
  await recordAuditAsync({
    tx,
    actorId,
    action: source === 'admin' ? 'admin_overtime_clock_out' : 'overtime_clock_out',
    entityType: 'employee_attendance',
    entityId: daily.id,
    oldValues: { overtime_clock_out_time: null, overtime_status: 'open' },
    newValues: {
      overtime_session_id: Number(session.id),
      overtime_clock_out_time: clockOutTime,
      overtime_clock_out_source: source,
      overtime_clock_out_lat: location?.latitude ?? null,
      overtime_clock_out_lng: location?.longitude ?? null,
      overtime_clock_out_accuracy: location?.accuracy ?? null,
      overtime_clock_out_location_at: location?.updatedAt ?? null,
      overtime_clock_out_biometric_verified: Boolean(biometricVerified),
      overtime_clock_out_admin_note: source === 'admin' ? adminNote : null,
      overtime_status: 'pending',
      offline_sync: Boolean(offlineSync),
      ...(actionUuid ? { client_action_uuid: actionUuid } : {}),
      ...hours,
    },
  });
  return updated;
}

async function clockOutTxNeon(employeeIdValue, source, location, actorId, tx,
  { now = new Date(), adminNote = null, customTime = false, biometricVerified = false, offlineSync = false, actionUuid = null } = {}) {
  const employeeId = positiveId(employeeIdValue, 'employeeId');
  const employee = await activeEmployeeNeon(employeeId, tx);
  const overtime = await openOvertimeSessionNeon(employee.id, tx);
  if (overtime) {
    return clockOutOvertimeNeon(employee.id, overtime, source, location, actorId, tx, {
      now, adminNote, customTime, biometricVerified, offlineSync, actionUuid,
    });
  }
  const current = await openAttendanceNeon(employee.id, tx);
  if (!current) throw new HttpError(409, 'There is no open attendance record for this employee.');
  await assertAttendanceMonthOpenNeon(current.work_date, tx);
  const clockOutTime = now.toISOString();
  if (source === 'app' && now.valueOf() > Date.now() + 5 * 60 * 1000) {
    throw new HttpError(400, 'Clock-out time cannot be more than five minutes in the future.');
  }
  const timeZone = await getAttendanceBusinessTimeZoneNeon(tx);
  if (customTime && localDate(now, timeZone).slice(0, 7) !== current.work_date.slice(0, 7)) {
    throw new HttpError(409, 'Clock-out must remain in the same payroll month as the open attendance record.');
  }
  if (source === 'admin' && now.valueOf() > Date.now()) {
    throw new HttpError(400, 'Administrative clock-out time cannot be in the future.');
  }
  const hours = calculateShiftHours(toIsoString(current.clock_in_time), clockOutTime, timeZone);
  const overtimeStatus = hours.overtimeHours > 0 ? 'pending' : 'none';

  const result = await tx.execute(
    `UPDATE employee_daily_attendance
     SET clock_out_time = $1, clock_out_source = $2, clock_out_lat = $3, clock_out_lng = $4,
         clock_out_accuracy = $5, clock_out_location_at = $6, clock_out_biometric_verified = $7,
         total_hours = $8, regular_hours = $9, overtime_hours = $10,
         normal_overtime_hours = $11, holiday_overtime_hours = $12, clock_out_admin_note = $13,
         overtime_status = $14, overtime_approved_by = NULL
     WHERE id = $15 AND clock_out_time IS NULL`,
    [
      clockOutTime, source, location?.latitude ?? null, location?.longitude ?? null,
      location?.accuracy ?? null, location?.updatedAt ?? null, biometricVerified ? 1 : 0,
      hours.totalHours, hours.regularHours, hours.overtimeHours,
      hours.normalOvertimeHours, hours.holidayOvertimeHours, source === 'admin' ? adminNote : null,
      overtimeStatus, current.id,
    ],
  );
  if (!result.rowCount) throw new HttpError(409, 'This attendance record has already been clocked out.');
  const updated = await getAttendanceRecordNeon(employee.id, current.work_date, tx);
  await recordAuditAsync({
    tx,
    actorId,
    action: source === 'admin' ? 'admin_clock_out' : 'clock_out',
    entityType: 'employee_attendance',
    entityId: current.id,
    oldValues: {
      clock_out_time: null,
      clock_out_lat: current.clock_out_lat ?? null,
      clock_out_lng: current.clock_out_lng ?? null,
      clock_out_admin_note: current.clock_out_admin_note ?? null,
      overtime_hours: Number(current.overtime_hours ?? 0),
      overtime_status: current.overtime_status,
    },
    newValues: {
      clock_out_time: clockOutTime,
      clock_out_source: source,
      clock_out_lat: location?.latitude ?? null,
      clock_out_lng: location?.longitude ?? null,
      clock_out_accuracy: location?.accuracy ?? null,
      clock_out_location_at: location?.updatedAt ?? null,
      clock_out_biometric_verified: Boolean(biometricVerified),
      offline_sync: Boolean(offlineSync),
      ...(actionUuid ? { client_action_uuid: actionUuid } : {}),
      clock_out_admin_note: source === 'admin' ? adminNote : null,
      ...hours,
      overtime_status: overtimeStatus,
    },
  });
  return updated;
}

export async function clockInForEmployeeNeon(employeeId, actorId, executor = pgExecutor, options = {}) {
  return withTransaction(executor, async (tx) => {
    const attendance = await clockInTxNeon(employeeId, 'admin', null, actorId, tx, { ...options, markOnTime: true });
    const employee = await tx.queryOne('SELECT user_id FROM employees WHERE id = $1', [Number(employeeId)]);
    if (employee?.user_id) {
      const user = await tx.queryOne('SELECT role FROM users WHERE id = $1', [Number(employee.user_id)]);
      if (user?.role === 'rep') {
        await recordAttendanceDutyNeon(
          tx,
          Number(employee.user_id),
          'in',
          attendance.overtime_session_status === 'open' ? attendance.overtime_clock_in_time : attendance.clock_in_time,
          null,
        );
      }
    }
    return attendance;
  });
}

export async function clockOutForEmployeeNeon(employeeId, actorId, executor = pgExecutor, options = {}) {
  const timeZone = await getAttendanceBusinessTimeZoneNeon(executor);
  const customTime = options.clockOutLocal !== undefined;
  const now = !customTime
    ? options.now ?? new Date()
    : parseBusinessLocalDateTime(options.clockOutLocal, timeZone);
  const adminNote = customTime || options.adminNote !== undefined
    ? requireText(options.adminNote, 'adminNote', { maxLength: 1000 })
    : 'تسجيل انصراف يدوي من الإدارة.';
  return withTransaction(executor, async (tx) => {
    const updated = await clockOutTxNeon(employeeId, 'admin', null, actorId, tx, {
      now, adminNote, customTime,
    });
    const employee = await tx.queryOne('SELECT user_id FROM employees WHERE id = $1', [Number(employeeId)]);
    if (employee?.user_id) {
      await recordAttendanceDutyNeon(
        tx,
        Number(employee.user_id),
        'out',
        (updated.last_clock_out_time ?? updated.clock_out_time) || now.toISOString(),
        null,
      );
    }
    return updated;
  });
}

export async function clockInForRepNeon(userId, input, executor = pgExecutor, options = {}) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['location', 'biometricVerified']);
  if (body.biometricVerified !== true) {
    throw new HttpError(400, 'يجب تأكيد المصادقة الحيوية قبل تسجيل الحضور.');
  }
  const location = normalizeLocation(body.location);
  const repUserId = positiveId(userId, 'userId');
  return withTransaction(executor, async (tx) => {
    const employee = await employeeForRepNeon(repUserId, tx);
    const attendance = await clockInTxNeon(employee.id, 'app', location, repUserId, tx, { ...options, biometricVerified: true });
    await recordAttendanceDutyNeon(
      tx,
      repUserId,
      'in',
      attendance.overtime_session_status === 'open' ? attendance.overtime_clock_in_time : attendance.clock_in_time,
      location,
    );
    return attendance;
  });
}

export async function clockOutForRepNeon(userId, input, executor = pgExecutor, options = {}) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['location', 'biometricVerified']);
  if (body.biometricVerified !== true) {
    throw new HttpError(400, 'يجب تأكيد المصادقة الحيوية قبل تسجيل الانصراف.');
  }
  const location = body.location === undefined || body.location === null ? null : normalizeLocation(body.location);
  const repUserId = positiveId(userId, 'userId');
  return withTransaction(executor, async (tx) => {
    const employee = await employeeForRepNeon(repUserId, tx);
    const attendance = await clockOutTxNeon(employee.id, 'app', location, repUserId, tx, { ...options, biometricVerified: true });
    await recordAttendanceDutyNeon(tx, repUserId, 'out', attendance.last_clock_out_time ?? attendance.clock_out_time, location);
    return attendance;
  });
}

export async function syncRepAttendanceActionNeon(userIdValue, input, executor = pgExecutor) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['actionUuid', 'action', 'occurredAt', 'location', 'biometricVerified']);
  const userId = positiveId(userIdValue, 'userId');
  const actionUuid = requireText(body.actionUuid, 'actionUuid', { maxLength: 36 });
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(actionUuid)) {
    throw new HttpError(400, 'actionUuid must be a valid UUID.');
  }
  if (!['in', 'out'].includes(body.action)) throw new HttpError(400, 'action must be in or out.');
  if (body.biometricVerified !== true) throw new HttpError(400, 'يجب تأكيد المصادقة قبل مزامنة الحضور.');
  const occurredAtText = requireText(body.occurredAt, 'occurredAt', { maxLength: 64 });
  const occurredAtMilliseconds = Date.parse(occurredAtText);
  if (!Number.isFinite(occurredAtMilliseconds)) throw new HttpError(400, 'occurredAt must be a valid date and time.');
  if (occurredAtMilliseconds > Date.now() + 5 * 60 * 1000) {
    throw new HttpError(400, 'Attendance time cannot be more than five minutes in the future.');
  }
  const occurredAt = new Date(occurredAtMilliseconds);
  const location = body.location === undefined || body.location === null ? null : normalizeLocation(body.location);
  if (body.action === 'in' && !location) throw new HttpError(400, 'Clock-in requires a GPS fix.');

  const payloadHash = createHash('sha256').update(JSON.stringify({
    userId,
    action: body.action,
    occurredAt: occurredAt.toISOString(),
    location,
    biometricVerified: true,
  })).digest('hex');

  const out = await withTransaction(executor, async (tx) => {
    const employee = await employeeForRepNeon(userId, tx);
    const existing = await tx.queryOne(
      `SELECT action_uuid, rep_user_id, attendance_id, action, payload_sha256
       FROM rep_attendance_sync_actions WHERE action_uuid = $1`,
      [actionUuid],
    );
    if (existing) {
      if (Number(existing.rep_user_id) !== userId || existing.action !== body.action || existing.payload_sha256 !== payloadHash) {
        throw new HttpError(409, 'This attendance action UUID was already used with different data.');
      }
      const record = await tx.queryOne(
        'SELECT employee_id, work_date FROM employee_daily_attendance WHERE id = $1',
        [existing.attendance_id],
      );
      if (!record || Number(record.employee_id) !== Number(employee.id)) {
        throw new HttpError(409, 'The original attendance record for this action is no longer available.');
      }
      return {
        success: true,
        idempotent: true,
        actionUuid,
        attendance: await getAttendanceRecordNeon(employee.id, record.work_date, tx),
        shouldPublish: false,
      };
    }

    const maximumOfflineAgeMs = env.repAttendanceMaxOfflineAgeHours * 60 * 60 * 1000;
    if (Date.now() - occurredAtMilliseconds > maximumOfflineAgeMs) {
      throw new HttpError(409,
        `Offline attendance is older than the allowed ${env.repAttendanceMaxOfflineAgeHours}-hour window and requires administrator review.`,
        { apiCode: 'ATTENDANCE_REVIEW_REQUIRED' });
    }

    let attendance;
    let isIdempotentSuccess = false;
    if (body.action === 'in') {
      const activeRecord = await openAttendanceNeon(employee.id, tx);
      if (activeRecord) {
        if (location && (!activeRecord.clock_in_lat || !activeRecord.clock_in_lng)) {
          await tx.execute(
            `UPDATE employee_daily_attendance
             SET clock_in_lat = COALESCE(clock_in_lat, $1),
                 clock_in_lng = COALESCE(clock_in_lng, $2),
                 clock_in_accuracy = COALESCE(clock_in_accuracy, $3),
                 clock_in_location_at = COALESCE(clock_in_location_at, $4),
                 clock_in_biometric_verified = GREATEST(COALESCE(clock_in_biometric_verified, 0), $5)
             WHERE id = $6`,
            [location.latitude, location.longitude, location.accuracy, location.updatedAt ?? null,
              body.biometricVerified ? 1 : 0, activeRecord.id],
          );
        }
        attendance = await getAttendanceRecordNeon(employee.id, activeRecord.work_date, tx);
        isIdempotentSuccess = true;
      } else {
        attendance = await clockInTxNeon(employee.id, 'app', location, userId, tx, {
          now: occurredAt, biometricVerified: true, offlineSync: true, actionUuid,
        });
      }
    } else {
      const activeRecord = (await openAttendanceNeon(employee.id, tx)) || (await openOvertimeSessionNeon(employee.id, tx));
      if (!activeRecord) {
        const timeZone = await getAttendanceBusinessTimeZoneNeon(tx);
        const todayDate = localDate(occurredAt, timeZone);
        const closed = await getAttendanceRecordNeon(employee.id, todayDate, tx);
        if (closed?.clock_out_time) {
          attendance = closed;
          isIdempotentSuccess = true;
        } else {
          attendance = await clockOutTxNeon(employee.id, 'app', location, userId, tx, {
            now: occurredAt, biometricVerified: true, offlineSync: true, actionUuid,
          });
        }
      } else {
        attendance = await clockOutTxNeon(employee.id, 'app', location, userId, tx, {
          now: occurredAt, biometricVerified: true, offlineSync: true, actionUuid,
        });
      }
    }

    await recordAttendanceDutyNeon(tx, userId, body.action, occurredAt.toISOString(), location);
    await tx.execute(
      `INSERT INTO rep_attendance_sync_actions
         (action_uuid, rep_user_id, attendance_id, action, payload_sha256, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [actionUuid, userId, attendance.id, body.action, payloadHash, occurredAt.toISOString()],
    );
    return { success: true, idempotent: isIdempotentSuccess, actionUuid, attendance, shouldPublish: true };
  });

  if (out.shouldPublish) {
    const details = { userId, employeeId: out.attendance.employee_id, workDate: out.attendance.work_date };
    publishOperationsEvent('attendance.changed', { ...details, action: body.action });
    if (out.attendance.overtime_status === 'pending' && Number(out.attendance.overtime_hours) > 0) {
      publishOperationsEvent('overtime.pending', {
        ...details,
        employeeName: out.attendance.name,
        overtimeHours: Number(out.attendance.overtime_hours),
      });
    }
  }
  const { shouldPublish: _ignore, ...result } = out;
  return result;
}

export async function recordRepMockLocationAttemptNeon(userIdValue, input, executor = pgExecutor) {
  const body = requireObject(input);
  allowOnlyKeys(body, ['action', 'detectedAt', 'is_mock', 'mock_flag']);
  const userId = positiveId(userIdValue, 'userId');
  await employeeForRepNeon(userId, executor);
  const action = requireText(body.action, 'action', { maxLength: 32 });
  if (!['in', 'out', 'tracking', 'visit'].includes(action)) throw new HttpError(400, 'Unsupported GPS action.');
  const isMock = body.is_mock ?? body.mock_flag;
  if (isMock !== true) throw new HttpError(400, 'A confirmed mock-location flag is required.');
  const detectedAtText = body.detectedAt === undefined
    ? new Date().toISOString()
    : requireText(body.detectedAt, 'detectedAt', { maxLength: 64 });
  const detectedAt = Date.parse(detectedAtText);
  if (!Number.isFinite(detectedAt) || detectedAt > Date.now() + 5 * 60 * 1000) {
    throw new HttpError(400, 'detectedAt must be a valid date and time.');
  }
  await recordAuditAsync({
    tx: executor,
    actorId: userId,
    action: 'mock_location_attempt',
    entityType: 'rep_attendance_security',
    entityId: userId,
    newValues: { action, is_mock: 1, detected_at: new Date(detectedAt).toISOString() },
  });
  return { success: true, audited: true };
}

export async function getTodayAttendanceForRepNeon(userId, executor = pgExecutor, now = new Date()) {
  const employee = await employeeForRepNeon(positiveId(userId, 'userId'), executor);
  const date = localDate(now, await getAttendanceBusinessTimeZoneNeon(executor));
  const active = await openAttendanceNeon(employee.id, executor);
  const activeOvertime = await openOvertimeSessionNeon(employee.id, executor);
  const openRecord = active
    ? {
        ...(await getAttendanceRecordNeon(employee.id, active.work_date, executor)),
        activeShiftKind: 'regular',
        activeClockInTime: toIsoString(active.clock_in_time),
        activeClockOutTime: null,
      }
    : activeOvertime
      ? {
          ...(await getAttendanceRecordNeon(employee.id, activeOvertime.work_date, executor)),
          activeShiftKind: 'overtime',
          activeClockInTime: toIsoString(activeOvertime.clock_in_time),
          activeClockOutTime: toIsoString(activeOvertime.clock_out_time) ?? null,
        }
      : null;

  return {
    date,
    attendance: (await getAttendanceRecordNeon(employee.id, date, executor)) ?? null,
    openAttendance: openRecord,
    overtimeRequest: (await latestOvertimeRequestNeon(employee.id, date, executor)) ?? null,
  };
}

export async function requestOvertimeForRepNeon(userIdValue, input = {}, executor = pgExecutor, { now = new Date() } = {}) {
  const userId = positiveId(userIdValue, 'userId');
  const body = requireObject(input ?? {});
  allowOnlyKeys(body, ['reason']);
  const reason = body.reason === undefined || body.reason === null || String(body.reason).trim() === ''
    ? null
    : requireText(body.reason, 'reason', { maxLength: 500 });
  const employee = await employeeForRepNeon(userId, executor);
  const date = localDate(now, await getAttendanceBusinessTimeZoneNeon(executor));
  await assertAttendanceMonthOpenNeon(date, executor);
  const attendance = await getAttendanceRecordNeon(employee.id, date, executor);
  if (!attendance?.clock_in_time || !attendance.clock_out_time || attendance.status === 'cancelled') {
    throw new HttpError(409, 'Clock out from the regular attendance session before requesting overtime.');
  }
  const existing = await latestOvertimeRequestNeon(employee.id, date, executor);
  if (existing?.status === 'pending') {
    throw new HttpError(409, 'An overtime request for today is already waiting for supervisor approval.');
  }
  if (existing?.status === 'approved') {
    throw new HttpError(409, 'An overtime request for today is already approved and ready for the second clock-in.');
  }
  if (existing && ['used'].includes(existing.status)) {
    throw new HttpError(409, 'The overtime session for today has already been used.');
  }
  if (await overtimeSessionForDateNeon(employee.id, date, executor)) {
    throw new HttpError(409, 'An overtime session has already been recorded for today.');
  }

  return withTransaction(executor, async (tx) => {
    const request = await tx.queryOne(
      `INSERT INTO attendance_overtime_requests (employee_id, work_date, requested_by, reason, status)
       VALUES ($1, $2, $3, $4, 'pending')
       RETURNING *`,
      [employee.id, date, userId, reason],
    );
    await recordAuditAsync({
      tx,
      actorId: userId,
      action: 'overtime_requested',
      entityType: 'employee_attendance',
      entityId: attendance.id,
      oldValues: { overtime_request_status: existing?.status ?? null },
      newValues: { overtime_request_id: Number(request.id), work_date: date, reason, status: 'pending' },
    });
    return mapOvertimeRequestRow(request);
  });
}

export async function cancelOvertimeRequestForRepNeon(userIdValue, executor = pgExecutor, { now = new Date() } = {}) {
  const userId = positiveId(userIdValue, 'userId');
  const employee = await employeeForRepNeon(userId, executor);
  const date = localDate(now, await getAttendanceBusinessTimeZoneNeon(executor));
  const current = await latestOvertimeRequestNeon(employee.id, date, executor);
  if (!current) throw new HttpError(404, 'No overtime request was found for today.');
  if (current.status !== 'pending') {
    throw new HttpError(409, 'Only an overtime request still waiting for supervisor approval can be cancelled.');
  }
  const attendance = await getAttendanceRecordNeon(employee.id, date, executor);
  return withTransaction(executor, async (tx) => {
    const update = await tx.execute(
      `UPDATE attendance_overtime_requests
       SET status = 'cancelled', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND status = 'pending'`,
      [current.id],
    );
    if (!update.rowCount) throw new HttpError(409, 'This overtime request has already been reviewed.');
    await recordAuditAsync({
      tx,
      actorId: userId,
      action: 'overtime_request_cancelled',
      entityType: 'employee_attendance',
      entityId: attendance?.id ?? employee.id,
      oldValues: { overtime_request_id: current.id, status: 'pending' },
      newValues: { overtime_request_id: current.id, status: 'cancelled' },
    });
    const row = await tx.queryOne('SELECT * FROM attendance_overtime_requests WHERE id = $1', [current.id]);
    return mapOvertimeRequestRow(row);
  });
}

export async function listOvertimeRequestsNeon(status = 'pending', executor = pgExecutor) {
  const allowed = ['pending', 'approved', 'rejected', 'cancelled', 'used', 'all'];
  if (!allowed.includes(status)) throw new HttpError(400, 'Unsupported overtime request status filter.');
  const rows = await executor.query(
    `SELECT request.id, request.employee_id, employee.name AS employee_name,
        COALESCE(employee.department_label, employee.department) AS department,
        request.work_date, request.reason, request.status, request.requested_by,
        requester.full_name AS requested_by_name, request.supervisor_id,
        supervisor.full_name AS supervisor_name, request.supervisor_note,
        request.decided_at, request.created_at, request.updated_at,
        attendance.id AS attendance_id, attendance.clock_in_time, attendance.clock_out_time,
        attendance.total_hours, attendance.regular_hours, attendance.overtime_hours,
        session.id AS overtime_session_id, session.clock_in_time AS overtime_clock_in_time,
        session.clock_out_time AS overtime_clock_out_time
     FROM attendance_overtime_requests request
     JOIN employees employee ON employee.id = request.employee_id
     LEFT JOIN employee_daily_attendance attendance
       ON attendance.employee_id = request.employee_id AND attendance.work_date = request.work_date
     LEFT JOIN users requester ON requester.id = request.requested_by
     LEFT JOIN users supervisor ON supervisor.id = request.supervisor_id
     LEFT JOIN attendance_overtime_sessions session
       ON session.request_id = request.id AND session.status != 'cancelled'
     WHERE ($1 = 'all' OR request.status = $1)
     ORDER BY request.work_date DESC, request.created_at, request.id`,
    [status],
  );
  return rows.map(mapOvertimeRequestRow);
}

export async function reviewOvertimeRequestNeon(requestIdValue, decision, actorId, executor = pgExecutor, { note = null } = {}) {
  const requestId = positiveId(requestIdValue, 'requestId');
  if (!['approved', 'rejected'].includes(decision)) throw new HttpError(400, 'Unsupported overtime request decision.');
  const supervisorNote = note === undefined || note === null || String(note).trim() === ''
    ? null
    : requireText(note, 'note', { maxLength: 500 });
  const current = await executor.queryOne(
    `SELECT request.*, employee.name AS employee_name
     FROM attendance_overtime_requests request
     JOIN employees employee ON employee.id = request.employee_id
     WHERE request.id = $1`,
    [requestId],
  );
  if (!current) throw new HttpError(404, 'Overtime request was not found.');
  if (current.status !== 'pending') throw new HttpError(409, 'Only a pending overtime request can be approved or rejected.');
  await assertAttendanceMonthOpenNeon(current.work_date, executor);
  const attendance = await executor.queryOne(
    'SELECT id FROM employee_daily_attendance WHERE employee_id = $1 AND work_date = $2',
    [current.employee_id, current.work_date],
  );

  return withTransaction(executor, async (tx) => {
    const update = await tx.execute(
      `UPDATE attendance_overtime_requests
       SET status = $1, supervisor_id = $2, supervisor_note = $3, decided_at = CURRENT_TIMESTAMP,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $4 AND status = 'pending'`,
      [decision, actorId ?? null, supervisorNote, requestId],
    );
    if (!update.rowCount) throw new HttpError(409, 'This overtime request has already been reviewed.');
    await recordAuditAsync({
      tx,
      actorId,
      action: `overtime_request_${decision}`,
      entityType: 'employee_attendance',
      entityId: attendance?.id ?? current.employee_id,
      oldValues: { overtime_request_id: requestId, status: 'pending' },
      newValues: { overtime_request_id: requestId, status: decision, supervisor_note: supervisorNote },
    });
    const row = await tx.queryOne(
      `SELECT request.*, employee.name AS employee_name,
          COALESCE(employee.department_label, employee.department) AS department,
          supervisor.full_name AS supervisor_name
       FROM attendance_overtime_requests request
       JOIN employees employee ON employee.id = request.employee_id
       LEFT JOIN users supervisor ON supervisor.id = request.supervisor_id
       WHERE request.id = $1`,
      [requestId],
    );
    return mapOvertimeRequestRow(row);
  });
}

export async function listPendingOvertimeNeon(executor = pgExecutor) {
  const rows = await executor.query(
    `SELECT attendance.id, attendance.employee_id, employee.name,
        COALESCE(employee.department_label, employee.department) AS department,
        attendance.work_date, attendance.clock_in_time, attendance.clock_out_time,
        attendance.total_hours, attendance.regular_hours, attendance.overtime_hours,
        COALESCE(attendance.normal_overtime_hours, 0) AS normal_overtime_hours,
        COALESCE(attendance.holiday_overtime_hours, 0) AS holiday_overtime_hours,
        attendance.overtime_status
     FROM employee_daily_attendance attendance
     JOIN employees employee ON employee.id = attendance.employee_id
     WHERE attendance.overtime_status = 'pending'
     ORDER BY attendance.work_date, LOWER(employee.name), attendance.id`,
  );
  return rows.map(mapAttendanceRow);
}

export async function reviewOvertimeNeon(attendanceIdValue, decision, actorId, executor = pgExecutor) {
  const attendanceId = positiveId(attendanceIdValue, 'attendanceId');
  if (!['approved', 'rejected'].includes(decision)) throw new HttpError(400, 'Unsupported overtime decision.');
  const current = await executor.queryOne('SELECT * FROM employee_daily_attendance WHERE id = $1', [attendanceId]);
  if (!current) throw new HttpError(404, 'Attendance record was not found.');
  if (current.overtime_status !== 'pending' || !(Number(current.overtime_hours) > 0)) {
    throw new HttpError(409, 'Only pending overtime can be approved or rejected.');
  }
  await assertAttendanceMonthOpenNeon(current.work_date, executor);

  return withTransaction(executor, async (tx) => {
    const update = await tx.execute(
      `UPDATE employee_daily_attendance
       SET overtime_status = $1, overtime_approved_by = $2
       WHERE id = $3 AND overtime_status = 'pending'`,
      [decision, decision === 'approved' ? actorId : null, attendanceId],
    );
    if (!update.rowCount) throw new HttpError(409, 'This overtime decision has already been recorded.');
    await recordAuditAsync({
      tx,
      actorId,
      action: `overtime_${decision}`,
      entityType: 'employee_attendance',
      entityId: attendanceId,
      oldValues: {
        overtime_hours: Number(current.overtime_hours),
        overtime_status: current.overtime_status,
        overtime_approved_by: current.overtime_approved_by,
      },
      newValues: {
        overtime_hours: Number(current.overtime_hours),
        overtime_status: decision,
        overtime_approved_by: decision === 'approved' ? actorId : null,
      },
    });
    const row = await tx.queryOne(
      `SELECT attendance.*, employee.name,
          COALESCE(employee.department_label, employee.department) AS department
       FROM employee_daily_attendance attendance
       JOIN employees employee ON employee.id = attendance.employee_id
       WHERE attendance.id = $1`,
      [attendanceId],
    );
    return mapAttendanceRow(row);
  });
}
