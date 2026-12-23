import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { ApiError } from '../lib/errors';
import { metric } from '../lib/metrics';
import { getGateway } from '../payments/gateway';
import { cancelSiblingCharges } from '../services/cancel-siblings';
import { settlePaymentDetailed } from '../services/settle';

export const webhookRoutes = new Hono<AppEnv>();

/**
 * Signed mock-bank webhook. No Origin check / session: the HMAC signature is the only auth.
 *
 * Idempotency: a true duplicate (event already recorded) short-circuits to DUPLICATE_EVENT before
 * any work. The event row is recorded only AFTER settlePayment returns, with ON CONFLICT DO NOTHING:
 * if the settle throws, nothing is recorded and the bank's retry can still settle. settlePayment is
 * itself idempotent (status-guarded writes), so a retry after a settle that succeeded but whose event
 * insert was lost replays harmlessly.
 */
webhookRoutes.post('/webhooks/mock-bank', async (c) => {
  let ev;
  try {
    ev = await getGateway(c.env).verifyWebhook(c.req.raw);
  } catch (err) {
    if (err instanceof ApiError) {
      metric(c.env, 'webhook_rejected', { route: '/webhooks/mock-bank', status: err.status, label: err.code });
    }
    throw err;
  }

  const seen = await c.env.DB.prepare('SELECT 1 FROM webhook_events WHERE event_id = ?').bind(ev.eventId).first();
  if (seen) return c.json({ ok: true, outcome: 'DUPLICATE_EVENT' });

  const { outcome, replay } = await settlePaymentDetailed(c.env, ev);
  // The application was just paid: cancel its other (unused) QR charges at the bank, after the response.
  // Never throws and never changes the answer; failures are retried by the payment cron. Skipped on a
  // replay (already settled earlier): that delivery already tried, and the cron retries the rest.
  if (outcome === 'PAID' && !replay) c.executionCtx.waitUntil(cancelSiblingCharges(c.env, ev.paymentRef));

  const ins = await c.env.DB.prepare(
    'INSERT INTO webhook_events (event_id, received_at, outcome) VALUES (?, ?, ?) ON CONFLICT (event_id) DO NOTHING',
  )
    .bind(ev.eventId, new Date().toISOString(), outcome)
    .run();
  // Lost a race with a concurrent delivery of the same event: it recorded first; settle was a no-op replay.
  if (ins.meta.changes === 0) return c.json({ ok: true, outcome: 'DUPLICATE_EVENT' });
  return c.json({ ok: true, outcome });
});
