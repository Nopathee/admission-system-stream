import type { Env } from '../env';
import { metric } from '../lib/metrics';
import { getGateway } from '../payments/gateway';
import { settlePayment } from '../services/settle';

export type CronJob = { name: string; run: (env: Env, now: Date) => Promise<unknown> };

/** PENDING payments are reconciled once they are this old (webhook probably lost). */
const RECONCILE_MIN_AGE_MS = 2 * 60_000;
const RECONCILE_BATCH = 20;

/** Marks past-due PENDING payments EXPIRED; returns how many. */
export async function expirePayments(env: Env, now: Date): Promise<number> {
  const r = await env.DB.prepare(`UPDATE payments SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at <= ?`)
    .bind(now.toISOString())
    .run();
  const n = r.meta.changes ?? 0;
  if (n > 0) metric(env, 'payment_expired', { label: String(n) });
  return n;
}

/**
 * Asks the gateway about PENDING payments older than 2 minutes (oldest first, ≤ 20 per run — keeps
 * well under the 50-subrequest limit) and settles finished charges through the webhook's settlePayment.
 * A gateway error for one payment is logged and skipped, never thrown.
 */
export async function reconcilePayments(env: Env, now: Date): Promise<{ checked: number; settled: number; errors: number }> {
  const cutoff = new Date(now.getTime() - RECONCILE_MIN_AGE_MS).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT id, ref, provider_ref FROM payments
     WHERE status = 'PENDING' AND created_at <= ? AND provider_ref IS NOT NULL
     ORDER BY created_at ASC LIMIT ?`,
  )
    .bind(cutoff, RECONCILE_BATCH)
    .all<{ id: string; ref: string; provider_ref: string }>();

  const gw = getGateway(env);
  let settled = 0;
  let errors = 0;
  for (const p of results) {
    try {
      const charge = await gw.getCharge(p.provider_ref);
      if (charge.status === 'PENDING') continue;
      await settlePayment(env, {
        source: 'reconcile',
        type: charge.status === 'SUCCEEDED' ? 'charge.succeeded' : 'charge.failed',
        paymentRef: p.ref,
        providerRef: p.provider_ref,
        amountSatang: charge.amountSatang,
      });
      settled++;
    } catch (err) {
      errors++;
      console.error(JSON.stringify({ level: 'error', msg: 'reconcile_failed', paymentId: p.id, errorName: (err as Error).name }));
    }
  }
  return { checked: results.length, settled, errors };
}

/** Run in order every minute. Later tasks append (autoAdvanceRounds, checkAlerts). */
export const jobs: CronJob[] = [
  { name: 'expirePayments', run: expirePayments },
  { name: 'reconcilePayments', run: reconcilePayments },
];

export async function runScheduled(controller: ScheduledController, env: Env): Promise<void> {
  const now = new Date(controller.scheduledTime);
  for (const job of jobs) {
    const started = Date.now();
    try {
      await job.run(env, now);
    } catch (err) {
      // One failing job must not stop the rest.
      console.error(JSON.stringify({ level: 'error', msg: 'cron_job_failed', job: job.name, errorName: (err as Error).name }));
    }
    metric(env, 'cron_run', { label: job.name, ms: Date.now() - started });
  }
}
