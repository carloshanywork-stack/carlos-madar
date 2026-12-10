import { createHash, randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import sharp from 'sharp';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { deleteFromGDrive, downloadFromGDrive, isGDriveConfigured, uploadToGDrive } from '../gdrive-storage.js';
import { allowOnlyKeys, HttpError, nonNegativeInteger, optionalText, positiveId, requireObject, requireText } from '../http.js';

const MAINTENANCE_STATUSES = ['in_progress', 'review', 'archived'];
const ARCHIVE_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export async function listMaintenanceOrdersNeon(status, executor = pgExecutor, filters = {}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (!MAINTENANCE_STATUSES.includes(status)) {
    throw new HttpError(400, `status is required and must be one of: ${MAINTENANCE_STATUSES.join(', ')}.`);
  }
  const conditions = ['order_record.status = $1', 'order_record.deleted_at IS NULL'];
  const parameters = [status];
  if (filters.month !== undefined && filters.month !== null && filters.month !== '') {
    const month = String(filters.month).trim();
    if (!ARCHIVE_MONTH_PATTERN.test(month)) throw new HttpError(400, 'month must use YYYY-MM format.');
    parameters.push(month);
    conditions.push(`order_record.archive_month = $${parameters.length}`);
  }

  const orders = await executor.query(
    `SELECT order_record.id, order_record.order_code, order_record.client_id,
       client.code AS client_code, client.name AS client_name,
       order_record.status, order_record.notes, order_record.area, order_record.warranty_period_months,
       order_record.petty_cash_disbursed_cents, order_record.actual_expenses_cents,
       order_record.petty_cash_refund_cents, order_record.archived_at, order_record.archive_month,
       order_record.created_at, order_record.updated_at,
       (
         SELECT string_agg(DISTINCT m.area, ',')
         FROM maintenance_cards card
         JOIN machines m ON m.id = card.machine_id
         WHERE card.order_id = order_record.id
           AND card.deleted_at IS NULL
           AND m.area IS NOT NULL
           AND m.area != ''
       ) AS card_areas,
       (SELECT COUNT(*)::int FROM maintenance_cards card WHERE card.order_id = order_record.id AND card.deleted_at IS NULL) AS card_count,
       (SELECT COUNT(*)::int FROM maintenance_order_technicians assigned WHERE assigned.order_id = order_record.id) AS technician_count,
       (SELECT COUNT(*)::int FROM maintenance_order_reps assigned WHERE assigned.order_id = order_record.id) AS representative_count,
       (SELECT string_agg(actor_user.full_name, '، ')
         FROM maintenance_order_reps assigned JOIN users actor_user ON actor_user.id = assigned.user_id
         WHERE assigned.order_id = order_record.id) AS representative_names
     FROM maintenance_orders AS order_record
     JOIN clients AS client ON client.id = order_record.client_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY order_record.created_at DESC, order_record.id DESC`,
    parameters,
  );

  return orders.map((row) => {
    const { card_areas: cardAreas, ...order } = row;
    const areas = [...new Set([order.area, ...(cardAreas ?? '').split(',')]
      .map((area) => String(area ?? '').trim())
      .filter(Boolean))];
    return {
      ...order,
      id: Number(order.id),
      client_id: Number(order.client_id),
      petty_cash_disbursed_cents: Number(order.petty_cash_disbursed_cents ?? 0),
      actual_expenses_cents: Number(order.actual_expenses_cents ?? 0),
      petty_cash_refund_cents: Number(order.petty_cash_refund_cents ?? 0),
      card_count: Number(order.card_count ?? 0),
      technician_count: Number(order.technician_count ?? 0),
      representative_count: Number(order.representative_count ?? 0),
      archived_at: toIsoString(order.archived_at),
      created_at: toIsoString(order.created_at),
      updated_at: toIsoString(order.updated_at),
      areas,
      area_summary: areas.join(' • '),
    };
  });
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(raw ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function getMaintenanceOrderNeon(orderId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const order = await executor.queryOne(
    `SELECT order_record.*, client.code AS client_code, client.name AS client_name,
       client.primary_color AS client_primary_color, client.secondary_color AS client_secondary_color,
       client.logo_path AS client_logo_path
     FROM maintenance_orders AS order_record
     JOIN clients AS client ON client.id = order_record.client_id
     WHERE order_record.id = $1 AND order_record.deleted_at IS NULL`,
    [id],
  );
  if (!order) throw new HttpError(404, 'Maintenance order was not found.');

  const [representatives, technicians, cardRows, allReasons, followUpRows] = await Promise.all([
    executor.query(
      `SELECT actor_user.id, actor_user.username, actor_user.full_name, actor_user.active, assigned.assigned_at
       FROM maintenance_order_reps assigned
       JOIN users actor_user ON actor_user.id = assigned.user_id
       WHERE assigned.order_id = $1
       ORDER BY lower(actor_user.full_name), actor_user.id`,
      [id],
    ),
    executor.query(
      `SELECT employee.id, employee.name, employee.job_title, employee.department
       FROM maintenance_order_technicians assigned
       JOIN employees employee ON employee.id = assigned.employee_id
       WHERE assigned.order_id = $1
       ORDER BY lower(employee.name), employee.id`,
      [id],
    ),
    executor.query(
      `SELECT card.*, m.code AS machine_code, m.name_ar AS machine_name_ar, m.name_en AS machine_name_en,
         m.area AS machine_area, m.latitude, m.longitude
       FROM maintenance_cards card
       JOIN machines m ON m.id = card.machine_id
       WHERE card.order_id = $1 AND card.deleted_at IS NULL
       ORDER BY card.id`,
      [id],
    ),
    executor.query('SELECT id, name FROM maintenance_reasons'),
    executor.query(
      `SELECT follow_up.*, order_record.status AS order_status, card.archived_at AS card_archived_at
       FROM maintenance_card_follow_ups follow_up
       JOIN maintenance_orders order_record ON order_record.id = follow_up.order_id
       JOIN maintenance_cards card ON card.id = follow_up.card_id
       WHERE follow_up.order_id = $1
       ORDER BY CASE follow_up.status WHEN 'open' THEN 0 WHEN 'completed' THEN 1 ELSE 2 END,
         follow_up.due_date, follow_up.id DESC`,
      [id],
    ),
  ]);

  const followUpsByCard = new Map();
  for (const row of followUpRows) {
    const cid = Number(row.card_id);
    if (!followUpsByCard.has(cid)) followUpsByCard.set(cid, []);
    followUpsByCard.get(cid).push({
      id: Number(row.id),
      orderId: Number(row.order_id),
      cardId: cid,
      employeeId: Number(row.assigned_employee_id),
      assignedUserId: Number(row.assigned_user_id),
      employeeName: row.assigned_employee_name_snapshot,
      note: row.note,
      dueDate: row.due_date,
      status: row.status,
      reminderSentAt: toIsoString(row.reminder_sent_at),
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
      completedAt: toIsoString(row.completed_at),
      cancelledAt: toIsoString(row.cancelled_at),
    });
  }

  const reasonMap = new Map(allReasons.map((r) => [Number(r.id), r.name]));
  const cards = cardRows.map((card) => {
    const reasonIds = parseJsonArray(card.reason_ids_json).map(Number);
    return {
      ...card,
      id: Number(card.id),
      order_id: Number(card.order_id),
      machine_id: Number(card.machine_id),
      before_photos: parseJsonArray(card.before_photos_json),
      after_photos: parseJsonArray(card.after_photos_json),
      reason_ids: reasonIds,
      reasons: reasonIds.map((rid) => reasonMap.get(rid)).filter(Boolean),
      follow_ups: followUpsByCard.get(Number(card.id)) ?? [],
      structured_lines: [],
      rep_photos: [],
      archived_at: toIsoString(card.archived_at),
      created_at: toIsoString(card.created_at),
      updated_at: toIsoString(card.updated_at),
    };
  });

  return {
    ...order,
    id: Number(order.id),
    client_id: Number(order.client_id),
    petty_cash_disbursed_cents: Number(order.petty_cash_disbursed_cents ?? 0),
    actual_expenses_cents: Number(order.actual_expenses_cents ?? 0),
    petty_cash_refund_cents: Number(order.petty_cash_refund_cents ?? 0),
    archived_at: toIsoString(order.archived_at),
    created_at: toIsoString(order.created_at),
    updated_at: toIsoString(order.updated_at),
    representatives: representatives.map((r) => ({
      ...r,
      id: Number(r.id),
      active: Number(r.active ?? 0),
      assigned_at: toIsoString(r.assigned_at),
    })),
    technicians: technicians.map((t) => ({ ...t, id: Number(t.id) })),
    cards,
  };
}

function safeMachineCode(value) {
  const code = requireText(value, 'code', { maxLength: 64 });
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(code)) {
    throw new HttpError(400, 'code may contain only letters, numbers, dots, underscores, and hyphens.');
  }
  return code;
}

function normalizeMaintenanceAreaNames(input, label = 'area') {
  const raw = Array.isArray(input) ? input : (typeof input === 'string' ? input.split(/[,،]/) : []);
  const seen = new Set();
  const areas = [];
  for (const item of raw) {
    const trimmed = String(item ?? '').trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      areas.push(trimmed.slice(0, 160));
    }
  }
  if (!areas.length && input !== undefined && input !== null && input !== '') {
    throw new HttpError(400, `${label} must not be blank.`);
  }
  return areas;
}

function integerIdArray(value, label) {
  if (!Array.isArray(value)) throw new HttpError(400, `${label} must be an array.`);
  return Array.from(new Set(value.map((item, idx) => positiveId(item, `${label}[${idx}]`))));
}

export async function listAreasNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(
    `SELECT DISTINCT area FROM machines
     WHERE active = 1 AND deleted_at IS NULL
     ORDER BY area`,
  );
  return rows.map((r) => r.area);
}

export async function listMachinesNeon({ area, search, page = 1, limit = 100, locationStatus = 'all' } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const pageNumber = Number(page ?? 1);
  const pageSize = Number(limit ?? 100);
  if (!Number.isInteger(pageNumber) || pageNumber < 1) throw new HttpError(400, 'page must be a positive integer.');
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) throw new HttpError(400, 'limit must be between 1 and 500.');
  if (!['all', 'located', 'unlocated', 'pending_correction'].includes(locationStatus)) {
    throw new HttpError(400, 'locationStatus must be all, located, unlocated, or pending_correction.');
  }
  const where = ['machine.active = 1', 'machine.deleted_at IS NULL'];
  const params = [];
  if (locationStatus === 'located') where.push('machine.is_location_locked = 1 AND machine.latitude IS NOT NULL AND machine.longitude IS NOT NULL');
  if (locationStatus === 'unlocated') where.push('(machine.is_location_locked != 1 OR machine.latitude IS NULL OR machine.longitude IS NULL)');
  if (locationStatus === 'pending_correction') {
    where.push(`EXISTS (SELECT 1 FROM machine_correction_requests c WHERE c.machine_id = machine.id AND c.status = 'pending')`);
  }
  if (area !== undefined && area !== '') {
    const selectedAreas = normalizeMaintenanceAreaNames(area, 'area');
    if (!selectedAreas.length) throw new HttpError(400, 'area must not be blank.');
    params.push(selectedAreas.map((a) => a.toLowerCase()));
    where.push(`LOWER(machine.area) = ANY($${params.length}::text[])`);
  }
  if (search !== undefined && search !== '') {
    const term = `%${requireText(search, 'search', { maxLength: 160 })}%`;
    params.push(term);
    const p = `$${params.length}`;
    where.push(`(machine.code ILIKE ${p} OR machine.name_ar ILIKE ${p} OR machine.name_en ILIKE ${p} OR machine.area ILIKE ${p})`);
  }
  const condition = where.join(' AND ');
  const countRow = await executor.queryOne(`SELECT COUNT(*)::int AS total FROM machines machine WHERE ${condition}`, params);
  const offset = (pageNumber - 1) * pageSize;
  const rows = await executor.query(
    `SELECT machine.id, machine.code, machine.name_ar, machine.name_en, machine.area,
        machine.area_name, machine.latitude, machine.longitude, machine.is_location_locked,
        machine.geofence_radius_meters, machine.active, machine.created_at,
        (SELECT COUNT(*)::int FROM maintenance_cards card WHERE card.machine_id = machine.id AND card.deleted_at IS NULL) AS order_count,
        (SELECT COUNT(*)::int FROM machine_correction_requests c WHERE c.machine_id = machine.id AND c.status = 'pending') AS pending_correction_count
     FROM machines machine WHERE ${condition}
     ORDER BY LOWER(machine.area), LOWER(machine.name_ar), machine.id
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, pageSize, offset],
  );
  return {
    machines: rows.map((m) => ({
      ...m,
      id: Number(m.id),
      latitude: m.latitude === null ? null : Number(m.latitude),
      longitude: m.longitude === null ? null : Number(m.longitude),
      is_location_locked: Number(m.is_location_locked ?? 0),
      geofence_radius_meters: Number(m.geofence_radius_meters ?? 50),
      active: Number(m.active ?? 0),
      created_at: toIsoString(m.created_at),
    })),
    total: Number(countRow?.total ?? 0),
    areas: await listAreasNeon(executor),
    page: pageNumber,
    limit: pageSize,
  };
}

export async function createMachineNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['code', 'name_ar', 'name_en', 'area']);
  const machine = {
    code: safeMachineCode(body.code),
    nameAr: requireText(body.name_ar, 'name_ar', { maxLength: 200 }),
    nameEn: optionalText(body.name_en, 'name_en', { maxLength: 200 }),
    area: requireText(body.area, 'area', { maxLength: 160 }),
  };

  return withTransaction(executor, async (tx) => {
    const existing = await tx.queryOne(
      'SELECT id, code, name_ar, name_en, area, active, deleted_at FROM machines WHERE LOWER(code) = LOWER($1)',
      [machine.code],
    );
    if (existing) {
      if (existing.deleted_at !== null || Number(existing.active) === 0) {
        await tx.execute(
          'UPDATE machines SET name_ar = $1, name_en = $2, area = $3, active = 1, deleted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $4',
          [machine.nameAr, machine.nameEn, machine.area, existing.id],
        );
        await recordAuditAsync({
          tx, actorId, action: 'restore_and_update', entityType: 'machine', entityId: Number(existing.id),
          oldValues: existing, newValues: { ...machine, active: 1, deleted_at: null },
        });
        const row = await tx.queryOne('SELECT id, code, name_ar, name_en, area, active, created_at FROM machines WHERE id = $1', [existing.id]);
        return { ...row, id: Number(row.id), active: Number(row.active), created_at: toIsoString(row.created_at) };
      }
      throw new HttpError(409, `الماكينة بكود (${machine.code}) مسجلة ونشطة بالفعل باسم "${existing.name_ar}". يمكنك تعديلها من الجدول.`);
    }

    const row = await tx.queryOne(
      `INSERT INTO machines (code, name_ar, name_en, area, updated_at)
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
       RETURNING id, code, name_ar, name_en, area, active, created_at`,
      [machine.code, machine.nameAr, machine.nameEn, machine.area],
    );
    await recordAuditAsync({ tx, actorId, action: 'create', entityType: 'machine', entityId: Number(row.id), newValues: machine });
    return { ...row, id: Number(row.id), active: Number(row.active), created_at: toIsoString(row.created_at) };
  });
}

export async function updateMachineNeon(machineId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(machineId, 'machineId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['code', 'name_ar', 'name_en', 'area']);
  if (!Object.keys(body).length) throw new HttpError(400, 'At least one machine field must be provided.');
  return withTransaction(executor, async (tx) => {
    const current = await tx.queryOne('SELECT * FROM machines WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!current) throw new HttpError(404, 'Machine was not found.');
    const next = {
      code: body.code === undefined ? current.code : safeMachineCode(body.code),
      name_ar: body.name_ar === undefined ? current.name_ar : requireText(body.name_ar, 'name_ar', { maxLength: 200 }),
      name_en: body.name_en === undefined ? current.name_en : optionalText(body.name_en, 'name_en', { maxLength: 200 }),
      area: body.area === undefined ? current.area : requireText(body.area, 'area', { maxLength: 160 }),
    };
    try {
      await tx.execute(
        'UPDATE machines SET code = $1, name_ar = $2, name_en = $3, area = $4, active = 1, deleted_at = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $5',
        [next.code, next.name_ar, next.name_en, next.area, id],
      );
    } catch (error) {
      if (error?.code === '23505') throw new HttpError(409, 'Machine code already exists.');
      throw error;
    }
    await recordAuditAsync({
      tx, actorId, action: 'update', entityType: 'machine', entityId: id,
      oldValues: { code: current.code, name_ar: current.name_ar, name_en: current.name_en, area: current.area }, newValues: next,
    });
    const row = await tx.queryOne('SELECT id, code, name_ar, name_en, area, active, created_at FROM machines WHERE id = $1', [id]);
    return { ...row, id: Number(row.id), active: Number(row.active), created_at: toIsoString(row.created_at) };
  });
}

export async function deactivateMachineNeon(machineId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(machineId, 'machineId');
  return withTransaction(executor, async (tx) => {
    const current = await tx.queryOne('SELECT id, code, name_ar, area, active FROM machines WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!current) throw new HttpError(404, 'Machine was not found.');
    await tx.execute('UPDATE machines SET active = 0, deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
    await recordAuditAsync({ tx, actorId, action: 'deactivate', entityType: 'machine', entityId: id, oldValues: current, newValues: { active: 0 } });
    return { deactivated: true, id };
  });
}

export async function setMachineGeofenceLocationNeon(machineId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(machineId, 'machineId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['latitude', 'longitude', 'areaName']);
  if (typeof body.latitude !== 'number' || !Number.isFinite(body.latitude) || body.latitude < -90 || body.latitude > 90
      || typeof body.longitude !== 'number' || !Number.isFinite(body.longitude) || body.longitude < -180 || body.longitude > 180) {
    throw new HttpError(400, 'latitude and longitude must be valid numeric GPS coordinates.');
  }
  return withTransaction(executor, async (tx) => {
    const machine = await tx.queryOne(
      'SELECT id, code, name_ar, area, area_name, latitude, longitude, is_location_locked, geofence_radius_meters FROM machines WHERE id = $1 AND active = 1 AND deleted_at IS NULL',
      [id],
    );
    if (!machine) throw new HttpError(404, 'Active machine was not found.');
    const areaName = body.areaName === undefined ? (machine.area_name || machine.area) : requireText(body.areaName, 'areaName', { maxLength: 160 });
    await tx.execute(
      `UPDATE machines SET latitude = $1, longitude = $2, area_name = $3, is_location_locked = 1,
         location_confirmed_at = CURRENT_TIMESTAMP, location_confirmed_by = $4, updated_at = CURRENT_TIMESTAMP
       WHERE id = $5`,
      [body.latitude, body.longitude, areaName, actorId, id],
    );
    await recordAuditAsync({
      tx, actorId, action: 'set_geofence', entityType: 'machine', entityId: id,
      oldValues: { latitude: machine.latitude, longitude: machine.longitude, area_name: machine.area_name },
      newValues: { latitude: body.latitude, longitude: body.longitude, area_name: areaName, is_location_locked: 1 },
    });
    const updated = await tx.queryOne('SELECT * FROM machines WHERE id = $1', [id]);
    return { ...updated, id: Number(updated.id), latitude: Number(updated.latitude), longitude: Number(updated.longitude), is_location_locked: Number(updated.is_location_locked) };
  });
}

export async function resetMachineGeofenceLocationNeon(machineId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(machineId, 'machineId');
  return withTransaction(executor, async (tx) => {
    const machine = await tx.queryOne('SELECT id, latitude, longitude, is_location_locked FROM machines WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!machine) throw new HttpError(404, 'Machine was not found.');
    await tx.execute(
      'UPDATE machines SET latitude = NULL, longitude = NULL, is_location_locked = 0, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
      [id],
    );
    await recordAuditAsync({ tx, actorId, action: 'reset_geofence', entityType: 'machine', entityId: id, oldValues: machine, newValues: { is_location_locked: 0 } });
    return { reset: true, id };
  });
}

export async function listMaintenanceRepresentativesNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(
    `SELECT id, username, full_name, active, created_at
     FROM users
     WHERE role = 'rep' AND active = 1 AND deleted_at IS NULL
     ORDER BY LOWER(full_name), id`,
  );
  return rows.map((r) => ({ ...r, id: Number(r.id), active: Number(r.active ?? 0), created_at: toIsoString(r.created_at) }));
}

export async function listMaintenanceReasonCategoriesNeon({ includeInactive = false } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const where = includeInactive ? '' : 'WHERE active = 1';
  const rows = await executor.query(`SELECT * FROM maintenance_reason_categories ${where} ORDER BY sort_order, LOWER(name), id`);
  return rows.map((r) => ({ ...r, id: Number(r.id), active: Number(r.active ?? 0), sort_order: Number(r.sort_order ?? 0) }));
}

export async function createMaintenanceReasonCategoryNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['name', 'sortOrder']);
  const name = requireText(body.name, 'name', { maxLength: 160 });
  const sortOrder = body.sortOrder === undefined ? 0 : nonNegativeInteger(body.sortOrder, 'sortOrder');
  return withTransaction(executor, async (tx) => {
    const row = await tx.queryOne(
      'INSERT INTO maintenance_reason_categories (name, sort_order) VALUES ($1, $2) RETURNING *',
      [name, sortOrder],
    );
    await recordAuditAsync({ tx, actorId, action: 'create', entityType: 'maintenance_reason_category', entityId: Number(row.id), newValues: { name, sortOrder } });
    return { ...row, id: Number(row.id), active: Number(row.active ?? 1) };
  });
}

export async function updateMaintenanceReasonCategoryNeon(categoryId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(categoryId, 'categoryId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['name', 'sortOrder', 'active']);
  return withTransaction(executor, async (tx) => {
    const current = await tx.queryOne('SELECT * FROM maintenance_reason_categories WHERE id = $1', [id]);
    if (!current) throw new HttpError(404, 'Maintenance reason category was not found.');
    const name = body.name === undefined ? current.name : requireText(body.name, 'name', { maxLength: 160 });
    const sortOrder = body.sortOrder === undefined ? Number(current.sort_order) : nonNegativeInteger(body.sortOrder, 'sortOrder');
    const active = body.active === undefined ? Number(current.active) : (body.active ? 1 : 0);
    await tx.execute('UPDATE maintenance_reason_categories SET name = $1, sort_order = $2, active = $3 WHERE id = $4', [name, sortOrder, active, id]);
    await recordAuditAsync({ tx, actorId, action: 'update', entityType: 'maintenance_reason_category', entityId: id, oldValues: current, newValues: { name, sortOrder, active } });
    const row = await tx.queryOne('SELECT * FROM maintenance_reason_categories WHERE id = $1', [id]);
    return { ...row, id: Number(row.id), active: Number(row.active) };
  });
}

export async function listMaintenanceActionTypesNeon({ includeInactive = false } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const where = includeInactive ? '' : 'WHERE active = 1';
  const rows = await executor.query(`SELECT * FROM maintenance_action_types ${where} ORDER BY sort_order, LOWER(name), id`);
  return rows.map((r) => ({ ...r, id: Number(r.id), active: Number(r.active ?? 0), sort_order: Number(r.sort_order ?? 0) }));
}

export async function createMaintenanceActionTypeNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['name', 'sortOrder']);
  const name = requireText(body.name, 'name', { maxLength: 160 });
  const sortOrder = body.sortOrder === undefined ? 0 : nonNegativeInteger(body.sortOrder, 'sortOrder');
  return withTransaction(executor, async (tx) => {
    const row = await tx.queryOne(
      'INSERT INTO maintenance_action_types (name, sort_order) VALUES ($1, $2) RETURNING *',
      [name, sortOrder],
    );
    await recordAuditAsync({ tx, actorId, action: 'create', entityType: 'maintenance_action_type', entityId: Number(row.id), newValues: { name, sortOrder } });
    return { ...row, id: Number(row.id), active: Number(row.active ?? 1) };
  });
}

export async function updateMaintenanceActionTypeNeon(actionId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(actionId, 'actionId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['name', 'sortOrder', 'active']);
  return withTransaction(executor, async (tx) => {
    const current = await tx.queryOne('SELECT * FROM maintenance_action_types WHERE id = $1', [id]);
    if (!current) throw new HttpError(404, 'Maintenance action type was not found.');
    const name = body.name === undefined ? current.name : requireText(body.name, 'name', { maxLength: 160 });
    const sortOrder = body.sortOrder === undefined ? Number(current.sort_order) : nonNegativeInteger(body.sortOrder, 'sortOrder');
    const active = body.active === undefined ? Number(current.active) : (body.active ? 1 : 0);
    await tx.execute('UPDATE maintenance_action_types SET name = $1, sort_order = $2, active = $3 WHERE id = $4', [name, sortOrder, active, id]);
    await recordAuditAsync({ tx, actorId, action: 'update', entityType: 'maintenance_action_type', entityId: id, oldValues: current, newValues: { name, sortOrder, active } });
    const row = await tx.queryOne('SELECT * FROM maintenance_action_types WHERE id = $1', [id]);
    return { ...row, id: Number(row.id), active: Number(row.active) };
  });
}

export async function listMaintenanceReasonsNeon({ includeInactive = false } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const where = includeInactive ? '' : 'WHERE reason.active = 1';
  const rows = await executor.query(
    `SELECT reason.*, cat.name AS category_group_name
     FROM maintenance_reasons reason
     LEFT JOIN maintenance_reason_categories cat ON cat.id = reason.category_group_id
     ${where}
     ORDER BY LOWER(reason.name), reason.id`,
  );
  return rows.map((r) => ({
    ...r,
    id: Number(r.id),
    active: Number(r.active ?? 0),
    category_group_id: r.category_group_id === null ? null : Number(r.category_group_id),
    usage_count: 0,
  }));
}

export async function createMaintenanceReasonNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['name', 'category', 'actionMeaning', 'unit', 'categoryGroupId']);
  const name = requireText(body.name, 'name', { maxLength: 200 });
  const category = optionalText(body.category, 'category', { maxLength: 120 }) ?? 'عام';
  const actionMeaning = optionalText(body.actionMeaning, 'actionMeaning', { maxLength: 240 }) ?? name;
  const unit = optionalText(body.unit, 'unit', { maxLength: 50 }) ?? 'وحدة';
  const categoryGroupId = body.categoryGroupId === undefined || body.categoryGroupId === null
    ? null
    : positiveId(body.categoryGroupId, 'categoryGroupId');
  return withTransaction(executor, async (tx) => {
    const row = await tx.queryOne(
      `INSERT INTO maintenance_reasons (name, category, action_meaning, unit, category_group_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [name, category, actionMeaning, unit, categoryGroupId],
    );
    await recordAuditAsync({ tx, actorId, action: 'create', entityType: 'maintenance_reason', entityId: Number(row.id), newValues: { name, category, actionMeaning, unit } });
    return { ...row, id: Number(row.id), active: Number(row.active ?? 1) };
  });
}

export async function updateMaintenanceReasonNeon(reasonId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(reasonId, 'reasonId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['name', 'category', 'actionMeaning', 'unit', 'categoryGroupId', 'active']);
  return withTransaction(executor, async (tx) => {
    const current = await tx.queryOne('SELECT * FROM maintenance_reasons WHERE id = $1', [id]);
    if (!current) throw new HttpError(404, 'Maintenance reason was not found.');
    const name = body.name === undefined ? current.name : requireText(body.name, 'name', { maxLength: 200 });
    const category = body.category === undefined ? current.category : (optionalText(body.category, 'category', { maxLength: 120 }) ?? current.category);
    const actionMeaning = body.actionMeaning === undefined ? current.action_meaning : (optionalText(body.actionMeaning, 'actionMeaning', { maxLength: 240 }) ?? name);
    const unit = body.unit === undefined ? current.unit : (optionalText(body.unit, 'unit', { maxLength: 50 }) ?? current.unit);
    const categoryGroupId = body.categoryGroupId === undefined ? current.category_group_id : (body.categoryGroupId === null ? null : positiveId(body.categoryGroupId, 'categoryGroupId'));
    const active = body.active === undefined ? Number(current.active) : (body.active ? 1 : 0);
    await tx.execute(
      'UPDATE maintenance_reasons SET name = $1, category = $2, action_meaning = $3, unit = $4, category_group_id = $5, active = $6, updated_at = CURRENT_TIMESTAMP WHERE id = $7',
      [name, category, actionMeaning, unit, categoryGroupId, active, id],
    );
    await recordAuditAsync({ tx, actorId, action: 'update', entityType: 'maintenance_reason', entityId: id, oldValues: current, newValues: { name, category, actionMeaning, unit, active } });
    const row = await tx.queryOne('SELECT * FROM maintenance_reasons WHERE id = $1', [id]);
    return { ...row, id: Number(row.id), active: Number(row.active) };
  });
}

export async function deactivateMaintenanceReasonNeon(reasonId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(reasonId, 'reasonId');
  return withTransaction(executor, async (tx) => {
    const current = await tx.queryOne('SELECT * FROM maintenance_reasons WHERE id = $1', [id]);
    if (!current) throw new HttpError(404, 'Maintenance reason was not found.');
    await tx.execute('UPDATE maintenance_reasons SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
    await recordAuditAsync({ tx, actorId, action: 'deactivate', entityType: 'maintenance_reason', entityId: id, oldValues: current, newValues: { active: 0 } });
    return { deactivated: true, id };
  });
}

async function nextMaintenanceOrderCodeNeon(tx) {
  const row = await tx.queryOne("SELECT COALESCE(MAX(id), 0)::int AS max_id FROM maintenance_orders");
  const next = Number(row?.max_id ?? 0) + 1;
  return `MNT-${String(next).padStart(4, '0')}`;
}

export async function createMaintenanceOrderNeon(input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const body = requireObject(input);
  allowOnlyKeys(body, ['clientId', 'area', 'areas', 'employeeIds', 'repUserIds', 'notes', 'pettyCashDisbursedCents', 'autoPopulateAreaMachines']);
  const clientId = positiveId(body.clientId, 'clientId');
  if (body.areas !== undefined && !Array.isArray(body.areas)) {
    throw new HttpError(400, 'areas must be an array of area names.');
  }
  const selectedAreas = normalizeMaintenanceAreaNames(body.areas ?? body.area, 'area');
  if (!selectedAreas.length) throw new HttpError(400, 'Select at least one maintenance area.');
  const area = selectedAreas.join('، ');
  const autoPopulateAreaMachines = body.autoPopulateAreaMachines === true;
  const employeeIds = integerIdArray(body.employeeIds ?? [], 'employeeIds');
  const repUserIds = body.repUserIds === undefined ? [] : integerIdArray(body.repUserIds, 'repUserIds');
  const notes = optionalText(body.notes, 'notes', { maxLength: 10000 });
  const pettyCashDisbursedCents = body.pettyCashDisbursedCents === undefined ? 0 : nonNegativeInteger(body.pettyCashDisbursedCents, 'pettyCashDisbursedCents');

  const orderId = await withTransaction(executor, async (tx) => {
    const client = await tx.queryOne('SELECT id FROM clients WHERE id = $1 AND deleted_at IS NULL', [clientId]);
    if (!client) throw new HttpError(404, 'Active client was not found.');
    const orderCode = await nextMaintenanceOrderCodeNeon(tx);
    const inserted = await tx.queryOne(
      `INSERT INTO maintenance_orders (order_code, client_id, area, notes, petty_cash_disbursed_cents, created_by)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [orderCode, clientId, area, notes, pettyCashDisbursedCents, actorId],
    );
    const id = Number(inserted.id);
    if (pettyCashDisbursedCents > 0) {
      await tx.execute(
        `INSERT INTO treasury_entries (kind, category, amount_cents, maintenance_order_id, reference, notes, created_by)
         VALUES ('expense', 'عهدة نقدية صيانة', $1, $2, $3, 'Maintenance petty cash custody advance', $4)`,
        [pettyCashDisbursedCents, id, orderCode, actorId],
      );
    }
    for (const empId of employeeIds) {
      await tx.execute('INSERT INTO maintenance_order_technicians (order_id, employee_id) VALUES ($1, $2)', [id, empId]);
    }
    for (const userId of repUserIds) {
      await tx.execute('INSERT INTO maintenance_order_reps (order_id, user_id, assigned_by) VALUES ($1, $2, $3)', [id, userId, actorId]);
    }
    if (autoPopulateAreaMachines) {
      const areaMachines = await tx.query(
        `SELECT id, area FROM machines
         WHERE active = 1 AND deleted_at IS NULL AND LOWER(area) = ANY($1::text[])
         ORDER BY LOWER(area), LOWER(code), id`,
        [selectedAreas.map((a) => a.toLowerCase())],
      );
      if (!areaMachines.length) throw new HttpError(400, 'No active machines were found in the selected areas.');
      for (const m of areaMachines) {
        await tx.execute('INSERT INTO maintenance_cards (order_id, machine_id) VALUES ($1, $2)', [id, Number(m.id)]);
        await tx.execute(
          `INSERT INTO client_machines (client_id, machine_id, site_area) VALUES ($1, $2, $3)
           ON CONFLICT (client_id, machine_id) DO UPDATE SET site_area = EXCLUDED.site_area, active = 1, last_seen_at = CURRENT_TIMESTAMP`,
          [clientId, Number(m.id), m.area],
        );
      }
    }
    await recordAuditAsync({
      tx, actorId, action: 'create', entityType: 'maintenance_order', entityId: id,
      newValues: { order_code: orderCode, client_id: clientId, area, areas: selectedAreas, employee_ids: employeeIds, representative_user_ids: repUserIds },
    });
    return id;
  });
  return getMaintenanceOrderNeon(orderId, executor);
}

export async function replaceMaintenanceOrderRepresentativesNeon(orderId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['repUserIds']);
  const repUserIds = integerIdArray(body.repUserIds ?? [], 'repUserIds');

  return withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT id, order_code, status FROM maintenance_orders WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!order) throw new HttpError(404, 'Maintenance order was not found.');
    const previousRows = await tx.query('SELECT user_id FROM maintenance_order_reps WHERE order_id = $1', [id]);
    const previousRepUserIds = previousRows.map((r) => Number(r.user_id));
    await tx.execute('DELETE FROM maintenance_order_reps WHERE order_id = $1', [id]);
    for (const userId of repUserIds) {
      await tx.execute('INSERT INTO maintenance_order_reps (order_id, user_id, assigned_by) VALUES ($1, $2, $3)', [id, userId, actorId]);
    }
    const representatives = await tx.query(
      `SELECT u.id, u.username, u.full_name, u.active, mor.assigned_at
       FROM maintenance_order_reps mor JOIN users u ON u.id = mor.user_id
       WHERE mor.order_id = $1 ORDER BY LOWER(u.full_name), u.id`,
      [id],
    );
    await recordAuditAsync({
      tx, actorId, action: 'replace_representatives', entityType: 'maintenance_order', entityId: id,
      oldValues: { rep_user_ids: previousRepUserIds }, newValues: { rep_user_ids: repUserIds },
    });
    const notifyRepUserIds = Array.from(new Set([...repUserIds, ...previousRepUserIds]));
    return {
      representatives: representatives.map((r) => ({ ...r, id: Number(r.id), active: Number(r.active ?? 0), assigned_at: toIsoString(r.assigned_at) })),
      assignedRepUserIds: repUserIds,
      previousRepUserIds,
      notifyRepUserIds,
    };
  });
}

export async function deleteMaintenanceOrderNeon(orderId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  return withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT id, order_code FROM maintenance_orders WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!order) throw new HttpError(404, 'Maintenance order was not found.');
    await tx.execute('UPDATE maintenance_cards SET deleted_at = CURRENT_TIMESTAMP WHERE order_id = $1 AND deleted_at IS NULL', [id]);
    await tx.execute('UPDATE maintenance_orders SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
    await recordAuditAsync({ tx, actorId, action: 'delete', entityType: 'maintenance_order', entityId: id, oldValues: order });
    return { deleted: true, id };
  });
}

export async function addMaintenanceCardNeon(orderId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['machineId', 'notes']);
  const machineId = positiveId(body.machineId, 'machineId');
  const notes = optionalText(body.notes, 'notes', { maxLength: 10000 });

  const cardId = await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT id, client_id, status, area FROM maintenance_orders WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!order) throw new HttpError(404, 'Maintenance order was not found.');
    if (order.status !== 'in_progress') throw new HttpError(409, 'Inspection cards can only be added while the order is in progress.');
    const machine = await tx.queryOne('SELECT id, area FROM machines WHERE id = $1 AND active = 1 AND deleted_at IS NULL', [machineId]);
    if (!machine) throw new HttpError(404, 'Active machine was not found.');
    const inserted = await tx.queryOne(
      'INSERT INTO maintenance_cards (order_id, machine_id, notes) VALUES ($1, $2, $3) RETURNING id',
      [id, machineId, notes],
    );
    const cid = Number(inserted.id);
    await tx.execute(
      `INSERT INTO client_machines (client_id, machine_id, site_area) VALUES ($1, $2, $3)
       ON CONFLICT (client_id, machine_id) DO UPDATE SET site_area = EXCLUDED.site_area, active = 1, last_seen_at = CURRENT_TIMESTAMP`,
      [Number(order.client_id), machineId, machine.area],
    );
    await recordAuditAsync({ tx, actorId, action: 'create', entityType: 'maintenance_card', entityId: cid, newValues: { order_id: id, machine_id: machineId, notes } });
    return cid;
  });
  const order = await getMaintenanceOrderNeon(id, executor);
  return order.cards.find((c) => c.id === cardId);
}

export async function deleteMaintenanceCardNeon(orderId, cardId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const targetCardId = positiveId(cardId, 'cardId');
  return withTransaction(executor, async (tx) => {
    const card = await tx.queryOne('SELECT id, order_id FROM maintenance_cards WHERE id = $1 AND order_id = $2 AND deleted_at IS NULL', [targetCardId, id]);
    if (!card) throw new HttpError(404, 'Maintenance card was not found.');
    await tx.execute('UPDATE maintenance_cards SET deleted_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [targetCardId]);
    await recordAuditAsync({ tx, actorId, action: 'delete', entityType: 'maintenance_card', entityId: targetCardId, oldValues: card });
    return { deleted: true, id: targetCardId };
  });
}

export async function populateMaintenanceOrderAreaNeon(orderId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['area']);
  const area = requireText(body.area, 'area', { maxLength: 160 });

  const addedCount = await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT id, client_id, status, area FROM maintenance_orders WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!order) throw new HttpError(404, 'Maintenance order was not found.');
    if (order.status !== 'in_progress') throw new HttpError(409, 'Machines can only be added while the order is in progress.');
    const machines = await tx.query(
      `SELECT machine.id, machine.area FROM machines machine
       WHERE machine.active = 1 AND machine.deleted_at IS NULL AND LOWER(machine.area) = LOWER($1)
         AND NOT EXISTS (SELECT 1 FROM maintenance_cards card WHERE card.order_id = $2 AND card.machine_id = machine.id AND card.deleted_at IS NULL)
       ORDER BY machine.id`,
      [area, id],
    );
    for (const m of machines) {
      await tx.execute('INSERT INTO maintenance_cards (order_id, machine_id) VALUES ($1, $2)', [id, Number(m.id)]);
      await tx.execute(
        `INSERT INTO client_machines (client_id, machine_id, site_area) VALUES ($1, $2, $3)
         ON CONFLICT (client_id, machine_id) DO UPDATE SET site_area = EXCLUDED.site_area, active = 1, last_seen_at = CURRENT_TIMESTAMP`,
        [Number(order.client_id), Number(m.id), m.area],
      );
    }
    if (!order.area) {
      await tx.execute('UPDATE maintenance_orders SET area = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [area, id]);
    }
    await recordAuditAsync({ tx, actorId, action: 'populate_area', entityType: 'maintenance_order', entityId: id, newValues: { area, added_count: machines.length } });
    return machines.length;
  });
  return { order: await getMaintenanceOrderNeon(id, executor), addedCount };
}

export async function updateMaintenanceCardNeon(orderId, cardId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const targetCardId = positiveId(cardId, 'cardId');
  const body = requireObject(input);

  await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT id, status FROM maintenance_orders WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!order) throw new HttpError(404, 'Maintenance order was not found.');
    const card = await tx.queryOne('SELECT * FROM maintenance_cards WHERE id = $1 AND order_id = $2 AND deleted_at IS NULL', [targetCardId, id]);
    if (!card) throw new HttpError(404, 'Maintenance card was not found.');

    const notes = body.notes !== undefined ? optionalText(body.notes, 'notes', { maxLength: 10000 }) : card.notes;
    const status = body.status !== undefined ? requireText(body.status, 'status', { maxLength: 32 }) : card.status;
    let reasonIdsJson = card.reason_ids_json;
    let reasonId = card.reason_id;
    if (body.reasonIds !== undefined) {
      const ids = integerIdArray(body.reasonIds, 'reasonIds');
      reasonIdsJson = JSON.stringify(ids);
      reasonId = ids[0] ?? null;
    } else if (body.reasonId !== undefined) {
      reasonId = body.reasonId === null ? null : positiveId(body.reasonId, 'reasonId');
      reasonIdsJson = reasonId ? JSON.stringify([reasonId]) : '[]';
    }
    await tx.execute(
      `UPDATE maintenance_cards
       SET notes = $1, status = $2, reason_id = $3, reason_ids_json = $4, updated_at = CURRENT_TIMESTAMP
       WHERE id = $5`,
      [notes, status, reasonId, reasonIdsJson, targetCardId],
    );
    await recordAuditAsync({
      tx, actorId, action: 'update', entityType: 'maintenance_card', entityId: targetCardId,
      oldValues: { notes: card.notes, status: card.status, reason_id: card.reason_id },
      newValues: { notes, status, reason_id: reasonId },
    });
  });

  const order = await getMaintenanceOrderNeon(id, executor);
  return order.cards.find((c) => c.id === targetCardId);
}

export async function transitionMaintenanceToReviewNeon(orderId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT id, status FROM maintenance_orders WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!order) throw new HttpError(404, 'Maintenance order was not found.');
    if (order.status !== 'in_progress') throw new HttpError(409, 'Only in-progress maintenance orders can move to review.');
    await tx.execute("UPDATE maintenance_orders SET status = 'review', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [id]);
    await tx.execute('DELETE FROM rep_machine_work_leases WHERE card_id IN (SELECT id FROM maintenance_cards WHERE order_id = $1)', [id]);
    await recordAuditAsync({ tx, actorId, action: 'status_transition', entityType: 'maintenance_order', entityId: id, oldValues: { status: order.status }, newValues: { status: 'review' } });
  });
  return getMaintenanceOrderNeon(id, executor);
}

export async function archiveMaintenanceOrderNeon(orderId, input, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const body = requireObject(input);
  allowOnlyKeys(body, ['warrantyPeriodMonths', 'actualExpensesCents', 'archiveMonth']);
  if (![3, 6].includes(body.warrantyPeriodMonths)) throw new HttpError(400, 'warrantyPeriodMonths must be 3 or 6.');
  const actualExpensesCents = nonNegativeInteger(body.actualExpensesCents, 'actualExpensesCents');
  const selectedMonth = body.archiveMonth === undefined ? new Date().toISOString().slice(0, 7) : requireText(body.archiveMonth, 'archiveMonth', { maxLength: 7 });
  if (!ARCHIVE_MONTH_PATTERN.test(selectedMonth)) throw new HttpError(400, 'archiveMonth must use YYYY-MM format.');

  await withTransaction(executor, async (tx) => {
    const order = await tx.queryOne('SELECT * FROM maintenance_orders WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!order) throw new HttpError(404, 'Maintenance order was not found.');
    if (order.status !== 'review') throw new HttpError(409, 'Only maintenance orders in review can be archived.');
    const refundCents = Number(order.petty_cash_disbursed_cents ?? 0) - actualExpensesCents;
    if (refundCents < 0) throw new HttpError(400, 'actualExpensesCents cannot exceed the petty cash disbursed to this order.');

    await tx.execute(
      `UPDATE maintenance_orders
       SET status = 'archived', warranty_period_months = $1, actual_expenses_cents = $2,
           petty_cash_refund_cents = $3, archived_at = CURRENT_TIMESTAMP, archived_by = $4,
           archive_month = $5, updated_at = CURRENT_TIMESTAMP
       WHERE id = $6`,
      [body.warrantyPeriodMonths, actualExpensesCents, refundCents, actorId, selectedMonth, id],
    );
    await tx.execute('DELETE FROM rep_machine_work_leases WHERE card_id IN (SELECT id FROM maintenance_cards WHERE order_id = $1)', [id]);
    const refundAdjustment = refundCents - Number(order.petty_cash_refund_cents ?? 0);
    if (refundAdjustment !== 0) {
      await tx.execute(
        `INSERT INTO treasury_entries (kind, category, amount_cents, maintenance_order_id, reference, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          refundAdjustment > 0 ? 'income' : 'expense',
          refundAdjustment > 0 ? 'رد عهدة صيانة' : 'تسوية رد عهدة صيانة بعد إعادة الفتح',
          Math.abs(refundAdjustment),
          id,
          order.order_code,
          'Maintenance petty cash settlement',
          actorId,
        ],
      );
    }
    await recordAuditAsync({ tx, actorId, action: 'archive', entityType: 'maintenance_order', entityId: id, oldValues: { status: order.status }, newValues: { status: 'archived', archive_month: selectedMonth } });
  });
  return getMaintenanceOrderNeon(id, executor);
}

export async function archiveMaintenanceCardNeon(orderId, cardId, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const targetCardId = positiveId(cardId, 'cardId');
  return withTransaction(executor, async (tx) => {
    const card = await tx.queryOne('SELECT id, status, archived_at FROM maintenance_cards WHERE id = $1 AND order_id = $2 AND deleted_at IS NULL', [targetCardId, id]);
    if (!card) throw new HttpError(404, 'Maintenance card was not found.');
    await tx.execute('UPDATE maintenance_cards SET archived_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [targetCardId]);
    await recordAuditAsync({ tx, actorId, action: 'archive_card', entityType: 'maintenance_card', entityId: targetCardId, oldValues: card, newValues: { archived: true } });
    return { archived: true, id: targetCardId };
  });
}

export async function listArchivedMaintenanceCardsNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(
    `SELECT card.*, order_record.order_code, client.name AS client_name,
        m.code AS machine_code, m.name_ar AS machine_name_ar, m.area AS machine_area
     FROM maintenance_cards card
     JOIN maintenance_orders order_record ON order_record.id = card.order_id
     JOIN clients client ON client.id = order_record.client_id
     JOIN machines m ON m.id = card.machine_id
     WHERE card.archived_at IS NOT NULL AND card.deleted_at IS NULL AND order_record.deleted_at IS NULL
     ORDER BY card.archived_at DESC, card.id DESC`,
  );
  return rows.map((c) => ({
    ...c,
    id: Number(c.id),
    order_id: Number(c.order_id),
    machine_id: Number(c.machine_id),
    archived_at: toIsoString(c.archived_at),
    created_at: toIsoString(c.created_at),
    updated_at: toIsoString(c.updated_at),
  }));
}

const PHOTO_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif']);

function safeStorageSegment(value, fallback = 'General') {
  const safe = String(value ?? '').normalize('NFKC').trim().replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/\.+$/g, '');
  return safe && safe !== '.' && safe !== '..' ? safe.slice(0, 120) : fallback;
}

export async function uploadMaintenancePhotoNeon(orderId, cardId, phase, file, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const targetCardId = positiveId(cardId, 'cardId');
  if (!['before', 'after'].includes(phase)) throw new HttpError(400, 'Photo phase must be before or after.');
  if (!file?.buffer?.length) throw new HttpError(400, 'A maintenance photo is required.');
  const ext = extname(file.originalname || '.jpg').toLowerCase();
  if (!PHOTO_EXTENSIONS.has(ext)) throw new HttpError(400, 'Unsupported maintenance photo extension.');

  const compressedBuffer = await sharp(file.buffer)
    .rotate()
    .resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();

  const meta = await executor.queryOne(
    `SELECT o.id AS order_id, o.order_code, m.code AS machine_code, m.area, m.area_name,
        c.id AS card_id, c.before_photos_json, c.after_photos_json
     FROM maintenance_cards c
     JOIN maintenance_orders o ON o.id = c.order_id
     JOIN machines m ON m.id = c.machine_id
     WHERE o.id = $1 AND c.id = $2 AND o.deleted_at IS NULL AND o.status != 'archived' AND c.deleted_at IS NULL`,
    [id, targetCardId],
  );
  if (!meta) throw new HttpError(404, 'Active inspection card was not found on this order.');

  const filename = `${randomUUID()}.jpg`;
  const relativePath = `Areas/${safeStorageSegment(meta.area_name || meta.area)}/${safeStorageSegment(meta.machine_code)}/${safeStorageSegment(meta.order_code)}/${phase}/${filename}`;
  if (isGDriveConfigured()) {
    await uploadToGDrive(relativePath, compressedBuffer, 'image/jpeg');
  }

  try {
    const photos = await withTransaction(executor, async (tx) => {
      const current = await tx.queryOne(
        'SELECT before_photos_json, after_photos_json FROM maintenance_cards WHERE id = $1 AND order_id = $2 AND deleted_at IS NULL',
        [targetCardId, id],
      );
      if (!current) throw new HttpError(404, 'Active inspection card was not found on this order.');
      const oldPaths = parseJsonArray(phase === 'before' ? current.before_photos_json : current.after_photos_json);
      if (oldPaths.length >= 30) throw new HttpError(400, 'Maximum manual photos per phase exceeded.');
      const nextPaths = [...oldPaths, relativePath];
      const column = phase === 'before' ? 'before_photos_json' : 'after_photos_json';
      await tx.execute(
        `UPDATE maintenance_cards SET ${column} = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND deleted_at IS NULL`,
        [JSON.stringify(nextPaths), targetCardId],
      );
      await recordAuditAsync({
        tx, actorId, action: 'photo_upload', entityType: 'maintenance_card', entityId: targetCardId,
        oldValues: { [phase]: oldPaths }, newValues: { [phase]: nextPaths },
      });
      return nextPaths;
    });
    return {
      phase,
      path: relativePath,
      photos,
      url: `/api/maintenance/orders/${id}/cards/${targetCardId}/photos/${phase}/${encodeURIComponent(filename)}`,
    };
  } catch (error) {
    if (isGDriveConfigured()) await deleteFromGDrive(relativePath).catch(() => {});
    throw error;
  }
}

export async function deleteCardPhotoNeon(orderId, cardId, phase, filename, actorId = null, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const targetCardId = positiveId(cardId, 'cardId');
  if (!['before', 'after'].includes(phase)) throw new HttpError(400, 'Photo phase must be before or after.');
  const safeName = decodeURIComponent(String(filename || '')).split('/').at(-1);

  const removedPath = await withTransaction(executor, async (tx) => {
    const card = await tx.queryOne(
      'SELECT before_photos_json, after_photos_json FROM maintenance_cards WHERE id = $1 AND order_id = $2 AND deleted_at IS NULL',
      [targetCardId, id],
    );
    if (!card) throw new HttpError(404, 'Maintenance card was not found.');
    const column = phase === 'before' ? 'before_photos_json' : 'after_photos_json';
    const currentPaths = parseJsonArray(card[column]);
    const target = currentPaths.find((p) => String(p).split('/').at(-1) === safeName);
    if (!target) throw new HttpError(404, 'Photo was not found on this card.');
    const nextPaths = currentPaths.filter((p) => p !== target);
    await tx.execute(`UPDATE maintenance_cards SET ${column} = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`, [JSON.stringify(nextPaths), targetCardId]);
    await recordAuditAsync({ tx, actorId, action: 'photo_delete', entityType: 'maintenance_card', entityId: targetCardId, oldValues: { [phase]: currentPaths }, newValues: { [phase]: nextPaths } });
    return target;
  });

  if (isGDriveConfigured()) await deleteFromGDrive(removedPath).catch(() => {});
  return { deleted: true, path: removedPath };
}

export async function getMaintenancePhotoNeon(orderId, cardId, phase, filename, { variant = 'original' } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(orderId, 'orderId');
  const targetCardId = positiveId(cardId, 'cardId');
  if (!['before', 'after'].includes(phase)) throw new HttpError(400, 'Photo phase must be before or after.');
  const safeName = decodeURIComponent(String(filename || '')).split('/').at(-1);

  const card = await executor.queryOne(
    'SELECT before_photos_json, after_photos_json FROM maintenance_cards WHERE id = $1 AND order_id = $2 AND deleted_at IS NULL',
    [targetCardId, id],
  );
  if (!card) throw new HttpError(404, 'Maintenance card was not found.');
  const list = parseJsonArray(phase === 'before' ? card.before_photos_json : card.after_photos_json);
  const storedPath = list.find((p) => String(p).split('/').at(-1) === safeName);
  if (!storedPath) throw new HttpError(404, 'Photo was not found.');
  if (!isGDriveConfigured()) throw new HttpError(404, 'Cloud storage is not configured for photo retrieval.');

  const rawBuffer = await downloadFromGDrive(storedPath);
  let outputBuffer = rawBuffer;
  let contentType = 'image/jpeg';
  if (variant === 'thumb') {
    outputBuffer = await sharp(rawBuffer).rotate().resize({ width: 200, height: 200, fit: 'cover' }).webp({ quality: 75 }).toBuffer();
    contentType = 'image/webp';
  } else if (variant === 'preview') {
    outputBuffer = await sharp(rawBuffer).rotate().resize({ width: 800, height: 800, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
    contentType = 'image/webp';
  } else if (variant === 'high') {
    outputBuffer = await sharp(rawBuffer).rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true }).webp({ quality: 85 }).toBuffer();
    contentType = 'image/webp';
  }
  const etag = `"${createHash('sha1').update(`${storedPath}:${variant}:${outputBuffer.length}`).digest('hex')}"`;
  return { buffer: outputBuffer, contentType, etag };
}
