import { db } from '../../database/connection.js';

const MAX_RETRY_MS = 15 * 60 * 1000;

function configuredWebhook(value) {
  if (!value) return null;
  let url;
  try { url = new URL(value); } catch { throw new Error('MADAR_N8N_WEBHOOK_URL must be an absolute URL.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('MADAR_N8N_WEBHOOK_URL must use HTTP(S) without embedded credentials.');
  }
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '::1'].includes(url.hostname)) {
    throw new Error('MADAR_N8N_WEBHOOK_URL must use HTTPS outside localhost.');
  }
  return url.toString();
}

/** Deliver durable operations events to an explicitly configured n8n webhook.
 *  Delivery is at-least-once; the stable Idempotency-Key lets the receiver
 *  suppress a replay if the sender loses the response after remote success.
 */
export async function flushN8nEventDeliveries({
  database = db,
  webhookUrl = process.env.MADAR_N8N_WEBHOOK_URL,
  fetchImpl = globalThis.fetch,
  now = Date.now,
  retryBaseMs = 1000,
  limit = 50,
} = {}) {
  if (process.env.MADAR_N8N_ENABLED === '0' || !webhookUrl) return { enabled: false, delivered: 0, retried: 0 };
  const endpoint = configuredWebhook(webhookUrl);
  if (typeof fetchImpl !== 'function') throw new Error('No fetch implementation is available for n8n delivery.');
  const rows = database.prepare(`SELECT event.event_id, event.event_type, event.payload_json, event.occurred_at,
      COALESCE(delivery.attempts, 0) AS attempts
    FROM operations_events event
    LEFT JOIN n8n_event_deliveries delivery ON delivery.event_id = event.event_id
    WHERE event.event_type <> 'system.shutdown'
      AND delivery.delivered_at IS NULL
      AND (delivery.next_attempt_at IS NULL OR julianday(delivery.next_attempt_at) <= julianday('now'))
    ORDER BY event.event_id LIMIT ?`).all(Math.max(1, Math.min(500, Number(limit) || 50)));

  let delivered = 0;
  let retried = 0;
  for (const row of rows) {
    const eventId = Number(row.event_id);
    const key = `madar-operations-event-${eventId}`;
    const attempt = Number(row.attempts) + 1;
    let errorMessage = null;
    try {
      const details = JSON.parse(row.payload_json);
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': key },
        body: JSON.stringify({ id: eventId, type: row.event_type, occurredAt: row.occurred_at, details }),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) errorMessage = `n8n returned HTTP ${response.status}`;
    } catch (error) {
      errorMessage = error?.name === 'TimeoutError' ? 'n8n request timed out' : (error?.message || 'n8n request failed');
    }

    if (errorMessage) {
      const delay = Math.min(MAX_RETRY_MS, retryBaseMs * (2 ** Math.min(attempt - 1, 10)));
      const nextAttemptAt = new Date(now() + delay).toISOString();
      database.prepare(`INSERT INTO n8n_event_deliveries
        (event_id, attempts, next_attempt_at, last_error, updated_at)
        VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(event_id) DO UPDATE SET attempts=excluded.attempts,
          next_attempt_at=excluded.next_attempt_at, delivered_at=NULL,
          last_error=excluded.last_error, updated_at=CURRENT_TIMESTAMP`)
        .run(eventId, attempt, nextAttemptAt, errorMessage.slice(0, 500));
      retried++;
      continue;
    }

    database.prepare(`INSERT INTO n8n_event_deliveries
      (event_id, attempts, next_attempt_at, delivered_at, last_error, updated_at)
      VALUES (?, ?, NULL, CURRENT_TIMESTAMP, NULL, CURRENT_TIMESTAMP)
      ON CONFLICT(event_id) DO UPDATE SET attempts=excluded.attempts,
        next_attempt_at=NULL, delivered_at=CURRENT_TIMESTAMP,
        last_error=NULL, updated_at=CURRENT_TIMESTAMP`)
      .run(eventId, attempt);
    delivered++;
  }
  return { enabled: true, delivered, retried };
}

export function startN8nDeliveryScheduler(database = db) {
  if (!process.env.MADAR_N8N_WEBHOOK_URL || process.env.MADAR_N8N_ENABLED === '0') return () => {};
  let running = false;
  const deliver = async () => {
    if (running) return;
    running = true;
    try { await flushN8nEventDeliveries({ database }); }
    catch (error) { console.error('n8n delivery remains queued:', error.message); }
    finally { running = false; }
  };
  void deliver();
  const timer = setInterval(deliver, 10_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
