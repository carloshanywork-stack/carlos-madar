import { createHash, randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';
import { pgExecutor, toIsoString, withTransaction } from '../../database/neon-executor.js';
import { ensureNeonSchema } from '../../database/neon-init.js';
import { recordAuditAsync } from '../audit.js';
import { HttpError, positiveId } from '../http.js';
import { compressFieldImage } from '../upload.js';
import { downloadFromGDrive, deleteFromGDrive, isGDriveConfigured, uploadToGDrive } from '../gdrive-storage.js';
import { normalizeRepBugReport, REP_BUG_REPORT_STATUSES, sanitizeRepSupportText } from './support.js';
import { normalizeAutomaticDiagnostic } from './automatic-diagnostics.js';

const categories = new Set(['bug', 'sync', 'location', 'camera', 'account', 'other']);
const severities = new Set(['low', 'normal', 'high', 'critical']);
const operations = new Set(['visit_sync', 'attendance_sync', 'machine_sync', 'tracking_sync', 'camera_capture',
  'photo_processing', 'photo_gallery', 'route_refresh', 'visit_submit', 'app_crash']);

const defaultStorage = {
  configured: isGDriveConfigured,
  upload: uploadToGDrive,
  download: downloadFromGDrive,
  delete: deleteFromGDrive,
};

function iso(value) { return toIsoString(value); }
function parseJson(value) { return value ? JSON.parse(value) : null; }

function diagnosticView(row) {
  const createdAt = iso(row.created_at);
  return { id: Number(row.id), representativeId: Number(row.rep_user_id), ...parseJson(row.payload_json),
    receivedAt: createdAt };
}

function diagnosticPath(row) {
  return `rep-support/diagnostics/${iso(row.created_at).slice(0, 10)}/report-${row.id}-${row.report_uuid}.json`;
}

function diagnosticBytes(row) {
  return Buffer.from(`${JSON.stringify(diagnosticView(row), null, 2)}\n`);
}

function attachmentPath(reportUuid) {
  return `rep-support/attachments/${reportUuid}-${randomUUID()}.jpg`;
}

async function loadReportView(reportId, executor, { representative = false } = {}) {
  const row = await executor.queryOne(`SELECT report_record.*, actor_user.full_name AS representative_name, actor_user.username
    FROM rep_bug_reports report_record JOIN users actor_user ON actor_user.id=report_record.rep_user_id
    WHERE report_record.id=$1`, [reportId]);
  if (!row) throw new HttpError(404, 'Bug report was not found.');
  const [attachments, events] = await Promise.all([
    executor.query(`SELECT id,original_name,content_type,byte_size,sha256,purged_at,created_at
      FROM rep_bug_report_attachments WHERE report_id=$1 ORDER BY id`, [reportId]),
    executor.query(`SELECT event_type,old_values_json,new_values_json,note,created_at
      FROM rep_bug_report_events WHERE report_id=$1 ORDER BY id DESC`, [reportId]),
  ]);
  const mappedEvents = events.map((event) => ({ eventType: event.event_type, note: event.note,
    createdAt: iso(event.created_at), oldValues: parseJson(event.old_values_json), newValues: parseJson(event.new_values_json) }));
  return {
    id: Number(row.id), reportUuid: row.report_uuid, representativeId: Number(row.rep_user_id),
    representativeName: row.representative_name ?? null, username: row.username ?? null,
    category: row.category, severity: row.severity, description: row.description,
    screenName: row.screen_name, appVersion: row.app_version, deviceModel: row.device_model,
    androidVersion: row.android_version, sanitizedLogs: row.sanitized_logs, status: row.status,
    githubStatus: row.github_status, githubIssueUrl: row.github_issue_url, githubLastError: row.github_last_error,
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
    attachments: attachments.map((item) => ({ id: Number(item.id), original_name: item.original_name,
      content_type: item.content_type, byte_size: Number(item.byte_size), sha256: item.sha256,
      purged_at: iso(item.purged_at), created_at: iso(item.created_at), byteSize: Number(item.byte_size),
      purged: Boolean(item.purged_at), downloadUrl: item.purged_at ? null : representative
        ? `/api/rep/support/reports/${row.id}/attachments/${item.id}`
        : `/api/system/rep-support/${row.id}/attachments/${item.id}` })),
    events: mappedEvents,
    diagnosis: mappedEvents.find((event) => event.eventType === 'ai_diagnosed'
      || event.newValues?.originalEventType === 'ai_diagnosed')?.newValues ?? null,
  };
}

export async function getRepBugReportNeon(reportId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  return loadReportView(positiveId(reportId, 'reportId'), executor);
}

export async function listRepBugReportsNeon({ status = 'all', limit = 100 } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (status !== 'all' && !REP_BUG_REPORT_STATUSES.has(status)) throw new HttpError(400, 'Invalid report status.');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, 'limit must be an integer from 1 to 200.');
  const rows = await executor.query(`SELECT id FROM rep_bug_reports ${status === 'all' ? '' : 'WHERE status=$1'}
    ORDER BY created_at DESC,id DESC LIMIT $${status === 'all' ? 1 : 2}`,
  status === 'all' ? [limit] : [status, limit]);
  return Promise.all(rows.map((row) => loadReportView(Number(row.id), executor)));
}

export async function listMyRepBugReportsNeon(repId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(repId, 'repId');
  const rows = await executor.query(`SELECT id FROM rep_bug_reports WHERE rep_user_id=$1
    ORDER BY created_at DESC,id DESC LIMIT 50`, [id]);
  return Promise.all(rows.map((row) => loadReportView(Number(row.id), executor, { representative: true })));
}

function reportDate(value, label) {
  if (value === undefined || value === '') return null;
  const parsed = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T12:00:00.000Z`) : null;
  if (!parsed || Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new HttpError(400, `${label} must be a valid calendar date formatted YYYY-MM-DD.`);
  }
  return value;
}

export async function exportRepBugReportsNeon({ status = 'all', category, severity, from, to } = {}, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (status !== 'all' && !REP_BUG_REPORT_STATUSES.has(status)) throw new HttpError(400, 'Invalid report status.');
  if (category !== undefined && category !== 'all' && !categories.has(category)) throw new HttpError(400, 'Invalid report category.');
  if (severity !== undefined && severity !== 'all' && !severities.has(severity)) throw new HttpError(400, 'Invalid report severity.');
  const fromDate = reportDate(from, 'from'); const toDate = reportDate(to, 'to');
  if (fromDate && toDate && fromDate > toDate) throw new HttpError(400, 'from must not be later than to.');
  const clauses = []; const params = [];
  const filter = (sql, value) => { if (value !== undefined && value !== 'all') { params.push(value); clauses.push(sql.replace('?', `$${params.length}`)); } };
  filter('report_record.status=?', status); filter('report_record.category=?', category); filter('report_record.severity=?', severity);
  if (fromDate) { params.push(`${fromDate}T00:00:00.000Z`); clauses.push(`report_record.created_at >= $${params.length}`); }
  if (toDate) { const end = new Date(`${toDate}T00:00:00.000Z`); end.setUTCDate(end.getUTCDate() + 1);
    params.push(end.toISOString()); clauses.push(`report_record.created_at < $${params.length}`); }
  const rows = await executor.query(`SELECT report_record.*, actor_user.full_name AS representative_name, actor_user.username
    FROM rep_bug_reports report_record JOIN users actor_user ON actor_user.id=report_record.rep_user_id
    ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''}
    ORDER BY report_record.created_at DESC,report_record.id DESC LIMIT 50000`, params);
  return rows.map((row) => ({ id: Number(row.id), reportUuid: row.report_uuid,
    representativeId: Number(row.rep_user_id), representativeName: row.representative_name, username: row.username,
    category: row.category, severity: row.severity, description: row.description, screenName: row.screen_name,
    appVersion: row.app_version, deviceModel: row.device_model, androidVersion: row.android_version,
    sanitizedLogs: row.sanitized_logs, status: row.status, githubStatus: row.github_status,
    githubIssueUrl: row.github_issue_url, githubLastError: row.github_last_error,
    createdAt: iso(row.created_at), updatedAt: iso(row.updated_at) }));
}

export async function createRepBugReportNeon(rep, input, attachment, executor = pgExecutor, storage = defaultStorage) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const report = normalizeRepBugReport(input);
  const existing = await executor.queryOne('SELECT id,rep_user_id FROM rep_bug_reports WHERE report_uuid=$1', [report.reportUuid]);
  if (existing) {
    if (Number(existing.rep_user_id) !== Number(rep.id)) throw new HttpError(409, 'This report UUID belongs to another account.');
    return { ...(await loadReportView(Number(existing.id), executor, { representative: true })), idempotent: true };
  }
  let storedPath = null;
  if (attachment) {
    if (!Buffer.isBuffer(attachment.buffer) || !attachment.buffer.length) throw new HttpError(400, 'Attachment is empty.');
    let compressed;
    try { compressed = await compressFieldImage(attachment.buffer, { width: 1600, height: 1600, quality: 78 }); }
    catch { throw new HttpError(400, 'Attachment must be a valid supported image.'); }
    if (!storage.configured()) throw new HttpError(503, 'Google Drive storage is not configured for support attachments.');
    storedPath = attachmentPath(report.reportUuid);
    await storage.upload(storedPath, compressed.buffer, 'image/jpeg');
    var attachmentInfo = { originalName: String(attachment.originalname || 'attachment.jpg').slice(0, 180),
      byteSize: compressed.buffer.length, sha256: createHash('sha256').update(compressed.buffer).digest('hex') };
  }
  let reportId;
  try {
    reportId = await withTransaction(executor, async (tx) => {
      const inserted = await tx.queryOne(`INSERT INTO rep_bug_reports
        (report_uuid,rep_user_id,category,severity,description,screen_name,app_version,device_model,android_version,sanitized_logs)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
      [report.reportUuid, rep.id, report.category, report.severity, report.description, report.screenName,
        report.appVersion, report.deviceModel, report.androidVersion, report.logs]);
      const id = Number(inserted.id);
      if (storedPath) await tx.execute(`INSERT INTO rep_bug_report_attachments
        (report_id,stored_path,original_name,content_type,byte_size,sha256) VALUES ($1,$2,$3,'image/jpeg',$4,$5)`,
      [id, storedPath, attachmentInfo.originalName, attachmentInfo.byteSize, attachmentInfo.sha256]);
      await tx.execute(`INSERT INTO rep_bug_report_events
        (report_id,actor_user_id,event_type,new_values_json) VALUES ($1,$2,'created',$3)`,
      [id, rep.id, JSON.stringify({ category: report.category, severity: report.severity, attachmentCount: storedPath ? 1 : 0 })]);
      await recordAuditAsync({ tx, actorId: rep.id, action: 'create', entityType: 'rep_bug_report', entityId: id,
        newValues: { report_uuid: report.reportUuid, category: report.category, severity: report.severity, attachment_count: storedPath ? 1 : 0 } });
      return id;
    });
  } catch (error) {
    if (storedPath) await storage.delete(storedPath).catch(() => {});
    if (error.code === '23505') throw new HttpError(409, 'This report UUID has already been submitted.');
    throw error;
  }
  await Promise.allSettled([
    diagnoseAndHealBugReportNeon(reportId, executor),
    ...(env.githubToken && env.githubRepository ? [createGitHubIssueForRepBugReportNeon(reportId, rep.id, executor)] : []),
  ]);
  return { ...(await loadReportView(reportId, executor, { representative: true })), idempotent: false };
}

export async function downloadRepBugAttachmentNeon(reportId, attachmentId, { repId = null } = {}, executor = pgExecutor, storage = defaultStorage) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(reportId, 'reportId'); const attachment = positiveId(attachmentId, 'attachmentId');
  const params = [attachment, id];
  const ownerSql = repId === null ? '' : (params.push(positiveId(repId, 'repId')), ' AND report_record.rep_user_id=$3');
  const row = await executor.queryOne(`SELECT attachment.stored_path,attachment.original_name,attachment.content_type,
      attachment.byte_size,attachment.sha256,attachment.purged_at
    FROM rep_bug_report_attachments attachment JOIN rep_bug_reports report_record ON report_record.id=attachment.report_id
    WHERE attachment.id=$1 AND attachment.report_id=$2${ownerSql}`, params);
  if (!row || row.purged_at) throw new HttpError(404, 'Attachment was not found.');
  const file = await storage.download(row.stored_path);
  if (createHash('sha256').update(file.buffer).digest('hex') !== row.sha256) throw new HttpError(503, 'Support attachment integrity check failed.');
  return { bytes: file.buffer, content_type: row.content_type, byte_size: Number(row.byte_size), original_name: row.original_name };
}

export async function purgeExpiredRepBugAttachmentsNeon({ now = new Date(), executor = pgExecutor, storage = defaultStorage } = {}) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (!(now instanceof Date) || Number.isNaN(now.valueOf())) throw new TypeError('A valid maintenance timestamp is required.');
  if (!storage.configured()) throw new HttpError(503, 'Google Drive storage is not configured for support attachments.');
  const cutoff = new Date(now.valueOf() - 180 * 24 * 60 * 60 * 1000);
  const rows = await executor.query(`SELECT id,report_id,stored_path FROM rep_bug_report_attachments
    WHERE purged_at IS NULL AND created_at < $1 ORDER BY id`, [cutoff]);
  let purged = 0;
  for (const row of rows) {
    await storage.delete(row.stored_path);
    await withTransaction(executor, async (tx) => {
      const current = await tx.queryOne('SELECT id FROM rep_bug_report_attachments WHERE id=$1 AND purged_at IS NULL FOR UPDATE', [row.id]);
      if (!current) return;
      await tx.execute('UPDATE rep_bug_report_attachments SET purged_at=CURRENT_TIMESTAMP WHERE id=$1', [row.id]);
      await tx.execute(`INSERT INTO rep_bug_report_events (report_id,event_type,new_values_json)
        VALUES ($1,'attachments_purged',$2)`, [row.report_id, JSON.stringify({ attachment_id: Number(row.id) })]);
      await recordAuditAsync({ tx, action: 'attachments_purged', entityType: 'rep_bug_report', entityId: row.report_id,
        newValues: { attachment_id: Number(row.id), purged_at: now.toISOString() } });
      purged += 1;
    });
  }
  return { purged };
}

export async function updateRepBugReportNeon(reportId, input, actorId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(reportId, 'reportId'); const actor = positiveId(actorId, 'actorId');
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((key) => !['status', 'note'].includes(key))) {
    throw new HttpError(400, 'Invalid report update.');
  }
  if (!REP_BUG_REPORT_STATUSES.has(input.status)) throw new HttpError(400, 'Invalid report status.');
  const note = sanitizeRepSupportText(input.note, 'note', 2000);
  await withTransaction(executor, async (tx) => {
    const current = await tx.queryOne('SELECT status FROM rep_bug_reports WHERE id=$1 FOR UPDATE', [id]);
    if (!current) throw new HttpError(404, 'Bug report was not found.');
    await tx.execute('UPDATE rep_bug_reports SET status=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2', [input.status, id]);
    await tx.execute(`INSERT INTO rep_bug_report_events
      (report_id,actor_user_id,event_type,old_values_json,new_values_json,note)
      VALUES ($1,$2,'status_changed',$3,$4,$5)`, [id, actor, JSON.stringify({ status: current.status }), JSON.stringify({ status: input.status }), note || null]);
    await recordAuditAsync({ tx, actorId: actor, action: 'status_changed', entityType: 'rep_bug_report', entityId: id,
      oldValues: { status: current.status }, newValues: { status: input.status } });
  });
  return getRepBugReportNeon(id, executor);
}

export async function createGitHubIssueForRepBugReportNeon(reportId, actorId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(reportId, 'reportId'); const actor = positiveId(actorId, 'actorId');
  const report = await executor.queryOne(`SELECT report_record.*,actor_user.full_name AS representative_name,actor_user.username
    FROM rep_bug_reports report_record JOIN users actor_user ON actor_user.id=report_record.rep_user_id
    WHERE report_record.id=$1`, [id]);
  if (!report) throw new HttpError(404, 'Bug report was not found.');
  if (report.github_status === 'created' && report.github_issue_url) return getRepBugReportNeon(id, executor);
  await withTransaction(executor, async (tx) => {
    await tx.execute(`UPDATE rep_bug_reports SET github_status='queued',github_last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=$1`, [id]);
    await tx.execute(`INSERT INTO rep_bug_report_events (report_id,actor_user_id,event_type,old_values_json,new_values_json)
      VALUES ($1,$2,'github_requested',$3,$4)`, [id, actor, JSON.stringify({ github_status: report.github_status }), JSON.stringify({ github_status: 'queued' })]);
    await recordAuditAsync({ tx, actorId: actor, action: 'github_issue_requested', entityType: 'rep_bug_report', entityId: id,
      oldValues: { github_status: report.github_status }, newValues: { github_status: 'queued' } });
  });
  let status = 'failed'; let issueUrl = null; let failure = 'GitHub issue integration is not configured on this server.';
  try {
    if (!env.githubToken || !env.githubRepository) throw new Error('GitHub issue integration is not configured on this server.');
    const title = `[Field report] ${report.category} · ${report.severity} · ${String(report.description).split('\n')[0].slice(0, 120)}`;
    const body = ['A representative submitted a sanitized field report. Do not treat client-provided environment information as verified.',
      '', `- Report ID: ${report.report_uuid}`, `- Category: ${report.category}`, `- Severity: ${report.severity}`,
      `- App version: ${report.app_version}`, `- Screen: ${report.screen_name}`,
      `- Device: ${report.device_model}; Android ${report.android_version}`, '', '## Description', report.description,
      report.sanitized_logs ? ['', '## Sanitized logs', '```text', report.sanitized_logs, '```'].join('\n') : '',
      '', 'Attachments remain in MADAR storage and are not sent to GitHub.'].filter(Boolean).join('\n');
    const response = await fetch(`https://api.github.com/repos/${env.githubRepository}/issues`, { method: 'POST',
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${env.githubToken}`,
        'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json', 'User-Agent': 'MADAR-V2-Field-Report' },
      body: JSON.stringify({ title, body, labels: ['field-report'] }), signal: AbortSignal.timeout(12000) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || typeof data.html_url !== 'string' || !/^https:\/\/github\.com\//.test(data.html_url)) {
      throw new Error(`GitHub API returned HTTP ${response.status}.`);
    }
    status = 'created'; issueUrl = data.html_url; failure = null;
  } catch (error) { failure = String(error?.message || 'GitHub issue creation failed.').slice(0, 500); }
  await withTransaction(executor, async (tx) => {
    if (status === 'created') {
      await tx.execute(`UPDATE rep_bug_reports SET github_status='created',github_issue_url=$1,github_last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE id=$2`, [issueUrl, id]);
      await tx.execute(`INSERT INTO rep_bug_report_events (report_id,actor_user_id,event_type,new_values_json)
        VALUES ($1,$2,'github_created',$3)`, [id, actor, JSON.stringify({ github_issue_url: issueUrl })]);
      await recordAuditAsync({ tx, actorId: actor, action: 'github_issue_created', entityType: 'rep_bug_report', entityId: id,
        newValues: { github_issue_url: issueUrl } });
    } else {
      await tx.execute(`UPDATE rep_bug_reports SET github_status='failed',github_last_error=$1,updated_at=CURRENT_TIMESTAMP WHERE id=$2`, [failure, id]);
      await tx.execute(`INSERT INTO rep_bug_report_events (report_id,actor_user_id,event_type,old_values_json,new_values_json,note)
        VALUES ($1,$2,'github_failed',$3,$4,$5)`, [id, actor, JSON.stringify({ github_status: 'queued' }), JSON.stringify({ github_status: 'failed' }), failure]);
      await recordAuditAsync({ tx, actorId: actor, action: 'github_issue_failed', entityType: 'rep_bug_report', entityId: id,
        newValues: { github_status: 'failed', error: failure } });
    }
  });
  return getRepBugReportNeon(id, executor);
}

export async function diagnoseAndHealBugReportNeon(reportId, executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const id = positiveId(reportId, 'reportId');
  const report = await executor.queryOne('SELECT * FROM rep_bug_reports WHERE id=$1', [id]);
  if (!report) return null;
  const logs = report.sanitized_logs || ''; const desc = report.description || ''; const category = report.category || '';
  const findings = []; let rootCause = 'unknown'; let selfHealed = false; let actionTaken = null;
  if (category === 'camera' || logs.includes('Camera') || logs.includes('ImageCaptureException') || logs.includes('takePicture') || desc.includes('كاميرا')) {
    rootCause = 'camera_capture_failure'; findings.push('تم رصد انقطاع في وظيفة التصوير أو واجهة الكاميرا (CameraX / Surface Timeout).');
    actionTaken = 'تم تسجيل خطأ الكاميرا وحفظ السجلات؛ التطبيق الميداني يقوم بإعادة تهيئة CameraProvider تلقائياً.';
  }
  if (logs.includes('no_duty_session') || logs.includes('ATTENDANCE_REVIEW_REQUIRED') || desc.includes('حضور') || desc.includes('GPS')) {
    rootCause = 'duty_session_desync'; findings.push('تم رصد انقطاع أو عدم تطابق في جلسة الوردية (Duty Session Desynchronization).');
    const employee = await executor.queryOne('SELECT id FROM employees WHERE user_id=$1', [report.rep_user_id]);
    if (employee) {
      const today = new Date().toISOString().slice(0, 10);
      const [attendance, session] = await Promise.all([
        executor.queryOne('SELECT clock_in_time,clock_out_time FROM employee_daily_attendance WHERE employee_id=$1 AND work_date=$2', [employee.id, today]),
        executor.queryOne('SELECT id FROM rep_duty_sessions WHERE rep_user_id=$1 AND ended_at IS NULL', [report.rep_user_id]),
      ]);
      if (attendance?.clock_in_time && !attendance.clock_out_time && !session) {
        await executor.execute('INSERT INTO rep_duty_sessions (rep_user_id,started_at) VALUES ($1,$2)', [report.rep_user_id, attendance.clock_in_time]);
        selfHealed = true; actionTaken = 'تم الإصلاح التلقائي: تم فتح جلسة الوردية ومزامنتها مع سجل الحضور القائم لليوم.';
      }
    }
  }
  if (logs.includes('SecurityException') || logs.includes('permission') || desc.includes('صلاحية') || desc.includes('إذن')) {
    rootCause = 'permission_denied'; findings.push('نقص في أذونات التشغيل (صلاحية الموقع الدقيق أو الكاميرا لم تُمنح للتطبيق).');
  }
  if (logs.includes('SocketTimeoutException') || logs.includes('ETIMEDOUT') || logs.includes('timeout') || desc.includes('شبكة')) {
    rootCause = 'network_timeout'; findings.push('مهلة الاتصال بالخادم انتهت بسبب انقطاع أو ضعف التغطية في موقع المندوب.');
  }
  const diagnosis = { reportId: Number(id), reportUuid: report.report_uuid, rootCause, findings, selfHealed, actionTaken, diagnosedAt: new Date().toISOString() };
  await withTransaction(executor, async (tx) => {
    await tx.execute(`INSERT INTO rep_bug_report_events (report_id,event_type,new_values_json,note)
      VALUES ($1,'ai_diagnosed',$2,$3)`, [id, JSON.stringify(diagnosis), actionTaken || 'تم تحليل البلاغ آلياً.']);
    if (selfHealed) {
      await tx.execute("UPDATE rep_bug_reports SET status='resolved',updated_at=CURRENT_TIMESTAMP WHERE id=$1", [id]);
      await tx.execute(`INSERT INTO rep_bug_report_events (report_id,event_type,old_values_json,new_values_json,note)
        VALUES ($1,'self_healed',$2,$3,$4)`, [id, JSON.stringify({ status: report.status }), JSON.stringify({ status: 'resolved' }), actionTaken]);
    }
  });
  return diagnosis;
}

export async function recordAutomaticDiagnosticNeon(rep, input, executor = pgExecutor, storage = defaultStorage) {
  if (executor === pgExecutor) await ensureNeonSchema();
  if (rep?.role !== 'rep') throw new HttpError(403, 'Field representative access is required.');
  const payload = normalizeAutomaticDiagnostic(input); const payloadJson = JSON.stringify(payload);
  let row; let idempotent = false;
  await withTransaction(executor, async (tx) => {
    row = await tx.queryOne('SELECT * FROM rep_automatic_diagnostics WHERE report_uuid=$1 FOR UPDATE', [payload.reportUuid]);
    if (row) {
      if (Number(row.rep_user_id) !== Number(rep.id) || row.payload_json !== payloadJson) throw new HttpError(409, 'This diagnostic UUID is already in use.');
      idempotent = true;
    } else {
      row = await tx.queryOne(`INSERT INTO rep_automatic_diagnostics (report_uuid,rep_user_id,payload_json)
        VALUES ($1,$2,$3) RETURNING *`, [payload.reportUuid, rep.id, payloadJson]);
    }
  });
  if (!storage.configured()) throw new HttpError(503, 'Diagnostic storage is temporarily unavailable.');
  const path = diagnosticPath(row); const bytes = diagnosticBytes(row);
  try {
    await storage.upload(path, bytes, 'application/json');
  } catch { throw new HttpError(503, 'Diagnostic storage is temporarily unavailable.'); }
  await executor.execute('UPDATE rep_automatic_diagnostics SET archived_at=COALESCE(archived_at,CURRENT_TIMESTAMP) WHERE id=$1', [row.id]);
  return { id: Number(row.id), reportUuid: row.report_uuid, status: 'received', idempotent };
}

export async function listAutomaticDiagnosticsNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const rows = await executor.query('SELECT * FROM rep_automatic_diagnostics WHERE archived_at IS NOT NULL ORDER BY id DESC LIMIT 100');
  return rows.map(diagnosticView);
}

export async function downloadAutomaticDiagnosticNeon(idValue, executor = pgExecutor, storage = defaultStorage) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const row = await executor.queryOne('SELECT * FROM rep_automatic_diagnostics WHERE id=$1 AND archived_at IS NOT NULL', [positiveId(idValue, 'reportId')]);
  if (!row) throw new HttpError(404, 'Diagnostic report was not found.');
  if (!storage.configured()) throw new HttpError(503, 'Diagnostic storage is temporarily unavailable.');
  const expected = diagnosticBytes(row); const downloaded = await storage.download(diagnosticPath(row));
  if (!downloaded.buffer.equals(expected)) throw new HttpError(503, 'Diagnostic archive does not match its recorded contents.');
  return { bytes: downloaded.buffer, filename: `madar-diagnostic-${row.id}.json` };
}

export async function listRepSupportDevicesNeon(executor = pgExecutor) {
  if (executor === pgExecutor) await ensureNeonSchema();
  const [release, rows] = await Promise.all([
    executor.queryOne(`SELECT version_code,version_name FROM apk_releases WHERE status='available'
      AND artifact_path='madar-rep-release.apk' ORDER BY version_code DESC LIMIT 1`),
    executor.query(`SELECT d.id,d.installation_id AS "installationId",d.rep_user_id AS "repUserId",
      actor_user.full_name AS "representativeName",actor_user.username AS "representativeUsername",
      d.app_version_name AS "appVersionName",d.app_version_code AS "appVersionCode",
      d.device_manufacturer AS "deviceManufacturer",d.device_model AS "deviceModel",d.os_version AS "osVersion",
      d.api_level AS "apiLevel",d.location_provider AS "locationProvider",d.has_fine_permission AS "hasFinePermission",
      d.has_coarse_permission AS "hasCoarsePermission",d.is_gps_enabled AS "isGpsEnabled",
      d.is_network_enabled AS "isNetworkEnabled",d.clock_offset_ms AS "clockOffsetMs",
      d.clock_mismatch_detected AS "clockMismatchDetected",d.last_location_error AS "lastLocationError",
      d.last_seen_at AS "lastSeenAt",d.created_at AS "createdAt"
      FROM rep_device_installations d JOIN users actor_user ON actor_user.id=d.rep_user_id ORDER BY d.last_seen_at DESC`),
  ]);
  const latestVersionCode = Number(release?.version_code ?? 0); const latestByRep = new Map();
  for (const row of rows) if (!latestByRep.has(Number(row.repUserId))) latestByRep.set(Number(row.repUserId), row.installationId);
  const devices = rows.map((row) => ({ ...row, id: Number(row.id), repUserId: Number(row.repUserId),
    appVersionCode: Number(row.appVersionCode), apiLevel: Number(row.apiLevel), clockOffsetMs: Number(row.clockOffsetMs),
    hasFinePermission: Boolean(row.hasFinePermission), hasCoarsePermission: Boolean(row.hasCoarsePermission),
    isGpsEnabled: Boolean(row.isGpsEnabled), isNetworkEnabled: Boolean(row.isNetworkEnabled),
    clockMismatchDetected: Boolean(row.clockMismatchDetected), isLatestForRep: latestByRep.get(Number(row.repUserId)) === row.installationId,
    isOutdatedBuild: Number(row.appVersionCode) < latestVersionCode, isMissingPermission: !Boolean(row.hasFinePermission),
    lastSeenAt: iso(row.lastSeenAt), createdAt: iso(row.createdAt) }));
  return { devices, latestRelease: release ? { version_code: Number(release.version_code), version_name: release.version_name } : null };
}
