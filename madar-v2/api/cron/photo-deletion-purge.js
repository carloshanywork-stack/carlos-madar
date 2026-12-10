import { timingSafeEqual } from 'node:crypto';
import { isNeonEnabled } from '../../server/database/neon-init.js';
import { isGDriveConfigured } from '../../server/modules/gdrive-storage.js';
import { purgeExpiredCardPhotoDeletionsNeon } from '../../server/modules/maintenance/neon-photo-review.js';
import { purgeExpiredRepBugAttachmentsNeon } from '../../server/modules/rep/neon-support.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'METHOD_NOT_ALLOWED' });
  }
  const expected = process.env.CRON_SECRET?.trim();
  const provided = req.headers?.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice('Bearer '.length).trim() : '';
  const expectedBytes = Buffer.from(expected ?? '');
  const providedBytes = Buffer.from(provided);
  if (!expected || expectedBytes.length !== providedBytes.length || !timingSafeEqual(expectedBytes, providedBytes)) {
    return res.status(401).json({ error: 'UNAUTHORIZED' });
  }
  if (!isNeonEnabled()) return res.status(503).json({ error: 'NEON_DISABLED' });
  if (!isGDriveConfigured()) return res.status(503).json({ error: 'GDRIVE_DISABLED' });
  try {
    const [photoDeletions, supportAttachments] = await Promise.all([
      purgeExpiredCardPhotoDeletionsNeon(),
      purgeExpiredRepBugAttachmentsNeon(),
    ]);
    return res.status(200).json({ ok: true, photoDeletions, supportAttachments });
  } catch (error) {
    console.error('[cron/photo-deletion-purge] failed:', error);
    return res.status(500).json({ ok: false, error: 'PHOTO_PURGE_FAILED' });
  }
}
