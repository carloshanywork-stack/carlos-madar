import { randomUUID } from 'node:crypto';
import { basename, extname, isAbsolute } from 'node:path';

const APPS = new Set(['web', 'windows', 'rep-android', 'admin-android']);
const PLATFORMS = new Set(['win32', 'darwin', 'linux', 'android', 'ios']);
const ARCHITECTURES = new Set(['x64', 'arm64', 'ia32', 'arm']);
const CONNECTION_STATES = new Set(['offline', 'api_shell_only', 'online', 'lan', 'cloud', 'syncing', 'conflict']);
const SCREENS = new Set(['windows_dashboard', 'windows_login', 'windows_connection', 'windows_storage', 'windows_queue']);
const ERRORS = new Set([
  'APP_INIT_FAILED', 'API_UNAVAILABLE', 'AUTH_NOT_CONFIGURED', 'LOCAL_API_UNAVAILABLE',
  'LOGIN_REJECTED', 'QUEUE_SAVE_FAILED', 'STORAGE_UNAVAILABLE', 'SYNC_FAILED', 'UNKNOWN'
]);
const DESCRIPTION_CATEGORIES = new Set(['connection', 'login', 'sync', 'storage', 'queue', 'interface', 'other']);
const RECENT_STEPS = new Set(['app_started', 'connection_check', 'login_attempt', 'logout']);
const QUEUE_STATUSES = ['queued', 'sending', 'received', 'pending_admin', 'conflict', 'rejected', 'applied'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const INPUT_FIELDS = new Set(['screenCode', 'errorCode', 'descriptionCategory', 'description', 'descriptionReviewed']);
const CONTEXT_FIELDS = new Set([
  'appCode', 'appVersion', 'platform', 'architecture', 'electronVersion', 'nodeVersion',
  'connection', 'diskFreePercent', 'queueSummary', 'recentSteps', 'generatedAt'
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function assertOnlyFields(value, allowed, name) {
  if (!isRecord(value)) throw new TypeError(`${name} must be an object`);
  if (Object.keys(value).some((key) => !allowed.has(key))) throw new TypeError(`${name} contains unsupported fields`);
}

function safeCount(value, name) {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000) throw new TypeError(`${name} is invalid`);
  return value;
}

function safePercent(value) {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > 100) throw new TypeError('diskFreePercent is invalid');
  return value;
}

function validateTimestamp(value) {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new TypeError('generatedAt must include a valid timezone');
  }
  return new Date(value).toISOString();
}

export function redactDiagnosticDescription(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 1000) throw new TypeError('description is invalid');
  let text = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').trim();
  const redactions = [
    [/\bBearer\b[^\r\n,;]*/gi, '[بيانات دخول محذوفة]'],
    [/\b(?:password|passwd|token|secret|authorization|api[_ -]?key)\b[^\r\n,;]*/gi, '[بيانات دخول محذوفة]'],
    [/\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9_-]{8,}\b|\b(?:gh[pousr]_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, '[رمز محذوف]'],
    [/https?:\/\/[^\s]+/gi, '[رابط محذوف]'],
    [/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[بريد محذوف]'],
    [/\b[A-Za-z]:\\[^\r\n,;]+/g, '[مسار محذوف]'],
    [/(?:\/Users\/|\/home\/|\\\\[^\\\s]+\\[^\\\s]+\\)[^\r\n,;]+/g, '[مسار محذوف]'],
    [/[+-]?\p{N}{1,2}\.\p{N}{4,}\s*[,;]\s*[+-]?\p{N}{1,3}\.\p{N}{4,}/gu, '[إحداثيات محذوفة]'],
    [/(?:\b(?:EGP|USD|EUR|GBP)\s*[\p{N},]+(?:[.,]\p{N}{1,2})?|[\p{N},]+(?:[.,]\p{N}{1,2})?\s*(?:جنيه|جنيهات|EGP|USD|EUR|GBP|\$|€|£))/giu, '[مبلغ محذوف]'],
    [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[عنوان محذوف]'],
    [/[\p{N}]+(?:[.,][\p{N}]+)?/gu, '[رقم محذوف]']
  ];
  for (const [pattern, replacement] of redactions) text = text.replace(pattern, replacement);
  text = text.replace(/\s+/g, ' ').trim();
  return text.slice(0, 600) || null;
}

function pendingCount(statuses) {
  return QUEUE_STATUSES.filter((status) => status !== 'applied')
    .reduce((total, status) => total + safeCount(statuses[status], `queue.${status}`), 0);
}

function validateRecentSteps(value) {
  if (!Array.isArray(value) || value.length > 20) throw new TypeError('recentSteps is invalid');
  return value.map((step) => {
    assertOnlyFields(step, new Set(['code', 'occurredAt']), 'recentStep');
    if (!RECENT_STEPS.has(step.code)) throw new TypeError('recentStep code is invalid');
    return Object.freeze({ code: step.code, occurredAt: validateTimestamp(step.occurredAt) });
  });
}

export function createDiagnosticReport(input, context, { now = Date.now, idFactory = randomUUID } = {}) {
  assertOnlyFields(input, INPUT_FIELDS, 'diagnostic input');
  assertOnlyFields(context, CONTEXT_FIELDS, 'diagnostic context');
  if (!APPS.has(context.appCode) || !VERSION_RE.test(context.appVersion ?? '')
      || !PLATFORMS.has(context.platform) || !ARCHITECTURES.has(context.architecture)
      || !VERSION_RE.test(context.electronVersion ?? '') || !VERSION_RE.test(context.nodeVersion ?? '')) {
    throw new TypeError('diagnostic application context is invalid');
  }
  if (!CONNECTION_STATES.has(context.connection)) throw new TypeError('diagnostic connection state is invalid');
  if (!isRecord(context.queueSummary) || !isRecord(context.queueSummary.statuses)
      || Object.keys(context.queueSummary).some((key) => !['statuses', 'drafts'].includes(key))
      || Object.keys(context.queueSummary.statuses).some((key) => !QUEUE_STATUSES.includes(key))) {
    throw new TypeError('diagnostic queue summary is invalid');
  }
  for (const status of QUEUE_STATUSES) safeCount(context.queueSummary.statuses[status], `queue.${status}`);
  const drafts = safeCount(context.queueSummary.drafts, 'queue.drafts');
  if (!SCREENS.has(input.screenCode) || !ERRORS.has(input.errorCode)
      || !DESCRIPTION_CATEGORIES.has(input.descriptionCategory)) {
    throw new TypeError('diagnostic incident classification is invalid');
  }
  if (input.descriptionReviewed !== undefined && typeof input.descriptionReviewed !== 'boolean') {
    throw new TypeError('descriptionReviewed must be boolean');
  }
  const description = redactDiagnosticDescription(input.description);
  if (description && input.descriptionReviewed !== true) {
    throw new TypeError('description must be reviewed before export');
  }
  const generatedTime = now();
  const reportId = idFactory();
  if (!Number.isSafeInteger(generatedTime) || !UUID_RE.test(reportId)) throw new TypeError('diagnostic report identity is invalid');
  const generatedAt = context.generatedAt === undefined ? new Date(generatedTime).toISOString() : validateTimestamp(context.generatedAt);
  const diskFreePercent = safePercent(context.diskFreePercent);
  const healthState = context.connection === 'api_shell_only' || context.connection === 'online' || context.connection === 'lan' || context.connection === 'cloud'
    ? 'reachable'
    : context.connection === 'offline' ? 'unreachable' : 'unknown';
  return Object.freeze({
    schema: 'madar-v3-diagnostic-v1',
    reportId,
    generatedAt,
    application: Object.freeze({
      code: context.appCode,
      version: context.appVersion,
      electronVersion: context.electronVersion,
      nodeVersion: context.nodeVersion
    }),
    device: Object.freeze({ platform: context.platform, architecture: context.architecture }),
    services: Object.freeze([{ name: 'v3_local_api', state: healthState }]),
    resources: Object.freeze({ diskFreePercent }),
    sync: Object.freeze({
      connection: context.connection,
      pendingOperations: pendingCount(context.queueSummary.statuses),
      appliedOperations: context.queueSummary.statuses.applied,
      localDrafts: drafts
    }),
    checks: Object.freeze([
      Object.freeze({ code: 'encrypted_local_queue', state: 'available' }),
      Object.freeze({ code: 'external_connections', state: 'disabled' })
    ]),
    recentSteps: Object.freeze(validateRecentSteps(context.recentSteps ?? [])),
    incident: Object.freeze({
      screen: input.screenCode,
      errorCode: input.errorCode,
      descriptionCategory: input.descriptionCategory,
      description,
      descriptionReviewed: Boolean(description && input.descriptionReviewed === true)
    }),
    attachmentsIncluded: false,
    manuallyExported: true
  });
}

export function createDiagnosticExportController({
  contextProvider,
  showSaveDialog,
  writeReport,
  now = Date.now,
  tokenFactory = randomUUID,
  previewTtlMs = 10 * 60 * 1000
} = {}) {
  if (typeof contextProvider !== 'function' || typeof showSaveDialog !== 'function' || typeof writeReport !== 'function'
      || typeof now !== 'function' || typeof tokenFactory !== 'function'
      || !Number.isSafeInteger(previewTtlMs) || previewTtlMs < 1000 || previewTtlMs > 60 * 60 * 1000) {
    throw new TypeError('diagnostic export controller dependencies are invalid');
  }
  const previews = new Map();
  return Object.freeze({
    async preview(input) {
      const report = createDiagnosticReport(input, await contextProvider(), { now });
      const token = tokenFactory();
      if (!UUID_RE.test(token)) throw new TypeError('diagnostic preview token is invalid');
      const createdAt = now();
      if (!Number.isSafeInteger(createdAt)) throw new TypeError('diagnostic preview clock is invalid');
      for (const [key, preview] of previews) if (preview.expiresAt <= createdAt) previews.delete(key);
      if (previews.size >= 3) previews.delete(previews.keys().next().value);
      const suggestedFileName = `MADAR-V3-diagnostic-${report.generatedAt.replace(/[-:]/g, '').replace(/\.\d{3}/, '')}.json`;
      previews.set(token, { report, expiresAt: createdAt + previewTtlMs, suggestedFileName });
      return Object.freeze({ token, report });
    },
    async save(token) {
      const createdAt = now();
      const preview = previews.get(token);
      if (!preview || preview.expiresAt <= createdAt) {
        previews.delete(token);
        return Object.freeze({ status: 'error', code: 'DIAGNOSTIC_PREVIEW_EXPIRED' });
      }
      let target;
      try {
        target = await showSaveDialog(preview.suggestedFileName);
      } catch {
        return Object.freeze({ status: 'error', code: 'DIAGNOSTIC_SAVE_FAILED' });
      }
      if (!target || target.canceled === true) return Object.freeze({ status: 'canceled' });
      if (typeof target.filePath !== 'string' || !isAbsolute(target.filePath) || extname(target.filePath).toLowerCase() !== '.json') {
        return Object.freeze({ status: 'error', code: 'DIAGNOSTIC_PATH_INVALID' });
      }
      const contents = JSON.stringify(preview.report, null, 2) + '\n';
      try {
        await writeReport(target.filePath, contents);
      } catch (error) {
        return Object.freeze({ status: 'error', code: error?.code === 'EEXIST' ? 'DIAGNOSTIC_FILE_EXISTS' : 'DIAGNOSTIC_SAVE_FAILED' });
      }
      previews.delete(token);
      return Object.freeze({ status: 'saved', fileName: basename(target.filePath), bytes: Buffer.byteLength(contents) });
    }
  });
}
