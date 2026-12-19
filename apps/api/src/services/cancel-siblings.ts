import type { Env } from '../env';
import { getGateway } from '../payments/gateway';
import type { PaymentGateway } from '../payments/gateway';

/**
 * Unused QR charges of an application that another payment already paid: same application, status
 * PENDING or EXPIRED, a bank charge, not yet cancelled. Settle expires the PENDING ones in its batch;
 * this module cancels them at the bank so an old QR can no longer be paid.
 */
export type Sibling = { id: string; ref: string; provider_ref: string };

/** Binding calls per sibling: gateway cancel + cancelled_at stamp. */
export const CANCEL_CALLS_PER_SIBLING = 2;
/** The webhook cancels at most this many siblings inline (keeps it far below the subrequest limit); the cron does the rest. */
export const WEBHOOK_CANCEL_MAX = 5;

const SIBLING_WHERE = `s.application_id = p.application_id AND s.id != p.id
  AND s.status IN ('PENDING','EXPIRED') AND s.provider_ref IS NOT NULL AND s.cancelled_at IS NULL`;

/** Siblings of one PAID payment (by id or ref), oldest first. One D1 call. */
export async function siblingsOfPaid(db: D1Database, by: { id: string } | { ref: string }, limit: number): Promise<Sibling[]> {
  const [col, val] = 'id' in by ? ['id', by.id] : ['ref', by.ref];
  const { results } = await db
    .prepare(
      `SELECT s.id, s.ref, s.provider_ref FROM payments p JOIN payments s ON ${SIBLING_WHERE}
       WHERE p.${col} = ? AND p.status = 'PAID' ORDER BY s.created_at ASC LIMIT ?`,
    )
    .bind(val, limit)
    .all<Sibling>();
  return results;
}

export type CancelOutcome = 'CANCELLED' | 'NOT_CANCELLABLE' | 'ERROR';

/**
 * Cancels one sibling's charge at the bank; on success stamps cancelled_at. NOT_CANCELLABLE (paid or
 * failed at the bank meanwhile) leaves the row untouched: the webhook/reconcile settle path handles
 * that money (DUPLICATE → refund alert). Never throws.
 */
export async function cancelSibling(db: D1Database, gw: PaymentGateway, s: Sibling, now: Date): Promise<CancelOutcome> {
  try {
    const r = await gw.cancelCharge(s.provider_ref);
    if (r === 'NOT_CANCELLABLE') {
      log('info', 'charge_not_cancellable', s);
      return 'NOT_CANCELLABLE';
    }
    await db.prepare('UPDATE payments SET cancelled_at = ? WHERE id = ? AND cancelled_at IS NULL').bind(now.toISOString(), s.id).run();
    return 'CANCELLED';
  } catch (err) {
    log('error', 'charge_cancel_failed', s, (err as Error).name);
    return 'ERROR';
  }
}

/**
 * After a webhook settled `paymentRef` PAID: cancels every unused sibling charge. Runs in
 * ctx.waitUntil and never throws; whatever fails here is retried by the payment cron.
 */
export async function cancelSiblingCharges(env: Env, paymentRef: string): Promise<void> {
  try {
    const gw = getGateway(env);
    for (const s of await siblingsOfPaid(env.DB, { ref: paymentRef }, WEBHOOK_CANCEL_MAX)) {
      await cancelSibling(env.DB, gw, s, new Date());
    }
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'sibling_cancel_failed', paymentRef, errorName: (err as Error).name }));
  }
}

function log(level: 'info' | 'error', msg: string, s: Sibling, errorName?: string): void {
  // Refs and ids only — never PII.
  const line = JSON.stringify({ level, msg, paymentId: s.id, paymentRef: s.ref, ...(errorName ? { errorName } : {}) });
  if (level === 'error') console.error(line);
  else console.log(line);
}
