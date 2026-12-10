import { pgExecutor } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { approvedVisitsDayRange } from './service.js';

const DEFAULT_TIME_ZONE = 'Africa/Cairo';

function reportTimeZone(value) {
  if (typeof value === 'string' && value.trim()) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date());
      return value;
    } catch { /* Match the SQLite service fallback. */ }
  }
  return DEFAULT_TIME_ZONE;
}

export async function getApprovedVisitsReportDataNeon(day, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const setting = await executor.queryOne("SELECT value FROM settings WHERE key='timezone'");
  const range = approvedVisitsDayRange(day, reportTimeZone(setting?.value));
  const [visits, reasons] = await Promise.all([
    executor.query(`SELECT visit.id,visit.machine_code,machine.name_ar AS machine_name,visit.region_name,
        visit.order_code,actor_user.full_name AS rep_name,visit.captured_at,visit.before_captured_at,
        visit.after_captured_at,visit.reason_ids_json,visit.notes
      FROM rep_visits visit
      JOIN rep_visit_reviews review ON review.visit_id=visit.id
      JOIN users actor_user ON actor_user.id=visit.rep_user_id
      LEFT JOIN machines machine ON machine.id=visit.machine_id
      WHERE review.status='approved' AND visit.created_at >= $1::timestamptz AND visit.created_at < $2::timestamptz
      ORDER BY visit.created_at,visit.id`, [range.start, range.end]),
    executor.query('SELECT id,name FROM maintenance_reasons WHERE active=1'),
  ]);
  const visitIds = visits.map((visit) => Number(visit.id));
  const visitLines = visitIds.length ? await executor.query(`SELECT line.visit_id,line.reason_label_snapshot,
      line.quantity,line.unit_snapshot
    FROM rep_visit_lines line
    JOIN maintenance_reasons reason ON reason.id=line.reason_id AND reason.active=1
    WHERE line.visit_id=ANY($1::bigint[])`, [visitIds]) : [];
  return { range, visits: visits.map((visit) => ({ ...visit, id: Number(visit.id) })), reasons, visitLines };
}
