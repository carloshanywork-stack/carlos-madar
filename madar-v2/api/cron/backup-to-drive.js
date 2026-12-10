import { timingSafeEqual } from 'node:crypto';
import { isNeonEnabled } from '../../server/database/neon-init.js';
import { isGDriveConfigured } from '../../server/modules/gdrive-storage.js';
import { backupNeonToGDrive } from '../../server/modules/system/neon-backup.js';

/**
 * Vercel Cron: snapshot Neon PostgreSQL into Google Drive (`DB-Backups/`).
 *
 * vercel.json schedules this route daily:
 *   { "crons": [{ "path": "/api/cron/backup-to-drive", "schedule": "0 2 * * *" }] }
 *
 * Protect it with CRON_SECRET. Vercel automatically sends
 * `Authorization: Bearer <CRON_SECRET>` for cron invocations; operators can
 * also trigger it manually with the same header.
 */

function readProvidedSecret(req) {
  const header = req.headers?.authorization || '';
  if (header.startsWith('Bearer ')) return header.slice('Bearer '.length).trim();
  const requestUrl = new URL(req.url || '/', 'http://localhost');
  return requestUrl.searchParams.get('secret')?.trim() || '';
}

function isAuthorized(req) {
  const expected = process.env.CRON_SECRET?.trim();
  if (!expected) return { ok: false, reason: 'CRON_SECRET is not configured on the deployment.' };
  const provided = readProvidedSecret(req);
  if (!provided) return { ok: false, reason: 'Missing cron secret.' };
  const expectedBuffer = Buffer.from(expected, 'utf8');
  const providedBuffer = Buffer.from(provided, 'utf8');
  if (expectedBuffer.length !== providedBuffer.length) {
    return { ok: false, reason: 'Invalid cron secret.' };
  }
  if (!timingSafeEqual(expectedBuffer, providedBuffer)) {
    return { ok: false, reason: 'Invalid cron secret.' };
  }
  return { ok: true };
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
    return;
  }

  const authorization = isAuthorized(req);
  if (!authorization.ok) {
    res.status(401).json({ error: 'UNAUTHORIZED', message: authorization.reason });
    return;
  }

  if (!isNeonEnabled()) {
    res.status(503).json({ error: 'NEON_DISABLED', message: 'DATABASE_URL is not configured.' });
    return;
  }

  if (!isGDriveConfigured()) {
    res.status(503).json({
      error: 'GDRIVE_DISABLED',
      message: 'Google Drive OAuth2 credentials or GOOGLE_DRIVE_FOLDER_ID are missing.',
    });
    return;
  }

  const requestUrl = new URL(req.url || '/', 'http://localhost');
  const dryRun = ['1', 'true', 'yes'].includes(
    (requestUrl.searchParams.get('dryRun') || '').toLowerCase(),
  );

  try {
    const result = await backupNeonToGDrive({ dryRun });
    res.status(200).json({ ok: true, ...result });
  } catch (error) {
    console.error('[cron/backup-to-drive] failed:', error);
    res.status(500).json({
      ok: false,
      error: 'BACKUP_FAILED',
      message: error.message,
    });
  }
}
