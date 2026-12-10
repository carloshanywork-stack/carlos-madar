import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { HttpError } from '../http.js';

export async function getRepFaultReasonsNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(
    `SELECT id, name, category, action_meaning
     FROM maintenance_reasons
     WHERE active = 1
     ORDER BY lower(name), id`,
  );
  return rows.map((r) => ({ ...r, id: Number(r.id) }));
}

export async function getRepTodayRouteNeon(user, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const userId = Number(user.id);
  const orders = await executor.query(
    `SELECT DISTINCT o.id, o.order_code, o.client_id, c.name AS client_name, o.status, o.area, o.notes
     FROM maintenance_orders o
     JOIN clients c ON c.id = o.client_id
     JOIN maintenance_order_reps mor ON mor.order_id = o.id
     WHERE mor.user_id = $1 AND o.deleted_at IS NULL AND o.status IN ('in_progress', 'review')
     ORDER BY o.id DESC`,
    [userId],
  );
  if (!orders.length) return { rep: { id: userId, username: user.username, fullName: user.full_name }, regions: [], orders: [], cards: [] };

  const orderIds = orders.map((o) => Number(o.id));
  const cards = await executor.query(
    `SELECT card.id, card.order_id, card.machine_id, card.status, card.notes,
       card.before_photos_json, card.after_photos_json, card.reason_ids_json,
       m.code AS machine_code, m.name_ar AS machine_name_ar, m.name_en AS machine_name_en,
       m.area AS machine_area, m.latitude, m.longitude, m.geofence_radius_meters, m.is_location_locked
     FROM maintenance_cards card
     JOIN machines m ON m.id = card.machine_id
     WHERE card.order_id = ANY($1::bigint[]) AND card.deleted_at IS NULL AND card.status <> 'excluded'
     ORDER BY card.order_id DESC, card.id`,
    [orderIds],
  );

  const mappedCards = cards.map((c) => ({
    ...c,
    id: Number(c.id),
    cardId: Number(c.id),
    order_id: Number(c.order_id),
    machine_id: Number(c.machine_id),
    machineId: Number(c.machine_id),
    machineCode: c.machine_code,
    latitude: c.latitude === null ? null : Number(c.latitude),
    longitude: c.longitude === null ? null : Number(c.longitude),
    geofence_radius_meters: Number(c.geofence_radius_meters ?? 50),
    is_location_locked: Number(c.is_location_locked ?? 0),
    isLocationLocked: Number(c.is_location_locked ?? 0) === 1,
  }));

  const regionsMap = new Map();
  for (const order of orders) {
    const orderId = Number(order.id);
    const regionMachines = mappedCards.filter((c) => c.order_id === orderId);
    regionsMap.set(orderId, {
      orderId,
      orderCode: order.order_code,
      clientId: Number(order.client_id),
      clientName: order.client_name,
      area: order.area,
      status: order.status,
      machines: regionMachines,
    });
  }

  return {
    rep: { id: userId, username: user.username, fullName: user.full_name },
    regions: Array.from(regionsMap.values()),
    orders: orders.map((o) => ({ ...o, id: Number(o.id), client_id: Number(o.client_id) })),
    cards: mappedCards,
  };
}

export async function syncRepTrackingNeon(user, input = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const userId = Number(user.id);
  const body = input ?? {};
  const lat = Number(body.latitude);
  const lng = Number(body.longitude);
  const accuracy = Number.isFinite(Number(body.accuracy)) ? Number(body.accuracy) : 0;
  const capturedAt = typeof body.capturedAt === 'string' && Number.isFinite(Date.parse(body.capturedAt))
    ? body.capturedAt
    : new Date().toISOString();

  await withTransaction(executor, async (tx) => {
    if (body.onDuty === false) {
      await tx.execute(
        'UPDATE rep_duty_sessions SET ended_at = NOW(), updated_at = NOW() WHERE rep_user_id = $1 AND ended_at IS NULL',
        [userId],
      );
      await tx.execute('UPDATE users SET is_online = 0 WHERE id = $1', [userId]);
      return;
    }

    if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
      const lastLocation = JSON.stringify({ latitude: lat, longitude: lng, accuracy, updatedAt: capturedAt });
      await tx.execute(
        'UPDATE users SET is_online = 1, last_location_json = $1 WHERE id = $2',
        [lastLocation, userId],
      );
      await tx.execute(
        `INSERT INTO rep_location_points (rep_user_id, latitude, longitude, accuracy, captured_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (rep_user_id, captured_at) DO NOTHING`,
        [userId, lat, lng, Math.min(Math.max(accuracy, 0), 100000), capturedAt],
      );
      const workDate = capturedAt.slice(0, 10);
      await tx.execute(
        `INSERT INTO rep_location_breadcrumbs (user_id, work_date, latitude, longitude, accuracy, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (user_id, recorded_at) DO NOTHING`,
        [userId, workDate, lat, lng, Math.min(Math.max(accuracy, 0), 100000), capturedAt],
      );
    }
  });

  return { success: true, ok: true, serverTime: new Date().toISOString() };
}

export async function recordRepDeviceHeartbeatNeon(user, body = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const userId = Number(user.id);
  const battery = Number.isFinite(Number(body.batteryLevel)) ? Number(body.batteryLevel) : null;
  await executor.execute(
    `INSERT INTO rep_device_heartbeats (rep_user_id, battery_level, network_type, app_version, payload_json, recorded_at)
     VALUES ($1, $2, $3, $4, $5, NOW())`,
    [
      userId,
      battery,
      typeof body.networkType === 'string' ? body.networkType.slice(0, 64) : null,
      typeof body.appVersion === 'string' ? body.appVersion.slice(0, 64) : null,
      JSON.stringify(body ?? {}),
    ],
  ).catch(() => {});
  return { success: true, ok: true, serverTime: new Date().toISOString() };
}
