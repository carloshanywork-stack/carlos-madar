import { deviceHeartbeatResult, latestHeartbeatReleaseSql, normalizeDeviceHeartbeat, writeHeartbeatSql } from './device-heartbeat.js';
import { createHash } from 'node:crypto';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, allowOnlyKeys, requireObject, requireText } from '../http.js';
import { calculateDistanceMeters, getLocalDateParts, normalizeTrackPoint } from './service.js';
import { trackingPayloadHash } from './tracking-ledger.js';

export async function getRepFaultReasonsNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query(
    `SELECT id, name, category, action_meaning AS "actionMeaning", is_countable AS countable, unit
     FROM maintenance_reasons
     WHERE active = 1
     ORDER BY lower(name), id`,
  );
  return { success: true, reasons: rows.map((row) => ({ ...row, id: Number(row.id), countable: Number(row.countable) })) };
}

export { getRepTodayRouteNeon } from './neon-route.js';

export async function syncRepTrackingNeon(user, input = {}, executor = pgExecutor, { transitionDuty = true, restoreAttendanceDuty = false } = {}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (user?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const userId = Number(user.id), body = requireObject(input);
  allowOnlyKeys(body, ['onDuty', 'location', 'trail', 'is_mock', 'mock_flag']);
  if ((transitionDuty && typeof body.onDuty !== 'boolean')
      || (body.onDuty !== undefined && typeof body.onDuty !== 'boolean')) throw new HttpError(400, 'onDuty must be a boolean.');
  for (const flag of ['is_mock', 'mock_flag']) if (body[flag] !== undefined && typeof body[flag] !== 'boolean') {
    throw new HttpError(400, `${flag} must be a boolean.`);
  }
  const rawPoints = [body.location, ...(Array.isArray(body.trail) ? body.trail : [])];
  if (body.is_mock === true || body.mock_flag === true || rawPoints.some((point) => point &&
      (point.mocked === true || point.is_mock === true || point.mock_flag === true))) {
    await recordAuditAsync({ tx: executor, actorId: userId, action: 'mock_location_attempt', entityType: 'rep_tracking_security', entityId: userId,
      newValues: { is_mock: 1, mock_flag: 1, action: 'tracking', detected_at: new Date().toISOString() } });
    throw new HttpError(400, 'Mock GPS locations cannot be synchronized. The attempt was recorded for review.');
  }
  const location = body.location == null ? null : normalizeTrackPoint(body.location);
  if (body.trail !== undefined && (!Array.isArray(body.trail) || body.trail.length > 500)) {
    throw new HttpError(400, 'trail must contain no more than 500 GPS points.');
  }
  const trail = (body.trail ?? []).map((point, index) => {
    try { return { point: normalizeTrackPoint(point, `trail[${index}]`), index }; }
    catch (error) {
      const clientPointId = point && typeof point === 'object' && typeof point.clientPointId === 'string'
        && /^[A-Za-z0-9][A-Za-z0-9:._-]{0,119}$/.test(point.clientPointId) ? point.clientPointId : null;
      return { error, index, clientPointId };
    }
  });
  const now = new Date().toISOString();
  return withTransaction(executor, async (tx) => {
    await tx.queryOne('SELECT id FROM users WHERE id=$1 AND role=\'rep\' AND active=1 AND deleted_at IS NULL FOR UPDATE', [userId]);
    let session = await tx.queryOne(`SELECT id,started_at FROM rep_duty_sessions
      WHERE rep_user_id=$1 AND ended_at IS NULL ORDER BY started_at DESC,id DESC LIMIT 1 FOR UPDATE`, [userId]);
    if (restoreAttendanceDuty && !session) {
      const attendance = await tx.queryOne(`SELECT attendance.clock_in_time FROM employee_daily_attendance attendance
        JOIN employees employee ON employee.id=attendance.employee_id
        WHERE employee.user_id=$1 AND attendance.clock_in_time IS NOT NULL AND attendance.clock_out_time IS NULL
        ORDER BY attendance.clock_in_time DESC,attendance.id DESC LIMIT 1`, [userId]);
      const started = Date.parse(attendance?.clock_in_time);
      const fresh = [location, ...trail.filter((e) => !e.error).map((e) => e.point)].find((point) => {
        if (!point) return false;
        const captured = Date.parse(point.updatedAt), nowMs = Date.parse(now);
        return captured >= started && captured <= nowMs + 5 * 60_000 && captured >= nowMs - 10 * 60_000;
      });
      if (fresh) {
        const exists = fresh.clientPointId ? await tx.queryOne('SELECT 1 FROM rep_gps_receipts WHERE user_id=$1 AND client_point_id=$2', [userId, fresh.clientPointId]) : null;
        if (!exists) {
          const inserted = await tx.queryOne(`INSERT INTO rep_duty_sessions(rep_user_id,started_at,start_location_json)
            VALUES($1,$2,$3) RETURNING id,started_at`, [userId, attendance.clock_in_time, JSON.stringify(fresh)]);
          session = inserted;
          await recordAuditAsync({ tx, actorId: userId, action: 'start_duty', entityType: 'rep_duty_session', entityId: Number(session.id),
            newValues: { started_at: attendance.clock_in_time, auto_healed: true, from_gps: true } });
        }
      }
    }
    if (transitionDuty && body.onDuty && !session) {
      const startedAt = location?.updatedAt ?? now;
      session = await tx.queryOne(`INSERT INTO rep_duty_sessions(rep_user_id,started_at,start_location_json)
        VALUES($1,$2,$3) RETURNING id,started_at`, [userId, startedAt, location ? JSON.stringify(location) : null]);
      await recordAuditAsync({ tx, actorId: userId, action: 'start_duty', entityType: 'rep_duty_session', entityId: Number(session.id),
        newValues: { started_at: startedAt, location } });
    }
    let pointSessionId = session?.id ?? null;
    if (transitionDuty && !body.onDuty && session) {
      await tx.execute(`UPDATE rep_duty_sessions SET ended_at=$1,end_location_json=$2,updated_at=CURRENT_TIMESTAMP
        WHERE id=$3 AND ended_at IS NULL`, [now, location ? JSON.stringify(location) : null, session.id]);
      pointSessionId = session.id;
      await recordAuditAsync({ tx, actorId: userId, action: 'stop_duty', entityType: 'rep_duty_session', entityId: Number(session.id),
        oldValues: { started_at: toIsoString(session.started_at) }, newValues: { ended_at: now, location } });
      session = null;
    }
    const settings = await tx.queryOne("SELECT value FROM settings WHERE key='timezone'");
    let timezone = settings?.value || 'Africa/Cairo';
    try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(new Date()); }
    catch { timezone = 'Africa/Cairo'; }
    const businessDate = (timestamp) => {
      const parts = getLocalDateParts(new Date(timestamp), timezone);
      return `${parts.year}-${String(parts.month).padStart(2,'0')}-${String(parts.day).padStart(2,'0')}`;
    };
    let acceptedPoints=0, duplicatePoints=0, rejectedPoints=0;
    const points=[]; const changedDates=new Set();
    const record = (clientPointId,status,reason,index=null) => {
      points.push({ clientPointId: clientPointId ?? null,status,...(index===null?{}:{index}),...(reason?{reason}:{}) });
      if(status==='accepted') acceptedPoints++; else if(status==='duplicate') duplicatePoints++; else rejectedPoints++;
    };
    const sessionForPoint = async (point) => {
      const sessions=await tx.query(`SELECT id,started_at,ended_at FROM rep_duty_sessions WHERE rep_user_id=$1
        AND started_at <= $2::timestamptz + INTERVAL '10 minutes'
        AND (ended_at IS NULL OR ended_at + INTERVAL '5 minutes' >= $2::timestamptz)
        ORDER BY started_at DESC,id DESC`, [userId,point.updatedAt]);
      return sessions.find((s)=>s.ended_at===null)?.id ?? sessions[0]?.id ?? null;
    };
    const storePoint = async (point,clientPointId,index=null) => {
      const hash=trackingPayloadHash(point);
      if(clientPointId) {
        const receipt=await tx.queryOne('SELECT payload_sha256 FROM rep_gps_receipts WHERE user_id=$1 AND client_point_id=$2',[userId,clientPointId]);
        if(receipt) { record(clientPointId,receipt.payload_sha256===hash?'duplicate':'rejected',receipt.payload_sha256===hash?null:'identity_conflict',index); return; }
      }
      const age=Date.now()-Date.parse(point.updatedAt);
      if(age>90*24*60*60*1000) {record(clientPointId,'rejected','older_than_retention',index);return;}
      if(age< -5*60*1000) {record(clientPointId,'rejected','future_timestamp',index);return;}
      const originalSessionId=await sessionForPoint(point);
      if(originalSessionId===null) {record(clientPointId,'rejected','no_duty_session',index);return;}
      const workDate=businessDate(point.updatedAt);
      const canonical=await tx.execute(`INSERT INTO rep_gps_points(user_id,duty_session_id,work_date,latitude,longitude,accuracy,speed,recorded_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,[userId,originalSessionId,workDate,point.latitude,point.longitude,point.accuracy,point.speed,point.updatedAt]);
      const stored=await tx.queryOne(`SELECT id FROM rep_gps_points WHERE user_id=$1 AND recorded_at=$2 AND latitude=$3 AND longitude=$4 AND accuracy=$5 AND speed=$6`,
        [userId,point.updatedAt,point.latitude,point.longitude,point.accuracy,point.speed]);
      if(clientPointId&&stored) await tx.execute(`INSERT INTO rep_gps_receipts(user_id,client_point_id,payload_sha256,point_id)
        VALUES($1,$2,$3,$4) ON CONFLICT(user_id,client_point_id) DO NOTHING`,[userId,clientPointId,hash,stored.id]);
      if(Number(canonical.rowCount)>0) {
        changedDates.add(workDate);
        await tx.execute(`INSERT INTO rep_location_points(rep_user_id,duty_session_id,latitude,longitude,accuracy,captured_at)
          VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(rep_user_id,captured_at) DO NOTHING`,
        [userId,originalSessionId,point.latitude,point.longitude,point.accuracy,point.updatedAt]);
        await tx.execute(`INSERT INTO rep_location_breadcrumbs(user_id,duty_session_id,work_date,latitude,longitude,accuracy,speed,recorded_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(user_id,recorded_at) DO NOTHING`,
        [userId,originalSessionId,workDate,point.latitude,point.longitude,point.accuracy,point.speed,point.updatedAt]);
        record(clientPointId,'accepted',null,index);
      } else record(clientPointId,'duplicate',null,index);
    };
    for(const entry of trail) { if(entry.error) record(entry.clientPointId,'rejected','invalid_point',entry.index); else await storePoint(entry.point,entry.point.clientPointId,entry.index); }
    let locationResult=null;
    if(location) { const start=points.length; await storePoint(location,location.clientPointId??'location'); locationResult=points[start]; }
    const latest=location??trail.filter((e)=>!e.error).map((e)=>e.point).sort((a,b)=>Date.parse(b.updatedAt)-Date.parse(a.updatedAt))[0]??null;
    if(latest) await tx.execute(`UPDATE users SET is_online=1,last_location_json=CASE WHEN last_location_json IS NULL
      OR (last_location_json::jsonb ->> 'updatedAt')::timestamptz <= $1::timestamptz THEN $2 ELSE last_location_json END
      WHERE id=$3 AND role='rep' AND active=1 AND deleted_at IS NULL`,[latest.updatedAt,JSON.stringify(latest),userId]);
    else if(transitionDuty&&!body.onDuty) await tx.execute("UPDATE users SET is_online=0 WHERE id=$1 AND role='rep'",[userId]);
    for(const workDate of changedDates) await refreshRepStopsNeon(tx,userId,workDate);
    return { onDuty:Boolean(session),acceptedPoints,duplicatePoints,rejectedPoints,points,locationResult,sessionId:session?Number(session.id):null };
  });
}

export async function syncRepLocationPingNeon(user,input,executor=pgExecutor) {
  const body=requireObject(input);
  allowOnlyKeys(body,['onDuty','location','trail','is_mock','mock_flag']);
  return syncRepTrackingNeon(user,{...body,onDuty:body.onDuty??false},executor,{transitionDuty:false,restoreAttendanceDuty:true});
}

async function refreshRepStopsNeon(tx,userId,workDate) {
  const rows=await tx.query(`SELECT id,latitude,longitude,accuracy,recorded_at FROM rep_location_breadcrumbs
    WHERE user_id=$1 AND work_date=$2 ORDER BY recorded_at,id`,[userId,workDate]);
  await tx.execute(`UPDATE rep_location_breadcrumbs SET is_stop=0,stop_duration_minutes=0,stop_arrived_at=NULL,stop_departed_at=NULL
    WHERE user_id=$1 AND work_date=$2`,[userId,workDate]);
  const segments=[]; let segment=[];
  const finish=()=>{if(segment.length<2)return;const first=segment[0],last=segment.at(-1);
    const minutes=Math.floor((Date.parse(last.recorded_at)-Date.parse(first.recorded_at))/60000);
    if(minutes>=5)segments.push({ids:segment.map(p=>p.id),first,last,minutes});};
  for(const point of rows){const anchor=segment[0],previous=segment.at(-1);
    const gap=previous?Date.parse(point.recorded_at)-Date.parse(previous.recorded_at):0;
    const distance=anchor?calculateDistanceMeters(Number(anchor.latitude),Number(anchor.longitude),Number(point.latitude),Number(point.longitude)):0;
    const margin=Math.max(Number(anchor?.accuracy??0),Number(point.accuracy??0));
    if(segment.length&&(gap>10*60*1000||Math.max(0,distance-margin)>50)){finish();segment=[];}segment.push(point);}
  finish();
  for(const stop of segments) for(const id of stop.ids) await tx.execute(`UPDATE rep_location_breadcrumbs SET is_stop=1,
    stop_duration_minutes=$1,stop_arrived_at=$2,stop_departed_at=$3 WHERE id=$4`,[stop.minutes,stop.first.recorded_at,stop.last.recorded_at,id]);
  return segments.length;
}

export async function recordRepDeviceHeartbeatNeon(rep, body, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const { parameters, clockOffsetMs } = normalizeDeviceHeartbeat(rep, body);
  let index = 0;
  await executor.execute(writeHeartbeatSql.replace(/\?/g, () => "$" + (++index)), parameters);
  const latestRelease = await executor.queryOne(latestHeartbeatReleaseSql);
  return deviceHeartbeatResult(clockOffsetMs, latestRelease ? Number(latestRelease.version_code) : null);
}
