import { Resend } from 'resend';

let resendClient = null;

function getResendClient() {
  if (resendClient) return resendClient;
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) return null;
  resendClient = new Resend(apiKey);
  return resendClient;
}

/**
 * Send a transactional or digest email via Resend.
 * In local/test environments without RESEND_API_KEY, logs and returns `{ skipped: true }`.
 *
 * @param {object} options
 * @param {string | string[]} options.to
 * @param {string} options.subject
 * @param {string} [options.html]
 * @param {string} [options.text]
 * @param {string} [options.from]
 * @param {Array<{ filename: string, content: Buffer | string }>} [options.attachments]
 */
export async function sendEmail({ to, subject, html, text, from, attachments }) {
  const client = getResendClient();
  const sender = from || process.env.RESEND_FROM_EMAIL || 'MADAR ERP <onboarding@resend.dev>';

  if (!client) {
    console.warn(`[Resend] RESEND_API_KEY not configured; skipping email "${subject}" to ${Array.isArray(to) ? to.join(', ') : to}.`);
    return { skipped: true, reason: 'RESEND_API_KEY missing' };
  }

  const { data, error } = await client.emails.send({
    from: sender,
    to,
    subject,
    html,
    text,
    attachments,
  });

  if (error) {
    throw new Error(`Resend email delivery failed: ${error.message || JSON.stringify(error)}`);
  }

  return { skipped: false, id: data?.id ?? null };
}
