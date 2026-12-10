import { Router } from 'express';
import { ZipArchive } from 'archiver';
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import rateLimit from 'express-rate-limit';
import XLSX from 'xlsx';
import { db } from '../../database/connection.js';
import { isNeonEnabled } from '../../database/neon-init.js';
import { requireAdmin, requireSupervisorOrAdmin } from '../auth/authorization.js';
import { asyncHandler, HttpError } from '../http.js';
import {
  createGitHubIssueForRepBugReport,
  diagnoseAndHealBugReport,
  downloadRepBugAttachment,
  exportRepBugReports,
  getRepBugReport,
  listRepBugReports,
  updateRepBugReport,
} from '../rep/support.js';
import { downloadAutomaticDiagnostic, listAutomaticDiagnostics } from '../rep/automatic-diagnostics.js';
import { getRepMachineLocationChangeEvidenceNeon, listRepMachineLocationChangeRequestsNeon,
  reviewRepMachineLocationChangeNeon } from '../rep/neon-location.js';
import { createGitHubIssueForRepBugReportNeon, diagnoseAndHealBugReportNeon, downloadAutomaticDiagnosticNeon,
  downloadRepBugAttachmentNeon, exportRepBugReportsNeon, getRepBugReportNeon, listAutomaticDiagnosticsNeon,
  listRepBugReportsNeon, listRepSupportDevicesNeon, updateRepBugReportNeon } from '../rep/neon-support.js';
import {
  getRepMachineLocationChangeEvidence,
  listRepMachineLocationChangeRequests,
  reviewRepMachineLocationChange,
} from '../rep/service.js';

const router = Router();
router.use(requireSupervisorOrAdmin);

const reportExportLimiter = rateLimit({
  windowMs: 60_000,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'تم تجاوز الحد المسموح لتصدير البلاغات. حاول مرة أخرى بعد دقيقة.' },
});
const githubIssueLimiter = rateLimit({
  windowMs: 10 * 60_000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'تم تجاوز الحد المسموح لإنشاء بلاغات GitHub. حاول مرة أخرى لاحقاً.' },
});
const locationDecisionLimiter = rateLimit({
  windowMs: 60_000,
  limit: 60,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'تم تجاوز الحد المسموح لقرارات الموقع. حاول مرة أخرى بعد دقيقة.' },
});

router.get('/rep-support/diagnostics', requireAdmin, asyncHandler(async (_req, res) => {
  res.set('Cache-Control', 'private, no-store').json({ success: true, reports: isNeonEnabled()
    ? await listAutomaticDiagnosticsNeon() : listAutomaticDiagnostics() });
}));

router.get('/rep-support/diagnostics/:reportId/report.json', requireAdmin, reportExportLimiter, asyncHandler(async (req, res) => {
  const { bytes, filename } = isNeonEnabled()
    ? await downloadAutomaticDiagnosticNeon(req.params.reportId)
    : await downloadAutomaticDiagnostic(req.params.reportId);
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
    .attachment(filename).type('application/json').send(bytes);
}));

router.get('/rep-support/reports/export.xlsx', reportExportLimiter, asyncHandler(async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : 'all';
  const category = typeof req.query.category === 'string' ? req.query.category : undefined;
  const severity = typeof req.query.severity === 'string' ? req.query.severity : undefined;
  const from = typeof req.query.from === 'string' ? req.query.from : undefined;
  const to = typeof req.query.to === 'string' ? req.query.to : undefined;
  const filters = { status, category, severity, from, to };
  const reports = isNeonEnabled() ? await exportRepBugReportsNeon(filters) : exportRepBugReports(filters);
  const headers = [
    'id', 'uuid', 'representative', 'category', 'severity', 'description', 'screen',
    'appVersion', 'device', 'androidVersion', 'status', 'githubIssueUrl', 'createdAt', 'updatedAt',
  ];
  const cell = (value) => {
    if (typeof value !== 'string') return value ?? '';
    return /^[\u0000-\u0020]*[=+\-@]/.test(value) ? `'${value}` : value;
  };
  const rows = reports.map((report) => ({
    id: report.id,
    uuid: report.reportUuid,
    representative: report.representativeName || report.username || report.representativeId,
    category: report.category,
    severity: report.severity,
    description: report.description,
    screen: report.screenName,
    appVersion: report.appVersion,
    device: report.deviceModel,
    androidVersion: report.androidVersion,
    status: report.status,
    githubIssueUrl: report.githubIssueUrl,
    createdAt: report.createdAt,
    updatedAt: report.updatedAt,
  }));
  const worksheet = XLSX.utils.json_to_sheet(rows.map((row) => Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, cell(value)]),
  )), { header: headers });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Bug reports');
  const bytes = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
  res.set({
    'Cache-Control': 'private, no-store',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': 'attachment; filename="rep-support-reports.xlsx"',
  }).send(bytes);
}));

router.get('/rep-support/reports/:reportId/package.zip', reportExportLimiter, asyncHandler(async (req, res, next) => {
  const report = isNeonEnabled() ? await getRepBugReportNeon(req.params.reportId) : getRepBugReport(req.params.reportId);
  const files = [];
  for (const attachment of report.attachments.filter((item) => !item.purged)) {
    const file = isNeonEnabled()
      ? await downloadRepBugAttachmentNeon(report.id, attachment.id)
      : await downloadRepBugAttachment(report.id, attachment.id);
    files.push(isNeonEnabled()
      ? { bytes: file.bytes, name: `attachments/attachment-${attachment.id}.jpg` }
      : { path: file.absolutePath, name: `attachments/attachment-${attachment.id}.jpg` });
  }
  const summary = [
    `MADAR representative bug report #${report.id}`,
    `UUID: ${report.reportUuid}`,
    `Representative: ${report.representativeName || report.username || report.representativeId}`,
    `Category: ${report.category} · Severity: ${report.severity}`,
    `Status: ${report.status}`,
    `App: ${report.appVersion} · Device: ${report.deviceModel} · Android ${report.androidVersion}`,
    `Screen: ${report.screenName}`,
    `Created: ${report.createdAt} · Updated: ${report.updatedAt}`,
    '', report.description,
  ].join('\n');
  res.set({
    'Cache-Control': 'private, no-store',
    Pragma: 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="rep-bug-report-${report.id}.zip"`,
  });
  const archive = new ZipArchive({ zlib: { level: 6 } });
  archive.on('error', (error) => {
    if (res.headersSent) res.destroy(error);
    else next(error);
  });
  archive.pipe(res);
  archive.append(`${JSON.stringify(report, null, 2)}\n`, { name: 'report.json' });
  archive.append(`${summary}\n`, { name: 'summary.txt' });
  for (const file of files) {
    if (file.bytes) archive.append(file.bytes, { name: file.name });
    else archive.file(file.path, { name: file.name });
  }
  await archive.finalize();
}));

router.get('/rep-support/reports', asyncHandler(async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : 'all';
  const requestedLimit = req.query.limit === undefined ? 100 : Number(req.query.limit);
  if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 200) {
    throw new HttpError(400, 'limit must be an integer from 1 to 200.');
  }
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json({ success: true, reports: isNeonEnabled()
    ? await listRepBugReportsNeon({ status, limit: requestedLimit })
    : listRepBugReports({ status, limit: requestedLimit }) });
}));

router.get('/rep-support/reports/:reportId', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json({ success: true, report: isNeonEnabled()
    ? await getRepBugReportNeon(req.params.reportId) : getRepBugReport(req.params.reportId) });
}));

router.patch('/rep-support/reports/:reportId', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json({ success: true, report: isNeonEnabled()
    ? await updateRepBugReportNeon(req.params.reportId, req.body, req.user.id)
    : updateRepBugReport(req.params.reportId, req.body, req.user.id) });
}));

router.post('/rep-support/reports/:reportId/github-issue', githubIssueLimiter, asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json({ success: true, report: isNeonEnabled()
    ? await createGitHubIssueForRepBugReportNeon(req.params.reportId, req.user.id)
    : await createGitHubIssueForRepBugReport(req.params.reportId, req.user.id) });
}));

router.post('/rep-support/reports/:reportId/diagnose', asyncHandler(async (req, res) => {
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json({ success: true, diagnosis: isNeonEnabled()
    ? await diagnoseAndHealBugReportNeon(req.params.reportId) : await diagnoseAndHealBugReport(req.params.reportId) });
}));

router.get('/rep-support/:reportId/attachments/:attachmentId', asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const file = await downloadRepBugAttachmentNeon(req.params.reportId, req.params.attachmentId);
    const etag = `"${createHash('sha256').update(file.bytes).digest('hex')}"`;
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    return res.set({ 'Cache-Control': 'private, no-cache, must-revalidate', ETag: etag,
      'X-Content-Type-Options': 'nosniff', 'Content-Type': file.content_type,
      'Content-Length': String(file.byte_size) }).attachment(file.original_name).send(file.bytes);
  }
  const file = await downloadRepBugAttachment(req.params.reportId, req.params.attachmentId);
  const fileStat = await stat(file.absolutePath);
  const etag = `"${createHash('sha256').update(`${file.absolutePath}\0${fileStat.size}\0${fileStat.mtimeMs}`).digest('hex')}"`;
  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }
  res.set({
    'Cache-Control': 'private, no-cache, must-revalidate',
    'ETag': etag,
    'Last-Modified': new Date(fileStat.mtimeMs).toUTCString(),
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': file.content_type,
    'Content-Length': String(file.byte_size),
  }).attachment(file.original_name).sendFile(file.absolutePath);
}));

router.get('/rep-location-changes', asyncHandler(async (req, res) => {
  const status = typeof req.query.status === 'string' ? req.query.status : 'pending';
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  const requests = isNeonEnabled()
    ? await listRepMachineLocationChangeRequestsNeon({ status })
    : listRepMachineLocationChangeRequests({ status });
  res.json({ success: true, requests });
}));

router.get('/rep-location-changes/:requestId/evidence', asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const file = await getRepMachineLocationChangeEvidenceNeon(req.params.requestId);
    const etag = `"${createHash('sha256').update(file.bytes).digest('hex')}"`;
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    return res.set({
      'Cache-Control': 'private, no-cache, must-revalidate', ETag: etag,
      'X-Content-Type-Options': 'nosniff', 'Content-Type': file.contentType,
      'Content-Length': String(file.bytes.length),
    }).send(file.bytes);
  }
  const file = await getRepMachineLocationChangeEvidence(req.params.requestId);
  const fileStat = await stat(file.absolutePath);
  const etag = `"${createHash('sha256').update(`${file.absolutePath}\0${fileStat.size}\0${fileStat.mtimeMs}`).digest('hex')}"`;
  if (req.headers['if-none-match'] === etag) {
    return res.status(304).end();
  }
  res.set({
    'Cache-Control': 'private, no-cache, must-revalidate',
    'ETag': etag,
    'Last-Modified': new Date(fileStat.mtimeMs).toUTCString(),
    'X-Content-Type-Options': 'nosniff',
    'Content-Type': file.contentType,
  }).sendFile(file.absolutePath);
}));

router.post('/rep-location-changes/:requestId/:decision', locationDecisionLimiter, asyncHandler(async (req, res) => {
  const result = isNeonEnabled()
    ? await reviewRepMachineLocationChangeNeon(req.params.requestId, req.body, req.user.id, req.params.decision)
    : await reviewRepMachineLocationChange(req.params.requestId, req.body, req.user.id, req.params.decision);
  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json({ success: true, ...result });
}));

router.get('/rep-support/devices', asyncHandler(async (req, res) => {
  if (isNeonEnabled()) {
    const result = await listRepSupportDevicesNeon();
    return res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' }).json(result);
  }
  const latestRelease = db.prepare(`SELECT version_code, version_name FROM apk_releases
    WHERE status = 'available' AND artifact_path = 'madar-rep-release.apk'
    ORDER BY version_code DESC LIMIT 1`).get();
  const latestVersionCode = latestRelease?.version_code ?? 0;

  const rows = db.prepare(`
    SELECT
      d.id,
      d.installation_id AS installationId,
      d.rep_user_id AS repUserId,
      u.full_name AS representativeName,
      u.username AS representativeUsername,
      d.app_version_name AS appVersionName,
      d.app_version_code AS appVersionCode,
      d.device_manufacturer AS deviceManufacturer,
      d.device_model AS deviceModel,
      d.os_version AS osVersion,
      d.api_level AS apiLevel,
      d.location_provider AS locationProvider,
      d.has_fine_permission AS hasFinePermission,
      d.has_coarse_permission AS hasCoarsePermission,
      d.is_gps_enabled AS isGpsEnabled,
      d.is_network_enabled AS isNetworkEnabled,
      d.clock_offset_ms AS clockOffsetMs,
      d.clock_mismatch_detected AS clockMismatchDetected,
      d.last_location_error AS lastLocationError,
      d.last_seen_at AS lastSeenAt,
      d.created_at AS createdAt
    FROM rep_device_installations d
    JOIN users u ON u.id = d.rep_user_id
    ORDER BY d.last_seen_at DESC
  `).all();

  const latestByRep = new Map();
  for (const row of rows) {
    if (!latestByRep.has(row.repUserId)) {
      latestByRep.set(row.repUserId, row.installationId);
    }
  }

  const devices = rows.map((row) => ({
    ...row,
    hasFinePermission: Boolean(row.hasFinePermission),
    hasCoarsePermission: Boolean(row.hasCoarsePermission),
    isGpsEnabled: Boolean(row.isGpsEnabled),
    isNetworkEnabled: Boolean(row.isNetworkEnabled),
    clockMismatchDetected: Boolean(row.clockMismatchDetected),
    isLatestForRep: latestByRep.get(row.repUserId) === row.installationId,
    isOutdatedBuild: row.appVersionCode < latestVersionCode,
    isMissingPermission: !row.hasFinePermission,
  }));

  res.set({ 'Cache-Control': 'private, no-store', Pragma: 'no-cache' });
  res.json({
    devices,
    latestRelease: latestRelease || null,
  });
}));

router.get('/rep-devices', (req, res, next) => {
  req.url = '/rep-support/devices';
  router.handle(req, res, next);
});

export default router;
