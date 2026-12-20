import { formatBaht, transition } from '@adm/shared';
import type { Actor, WebhookEvent } from '@adm/shared';
import type { Env } from '../env';
import { actorLabel } from '../lib/audit';
import { metric } from '../lib/metrics';
import { enqueueEmail } from '../lib/notify';

export type SettleOutcome = 'PAID' | 'DUPLICATE' | 'FAILED' | 'IGNORED' | 'AMOUNT_MISMATCH';

/** A charge result from either a signed webhook or a reconcile `getCharge`. */
export type SettleInput =
  | WebhookEvent
  | {
      source: 'reconcile';
      type: WebhookEvent['type'];
      paymentRef: string;
      providerRef: string;
      amountSatang: number;
    };

type SettleEnv = Pick<Env, 'DB' | 'NOTIFY_QUEUE' | 'METRICS' | 'ENVIRONMENT'>;

type PaymentRow = {
  id: string;
  ref: string;
  application_id: string;
  amount_satang: number;
  status: string;
  provider_ref: string | null;
};

const SYSTEM: Actor = { kind: 'system' };
/** Payment states a successful charge may settle (EXPIRED: money arrived after the QR lapsed — keep it). */
const SETTLEABLE = ['PENDING', 'EXPIRED'];

/**
 * Inserts an alert unless an identical one is still open (replays and the per-minute reconcile must
 * not pile up copies). Messages carry refs and amounts only — no PII. `guarded`: only if the previous
 * statement in the batch changed a row.
 */
function alertStmt(db: D1Database, kind: string, message: string, now: string, guarded: boolean): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO alerts (id, kind, message, created_at) SELECT ?, ?, ?, ?
       WHERE ${guarded ? 'changes() > 0 AND ' : ''}NOT EXISTS (SELECT 1 FROM alerts WHERE kind = ? AND message = ? AND resolved_at IS NULL)`,
    )
    .bind(crypto.randomUUID(), kind, message, now, kind, message);
}

function log(msg: string, fields: Record<string, unknown>): void {
  // Refs and ids only — never emails, names or national ids.
  console.log(JSON.stringify({ level: 'info', msg, ...fields }));
}

/**
 * Applies a charge result to its payment and application. Idempotent: replaying the same result
 * after it was applied changes nothing and sends nothing (status guards in every WHERE clause).
 * Accepted regardless of round phase — the money already moved.
 */
export async function settlePayment(env: SettleEnv, ev: SettleInput): Promise<SettleOutcome> {
  return (await settlePaymentDetailed(env, ev)).outcome;
}

/** As settlePayment; `replay` is true when the payment was already PAID before this call (nothing applied). */
export async function settlePaymentDetailed(env: SettleEnv, ev: SettleInput): Promise<{ outcome: SettleOutcome; replay: boolean }> {
  // A lost race (another delivery changed the row between our read and write) is re-evaluated.
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await settleOnce(env, ev);
    if (r === 'PAID_REPLAY') return { outcome: 'PAID', replay: true };
    if (r !== 'RACE') return { outcome: r, replay: false };
  }
  log('settle_race_unresolved', { paymentRef: ev.paymentRef });
  // Throw (→ 500): the webhook records no event, so the bank retries; reconcile logs and moves on.
  throw new Error('settle race unresolved');
}

async function settleOnce(env: SettleEnv, ev: SettleInput): Promise<SettleOutcome | 'RACE' | 'PAID_REPLAY'> {
  const db = env.DB;
  const now = new Date().toISOString();
  const source = 'source' in ev ? ev.source : 'webhook';

  const pay = await db
    .prepare('SELECT id, ref, application_id, amount_satang, status, provider_ref FROM payments WHERE ref = ?')
    .bind(ev.paymentRef)
    .first<PaymentRow>();

  if (!pay || pay.provider_ref !== ev.providerRef) {
    if (ev.type === 'charge.succeeded') {
      // e.g. an orphan charge from a lost create race: money arrived with nothing to credit.
      await alertStmt(
        db,
        'UNMATCHED_PAYMENT',
        `charge.succeeded with no matching payment: paymentRef=${ev.paymentRef} providerRef=${ev.providerRef} amountSatang=${ev.amountSatang}`,
        now,
        false,
      ).run();
    }
    log('payment_unmatched', { source, type: ev.type, paymentRef: ev.paymentRef, providerRef: ev.providerRef });
    return 'IGNORED';
  }

  if (pay.amount_satang !== ev.amountSatang) {
    await alertStmt(
      db,
      'AMOUNT_MISMATCH',
      `${ev.type} amount mismatch: paymentRef=${pay.ref} providerRef=${ev.providerRef} expectedSatang=${pay.amount_satang} receivedSatang=${ev.amountSatang}`,
      now,
      false,
    ).run();
    metric(env, 'payment_amount_mismatch', { label: source });
    log('payment_amount_mismatch', { source, paymentRef: pay.ref });
    return 'AMOUNT_MISMATCH';
  }

  if (ev.type === 'charge.failed') {
    // EXPIRED too: reconcile of a lapsed QR learns the bank's final answer, so it drops out of re-checks.
    if (pay.status !== 'PENDING' && pay.status !== 'EXPIRED') return 'IGNORED';
    const r = await db
      .prepare(`UPDATE payments SET status = 'FAILED' WHERE id = ? AND status = ?`)
      .bind(pay.id, pay.status)
      .run();
    if (r.meta.changes === 0) return 'RACE';
    metric(env, 'payment_failed', { label: source });
    return 'FAILED';
  }

  // charge.succeeded
  if (pay.status === 'PAID') return 'PAID_REPLAY'; // already applied (replay)
  if (pay.status === 'DUPLICATE') return 'DUPLICATE'; // already flagged for refund (replay)
  if (!SETTLEABLE.includes(pay.status)) {
    // FAILED at the gateway earlier yet now succeeded: cannot happen with mock-bank (one terminal
    // state per charge); never credit silently — surface it to staff.
    await alertStmt(
      db,
      'UNMATCHED_PAYMENT',
      `charge.succeeded for payment in status ${pay.status}: paymentRef=${pay.ref} providerRef=${ev.providerRef} amountSatang=${ev.amountSatang}`,
      now,
      false,
    ).run();
    return 'IGNORED';
  }

  const app = await db
    .prepare('SELECT a.id, a.code, a.status, ap.email FROM applications a JOIN applicants ap ON ap.id = a.applicant_id WHERE a.id = ?')
    .bind(pay.application_id)
    .first<{ id: string; code: string; status: string; email: string }>();

  if (!app || app.status !== 'PENDING_PAYMENT') {
    // Application already paid (by another payment) or moved on: this money needs a refund.
    const [upd] = await db.batch([
      db
        .prepare(
          `UPDATE payments SET status = 'DUPLICATE', paid_at = ?
           WHERE id = ? AND status IN ('PENDING','EXPIRED')
             AND NOT EXISTS (SELECT 1 FROM applications WHERE id = ? AND status = 'PENDING_PAYMENT')`,
        )
        .bind(now, pay.id, pay.application_id),
      alertStmt(
        db,
        'DUPLICATE_PAYMENT',
        `duplicate payment needs refund: paymentRef=${pay.ref} providerRef=${ev.providerRef} amountSatang=${ev.amountSatang}`,
        now,
        true,
      ),
    ]);
    if (!upd || upd.meta.changes === 0) return 'RACE';
    metric(env, 'payment_duplicate', { label: source });
    log('payment_duplicate', { source, paymentRef: pay.ref });
    return 'DUPLICATE';
  }

  // Validate both hops with the shared state machine; persist them in one transaction.
  const paid = transition('PENDING_PAYMENT', 'PAYMENT_CONFIRMED', SYSTEM);
  const review = transition(paid, 'BEGIN_REVIEW', SYSTEM);
  const audit = (action: string, before: string, after: string) =>
    db
      .prepare(
        `INSERT INTO audit_logs (id, actor, action, entity, entity_id, before, after, created_at)
         SELECT ?, ?, ?, 'application', ?, ?, ?, ? WHERE changes() > 0`,
      )
      .bind(
        crypto.randomUUID(), actorLabel(SYSTEM), action, app.id,
        JSON.stringify({ status: before }), JSON.stringify({ status: after }), now,
      );
  // Each statement after the first runs only if the previous one changed a row (changes() > 0),
  // so either all four land or none does; the batch is one D1 transaction. The fifth (guarded by the
  // last audit insert) expires the application's other PENDING payments so their QR stops being
  // offered and the one-PENDING index stays consistent; it may change zero rows (no siblings).
  // Their bank charges are cancelled afterwards, outside the batch (cancelSiblingCharges).
  const [payUpd] = await db.batch([
    db
      .prepare(
        `UPDATE payments SET status = 'PAID', paid_at = ?
         WHERE id = ? AND status IN ('PENDING','EXPIRED')
           AND EXISTS (SELECT 1 FROM applications WHERE id = ? AND status = 'PENDING_PAYMENT')`,
      )
      .bind(now, pay.id, app.id),
    db
      .prepare(`UPDATE applications SET status = ?, updated_at = ? WHERE id = ? AND status = 'PENDING_PAYMENT' AND changes() > 0`)
      .bind(review, now, app.id),
    audit('PAYMENT_CONFIRMED', 'PENDING_PAYMENT', paid),
    audit('BEGIN_REVIEW', paid, review),
    db
      .prepare(`UPDATE payments SET status = 'EXPIRED' WHERE application_id = ? AND id != ? AND status = 'PENDING' AND changes() > 0`)
      .bind(app.id, pay.id),
  ]);
  if (!payUpd || payUpd.meta.changes === 0) return 'RACE';

  metric(env, 'payment_paid', { label: source });
  // A failed enqueue leaves receipt_sent_at NULL; the cron re-sends it (reconcilePayments step 1, receipt retry, cron/index.ts).
  await sendReceipt(env, { paymentId: pay.id, ref: pay.ref, amountSatang: pay.amount_satang, code: app.code, email: app.email });
  return 'PAID';
}

/** D1/queue calls one settlePayment attempt may make at most (PAID path: 2 reads + batch + enqueue + mark). */
export const SETTLE_MAX_CALLS = 5;
/** Binding calls sendReceipt makes at most (enqueue + mark). */
export const RECEIPT_CALLS = 2;

/**
 * Enqueues the receipt, then stamps payments.receipt_sent_at. Never throws: returns false if the
 * receipt was not enqueued (it stays NULL and the cron retries). If the stamp alone fails the
 * receipt may be sent twice — at-least-once, never lost.
 */
export async function sendReceipt(
  env: Pick<Env, 'DB' | 'NOTIFY_QUEUE'>,
  r: { paymentId: string; ref: string; amountSatang: number; code: string; email: string },
): Promise<boolean> {
  try {
    await enqueueEmail(env, {
      to: r.email,
      subject: `ใบเสร็จค่าสมัคร ${r.code}`,
      text:
        `ได้รับชำระค่าสมัครสำหรับใบสมัคร ${r.code} จำนวน ${formatBaht(r.amountSatang)} บาท เรียบร้อยแล้ว\n` +
        `เลขอ้างอิงการชำระเงิน: ${r.ref}\n` +
        `ใบสมัครของคุณอยู่ระหว่างการตรวจสอบ`,
    });
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'receipt_enqueue_failed', paymentRef: r.ref, errorName: (err as Error).name }));
    return false;
  }
  try {
    await env.DB.prepare('UPDATE payments SET receipt_sent_at = ? WHERE id = ? AND receipt_sent_at IS NULL')
      .bind(new Date().toISOString(), r.paymentId)
      .run();
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'receipt_mark_failed', paymentRef: r.ref, errorName: (err as Error).name }));
  }
  return true;
}
