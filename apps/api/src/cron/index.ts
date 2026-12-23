import type { Env } from '../env';
import { queryErrorRate } from '../lib/analytics';
import type { ErrorRate } from '../lib/analytics';
import { HEALTH_CHECK_CALLS, runHealthChecks } from '../lib/health';
import type { HealthResult } from '../lib/health';
import { metric } from '../lib/metrics';
import { DevInboxMailer } from '../lib/notify';
import type { Mailer } from '../lib/notify';
import { getGateway } from '../payments/gateway';
import { CANCEL_CALLS_PER_SIBLING, cancelSibling, siblingsOfPaid } from '../services/cancel-siblings';
import type { Sibling } from '../services/cancel-siblings';
import { FORFEIT_D1_CALLS, forfeitAdmitted } from '../services/rounds';
import { RECEIPT_CALLS, SETTLE_MAX_CALLS, sendReceipt, settlePayment } from '../services/settle';
import type { SettleOutcome } from '../services/settle';

export type CronJob = { name: string; run: (env: Env, now: Date) => Promise<unknown> };

/** PENDING payments are reconciled once they are this old (webhook probably lost). */
const RECONCILE_MIN_AGE_MS = 2 * 60_000;
/** Upper bound on payments checked per run, whatever the budget. */
const RECONCILE_BATCH = 20;
/** PAID payments whose receipt was not enqueued are re-sent once paid this long ago (inline send had its chance). */
const RECEIPT_RETRY_MIN_AGE_MS = 2 * 60_000;
const RECEIPT_RETRY_BATCH = 5;
/** EXPIRED payments are re-checked at the gateway while expired less than this long (late payers). */
const EXPIRED_RECHECK_WINDOW_MS = 60 * 60_000;
/** …but at most once per this interval each. */
const EXPIRED_RECHECK_INTERVAL_MS = 10 * 60_000;
/** Unused sibling charges of a PAID payment are retried once paid this long ago (the webhook's own cancel had its chance)… */
const CANCEL_RETRY_MIN_AGE_MS = 2 * 60_000;
/** …while paid less than this long ago (bounds retries of a charge the bank keeps refusing), */
const CANCEL_RETRY_WINDOW_MS = 24 * 60 * 60_000;
/** …each at most once per this interval, ≤ this many per run. */
const CANCEL_RETRY_INTERVAL_MS = 10 * 60_000;
const CANCEL_RETRY_BATCH = 3;

type Candidate = { id: string; ref: string; provider_ref: string };
/**
 * Free plan: 50 subrequests per invocation, and we assume every binding call (D1 statement or batch,
 * queue send, service-binding fetch, KV/R2 op, outbound fetch) counts. All cron jobs of one invocation
 * together stay ≤ 45 (5 spare): payments 30 + rounds ROUNDS_CRON_CALL_BUDGET (6) + alerts
 * ALERTS_CRON_CALL_BUDGET (9) = 45.
 */
export const CRON_CALL_LIMIT = 45;
/** The payment jobs keep to 30 so later cron jobs in the same invocation (round advance, alerts) have headroom. */
export const PAYMENT_CRON_CALL_BUDGET = 30;
/** expirePayments makes exactly one call; reconcile gets the rest. */
const RECONCILE_CALL_BUDGET = PAYMENT_CRON_CALL_BUDGET - 1;
/** Worst case per reconciled payment: gateway fetch + one settle attempt. */
const RECONCILE_CALLS_PER_PAYMENT = 1 + SETTLE_MAX_CALLS;
/** The cancel retry leaves at least this much so reconcile can always check one payment (plus its select). */
const RECONCILE_MIN_RESERVE = 1 + RECONCILE_CALLS_PER_PAYMENT;

/** Marks past-due PENDING payments EXPIRED; returns how many. */
export async function expirePayments(env: Env, now: Date): Promise<number> {
  const r = await env.DB.prepare(`UPDATE payments SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at <= ?`)
    .bind(now.toISOString())
    .run();
  const n = r.meta.changes ?? 0;
  if (n > 0) metric(env, 'payment_expired', { label: String(n) });
  return n;
}

export type ReconcileResult = {
  receipts: number;
  checked: number;
  settled: number;
  errors: number;
  calls: number;
  budgetExhausted: boolean;
  /** Unused sibling charges confirmed cancelled at the bank this run. */
  cancelled: number;
};

/**
 * Within a budget of binding calls (estimated worst case, counted as they are made):
 * 1. re-enqueues receipts for PAID payments whose receipt never went out (≤ 5, oldest first);
 * 2. asks the gateway about PENDING payments older than 2 minutes, then about EXPIRED payments that
 *    expired within the last hour and were not checked in the last 10 minutes (oldest first; ≤ 20 in
 *    all, fewer if the budget runs out — the rest wait for the next run), and settles finished charges
 *    through the webhook's settlePayment (EXPIRED + bank FAILED → FAILED, so it drops out).
 *    Payments with an open AMOUNT_MISMATCH alert are skipped (staff must act).
 * 3. cancels at the bank unused sibling charges of applications paid by another payment (see
 *    cancel-siblings): first a retry pass (≤ 3, paid 2 min–24 h ago, each ≤ once per 10 min via
 *    cancel_attempted_at) right after the receipts, then inline for payments this run settled PAID,
 *    from whatever budget is left over. A sibling the bank refuses to cancel (NOT_CANCELLABLE: it was
 *    paid or failed there) is settled right away from spare budget — DUPLICATE + refund alert, or
 *    FAILED — so it leaves both the retry and the EXPIRED re-check.
 * A gateway/settle/cancel error for one payment is logged and skipped, never thrown.
 */
export async function reconcilePayments(
  env: Env,
  now: Date,
  opts: { budget?: number } = {},
): Promise<ReconcileResult> {
  const budget = opts.budget ?? RECONCILE_CALL_BUDGET;
  const out: ReconcileResult = { receipts: 0, checked: 0, settled: 0, errors: 0, calls: 0, budgetExhausted: false, cancelled: 0 };
  const left = () => budget - out.calls;

  // 1. receipts
  const receiptCap = Math.min(RECEIPT_RETRY_BATCH, Math.floor((left() - 1) / RECEIPT_CALLS));
  if (receiptCap > 0) {
    out.calls++;
    const { results } = await env.DB.prepare(
      `SELECT p.id, p.ref, p.amount_satang, a.code, ap.email
       FROM payments p JOIN applications a ON a.id = p.application_id JOIN applicants ap ON ap.id = a.applicant_id
       WHERE p.status = 'PAID' AND p.receipt_sent_at IS NULL AND p.paid_at <= ?
       ORDER BY p.paid_at ASC LIMIT ?`,
    )
      .bind(new Date(now.getTime() - RECEIPT_RETRY_MIN_AGE_MS).toISOString(), receiptCap)
      .all<{ id: string; ref: string; amount_satang: number; code: string; email: string }>();
    for (const r of results) {
      out.calls += RECEIPT_CALLS;
      if (await sendReceipt(env, { paymentId: r.id, ref: r.ref, amountSatang: r.amount_satang, code: r.code, email: r.email })) {
        out.receipts++;
      }
    }
  }

  const gw = getGateway(env);
  /** Asks the bank about one payment and settles a finished charge; null if still open. Counts its calls. */
  const checkAndSettle = async (p: Candidate): Promise<SettleOutcome | null> => {
    out.calls++;
    const charge = await gw.getCharge(p.provider_ref);
    // CANCELLED: we cancelled it (cancelled_at stamp lost); nothing to settle.
    if (charge.status === 'PENDING' || charge.status === 'CANCELLED') return null;
    out.calls += SETTLE_MAX_CALLS;
    const outcome = await settlePayment(env, {
      source: 'reconcile',
      type: charge.status === 'SUCCEEDED' ? 'charge.succeeded' : 'charge.failed',
      paymentRef: p.ref,
      providerRef: p.provider_ref,
      amountSatang: charge.amountSatang,
    });
    if (outcome === 'PAID' || outcome === 'FAILED' || outcome === 'DUPLICATE') out.settled++;
    return outcome;
  };
  const cancelAll = async (siblings: Sibling[]) => {
    for (const s of siblings) {
      out.calls += CANCEL_CALLS_PER_SIBLING;
      const r = await cancelSibling(env.DB, gw, s, now);
      if (r === 'CANCELLED') out.cancelled++;
      else if (r === 'ERROR') out.errors++;
    }
  };

  // 1b. retry cancelling unused sibling charges (the webhook's immediate cancel failed or never ran).
  // select + stamp + 2 per sibling; always leaves room for reconcile to check one payment.
  const cancelCap = Math.min(CANCEL_RETRY_BATCH, Math.floor((left() - 2 - RECONCILE_MIN_RESERVE) / CANCEL_CALLS_PER_SIBLING));
  if (cancelCap > 0) {
    out.calls++;
    const { results: retry } = await env.DB.prepare(
      `SELECT s.id, s.ref, s.provider_ref FROM payments p
       JOIN payments s ON s.application_id = p.application_id AND s.id != p.id
         AND s.status IN ('PENDING','EXPIRED') AND s.provider_ref IS NOT NULL AND s.cancelled_at IS NULL
       WHERE p.status = 'PAID' AND p.paid_at > ? AND p.paid_at <= ?
         AND (s.cancel_attempted_at IS NULL OR s.cancel_attempted_at <= ?)
       ORDER BY p.paid_at ASC, s.created_at ASC LIMIT ?`,
    )
      .bind(
        new Date(now.getTime() - CANCEL_RETRY_WINDOW_MS).toISOString(),
        new Date(now.getTime() - CANCEL_RETRY_MIN_AGE_MS).toISOString(),
        new Date(now.getTime() - CANCEL_RETRY_INTERVAL_MS).toISOString(),
        cancelCap,
      )
      .all<Sibling>();
    if (retry.length > 0) {
      // Stamp before asking: a bank error waits 10 minutes, not one. Own column: never delays the
      // EXPIRED re-check (last_checked_at).
      out.calls++;
      await env.DB.prepare(`UPDATE payments SET cancel_attempted_at = ? WHERE id IN (${retry.map(() => '?').join(',')})`)
        .bind(now.toISOString(), ...retry.map((r) => r.id))
        .run();
      for (const [j, s] of retry.entries()) {
        out.calls += CANCEL_CALLS_PER_SIBLING;
        const r = await cancelSibling(env.DB, gw, s, now);
        if (r === 'CANCELLED') out.cancelled++;
        else if (r === 'ERROR') out.errors++;
        else {
          // NOT_CANCELLABLE: paid or failed at the bank (its webhook may be lost). Settle it now from spare
          // budget (remaining siblings and reconcile's minimum stay reserved); otherwise a later run does.
          const spare = left() - (retry.length - j - 1) * CANCEL_CALLS_PER_SIBLING - RECONCILE_MIN_RESERVE;
          if (spare < RECONCILE_CALLS_PER_PAYMENT) continue;
          try {
            await checkAndSettle(s);
          } catch (err) {
            out.errors++;
            console.error(JSON.stringify({ level: 'error', msg: 'reconcile_failed', paymentId: s.id, errorName: (err as Error).name }));
          }
        }
      }
    }
  }

  // 2. reconcile: PENDING first, then recently-EXPIRED; ≤ 20 gateway calls in all, within budget.
  const mismatchOpen = `NOT EXISTS (
         SELECT 1 FROM alerts al WHERE al.kind = 'AMOUNT_MISMATCH' AND al.resolved_at IS NULL
           AND al.message LIKE '%paymentRef=' || p.ref || ' %'
       )`;

  // 2a. PENDING older than 2 minutes (webhook probably lost).
  const pendingCap = Math.min(RECONCILE_BATCH, Math.floor((left() - 1) / RECONCILE_CALLS_PER_PAYMENT));
  if (pendingCap <= 0) {
    out.budgetExhausted = true;
    return out;
  }
  out.calls++;
  const pending = (
    await env.DB.prepare(
      `SELECT p.id, p.ref, p.provider_ref FROM payments p
       WHERE p.status = 'PENDING' AND p.created_at <= ? AND p.provider_ref IS NOT NULL AND ${mismatchOpen}
       ORDER BY p.created_at ASC LIMIT ?`,
    )
      .bind(new Date(now.getTime() - RECONCILE_MIN_AGE_MS).toISOString(), pendingCap + 1)
      .all<Candidate>()
  ).results;
  // One extra row fetched only to tell "cut short" from "nothing more to do".
  const pendingRows = pending.slice(0, pendingCap);
  let more = pending.length > pendingCap;

  // 2b. EXPIRED within the last hour, not checked in the last 10 minutes (late payment, lost webhook).
  // Reserve the worst case for the PENDING rows above, plus the select + stamp below.
  let expiredRows: Candidate[] = [];
  const expiredCap = more
    ? 0
    : Math.min(
        RECONCILE_BATCH - pendingRows.length,
        Math.floor((left() - pendingRows.length * RECONCILE_CALLS_PER_PAYMENT - 2) / RECONCILE_CALLS_PER_PAYMENT),
      );
  if (expiredCap > 0) {
    out.calls++;
    const expired = (
      await env.DB.prepare(
        `SELECT p.id, p.ref, p.provider_ref FROM payments p
         WHERE p.status = 'EXPIRED' AND p.provider_ref IS NOT NULL AND p.cancelled_at IS NULL
           AND p.expires_at > ? AND p.expires_at <= ?
           AND (p.last_checked_at IS NULL OR p.last_checked_at <= ?)
           AND ${mismatchOpen}
         ORDER BY p.expires_at ASC LIMIT ?`,
      )
        .bind(
          new Date(now.getTime() - EXPIRED_RECHECK_WINDOW_MS).toISOString(),
          now.toISOString(),
          new Date(now.getTime() - EXPIRED_RECHECK_INTERVAL_MS).toISOString(),
          expiredCap + 1,
        )
        .all<Candidate>()
    ).results;
    expiredRows = expired.slice(0, expiredCap);
    more = expired.length > expiredCap;
    if (expiredRows.length > 0) {
      // Stamp before asking, so a bank error also waits 10 minutes rather than retrying every minute.
      out.calls++;
      await env.DB.prepare(
        `UPDATE payments SET last_checked_at = ? WHERE id IN (${expiredRows.map(() => '?').join(',')})`,
      )
        .bind(now.toISOString(), ...expiredRows.map((r) => r.id))
        .run();
    }
  }
  // Report "budget cut this run short" only when the budget (not the 20 cap) was the limit.
  out.budgetExhausted = more && pendingRows.length + expiredRows.length < RECONCILE_BATCH;

  const rows = [...pendingRows, ...expiredRows];
  for (const [i, p] of rows.entries()) {
    out.checked++;
    try {
      const outcome = await checkAndSettle(p);
      if (outcome === 'PAID') {
        // Cancel its unused siblings now, from slack only: the rows still to check keep their worst case.
        const slack = left() - (rows.length - i - 1) * RECONCILE_CALLS_PER_PAYMENT;
        const cap = Math.floor((slack - 1) / CANCEL_CALLS_PER_SIBLING);
        if (cap > 0) {
          out.calls++;
          await cancelAll(await siblingsOfPaid(env.DB, { id: p.id }, cap));
        }
      }
    } catch (err) {
      out.errors++;
      console.error(JSON.stringify({ level: 'error', msg: 'reconcile_failed', paymentId: p.id, errorName: (err as Error).name }));
    }
  }
  return out;
}

/** ADMITTED applications forfeited per cron run: one sendBatch chunk of ≤ 100 emails each. */
const ROUND_FORFEIT_EMAIL_CHUNKS = 4;
const ROUND_FORFEIT_PER_RUN = ROUND_FORFEIT_EMAIL_CHUNKS * 100;
/**
 * autoAdvanceRounds' fixed worst case: 1 select of the due round + one atomic batch (OPEN → REVIEW, or
 * forfeit + close) + ROUND_FORFEIT_EMAIL_CHUNKS queue sendBatch calls = 6.
 */
export const ROUNDS_CRON_CALL_BUDGET = 1 + FORFEIT_D1_CALLS + ROUND_FORFEIT_EMAIL_CHUNKS;

export type AdvanceResult = { roundId: string | null; action: 'NONE' | 'REVIEW' | 'FORFEIT'; forfeited: number; closed: boolean };

/**
 * Time-driven round phases, at most one round per run (only one round is open at a time):
 * - OPEN and now ≥ closes_at → REVIEW (ROUND_ADVANCED audit, actor system).
 * - ANNOUNCED and now ≥ confirm_deadline → forfeitAdmitted (system, emailed), ≤ ROUND_FORFEIT_PER_RUN per
 *   run so the call count stays fixed; the same batch closes the round once no ADMITTED is left (a very
 *   large round finishes over a few minutes).
 * Never REVIEW → ANNOUNCED: announcing stays a staff action. Phase changes are guarded in SQL, so a
 * concurrent staff advance or a second cron run changes nothing twice.
 */
export async function autoAdvanceRounds(
  env: Pick<Env, 'DB' | 'NOTIFY_QUEUE' | 'METRICS' | 'ENVIRONMENT'>,
  now: Date,
): Promise<AdvanceResult> {
  const at = now.toISOString();
  const round = await env.DB.prepare(
    `SELECT id, phase FROM rounds
     WHERE (phase = 'OPEN' AND julianday(closes_at) <= julianday(?))
        OR (phase = 'ANNOUNCED' AND julianday(confirm_deadline) <= julianday(?))
     ORDER BY opens_at ASC LIMIT 1`,
  ).bind(at, at).first<{ id: string; phase: 'OPEN' | 'ANNOUNCED' }>();
  if (!round) return { roundId: null, action: 'NONE', forfeited: 0, closed: false };

  if (round.phase === 'OPEN') {
    await env.DB.batch([
      env.DB.prepare(`UPDATE rounds SET phase = 'REVIEW' WHERE id = ? AND phase = 'OPEN' AND julianday(closes_at) <= julianday(?)`).bind(round.id, at),
      env.DB.prepare(
        `INSERT INTO audit_logs (id, actor, action, entity, entity_id, before, after, created_at)
         SELECT ?, 'system', 'ROUND_ADVANCED', 'round', ?, ?, ?, ? WHERE changes() > 0`,
      ).bind(crypto.randomUUID(), round.id, JSON.stringify({ phase: 'OPEN' }), JSON.stringify({ phase: 'REVIEW' }), new Date().toISOString()),
    ]);
    return { roundId: round.id, action: 'REVIEW', forfeited: 0, closed: false };
  }

  const r = await forfeitAdmitted(env, round.id, { kind: 'system' }, { limit: ROUND_FORFEIT_PER_RUN, closeAt: now });
  // The forfeits are committed; emails that could not be enqueued are only logged there, so surface them.
  if (r.emailsFailed > 0) metric(env, 'email_enqueue_failed', { label: 'autoAdvanceRounds', count: r.emailsFailed });
  return { roundId: round.id, action: 'FORFEIT', forfeited: r.forfeited, closed: r.closed };
}

export type AlertKind = 'ERROR_RATE' | 'HEALTH_CHECK' | 'DEAD_LETTERS';
const ALERT_KIND_COUNT = 3;
/** checkAlerts runs from the every-minute cron only when the minute is a multiple of this. */
export const ALERT_EVERY_MINUTES = 5;
/** A firing condition does not open (or email) a new alert while one of its kind opened less than this ago is open. */
export const ALERT_DEDUPE_MS = 15 * 60_000;
/** Error-rate alert: 5xx / requests above this over the last 5 minutes… */
const ERROR_RATE_THRESHOLD = 0.05;
/** …with at least this many requests. */
const ERROR_RATE_MIN_REQUESTS = 20;
/**
 * checkAlerts' worst case (every condition firing): health probes (D1 + KV + R2) + 1 AE SQL fetch + 1 D1
 * read (new dead letters) + 1 D1 write batch + one dev-inbox insert per alert kind = 9.
 */
export const ALERTS_CRON_CALL_BUDGET = HEALTH_CHECK_CALLS + 1 + 1 + 1 + ALERT_KIND_COUNT;

export type AlertDeps = {
  /** Last-5-minute request / 5xx counts; null = unavailable (error-rate check skipped). Default: AE SQL API. */
  errorRate?: (env: Env, now: Date) => Promise<ErrorRate | null>;
  /** Default: runHealthChecks, the same probes as GET /api/health. */
  health?: (env: Env) => Promise<HealthResult>;
  /** Default: DevInboxMailer (the dev inbox), one send per opened alert. */
  mailer?: Mailer;
};

export type AlertsResult = {
  /** Kinds a new alert was opened (and emailed) for. */
  opened: AlertKind[];
  /** Kinds whose open alerts were resolved because the condition cleared. */
  resolved: AlertKind[];
  /** Kinds still firing but with an alert of that kind opened < 15 minutes ago and still open. */
  deduped: AlertKind[];
  errorRateAvailable: boolean;
};

/**
 * Raises / resolves the monitoring alerts (no PII: messages hold only numbers and check names):
 * - ERROR_RATE: 5xx > 5 % of ≥ 20 requests in the last 5 minutes (skipped, never resolved, while the
 *   trend query is unavailable — e.g. CF_ACCOUNT_ID / CF_AE_TOKEN unset in local dev);
 * - HEALTH_CHECK: the GET /api/health probes (D1, KV, R2) fail;
 * - DEAD_LETTERS: dead_letters rows in (latest DEAD_LETTERS alert, now] (that alert open or not).
 * A firing kind opens an alert unless one of its kind opened within 15 minutes is still open (guarded in
 * SQL, so concurrent runs cannot both open one), resolving its older open alerts in the same batch so at
 * most one per kind is open (a condition lasting longer re-alerts every 15 minutes); each opened alert is emailed to ALERT_EMAIL as
 * `[ALERT] {kind}`. A cleared condition resolves every open alert of its kind (no email). An email that
 * fails is logged and skipped: the alert row (shown on the dashboard) is already committed.
 */
export async function checkAlerts(env: Env, now: Date, deps: AlertDeps = {}): Promise<AlertsResult> {
  const at = now.toISOString();
  const [health, rate] = await Promise.all([
    (deps.health ?? runHealthChecks)(env),
    (deps.errorRate ?? queryErrorRate)(env, now).catch(() => null),
  ]);
  const dl = await env.DB.prepare(
    // Window (latest DEAD_LETTERS alert, now]: alerts are stamped with the scheduled time but dead letters
    // with wall-clock time, so without the upper bound one written just after `now` would count again
    // at every later run.
    `SELECT COUNT(*) AS n FROM dead_letters
     WHERE created_at > COALESCE((SELECT MAX(created_at) FROM alerts WHERE kind = 'DEAD_LETTERS'), '')
       AND created_at <= ?`,
  ).bind(at).first<{ n: number }>();
  const newDeadLetters = Number(dl?.n ?? 0);

  /** kind → message when firing, null when clear, undefined when unknown (leave as is). */
  const state = new Map<AlertKind, string | null>();
  if (rate) {
    const firing = rate.requests >= ERROR_RATE_MIN_REQUESTS && rate.errors / rate.requests > ERROR_RATE_THRESHOLD;
    const pct = rate.requests > 0 ? Math.round((rate.errors / rate.requests) * 1000) / 10 : 0;
    state.set('ERROR_RATE', firing ? `errors=${rate.errors} requests=${rate.requests} rate=${pct}% window=5m` : null);
  }
  const failing = Object.entries(health.checks).filter(([, ok]) => !ok).map(([k]) => k);
  state.set('HEALTH_CHECK', health.ok ? null : `failing=${failing.join(',') || 'unknown'}`);
  state.set('DEAD_LETTERS', newDeadLetters > 0 ? `new=${newDeadLetters}` : null);

  const out: AlertsResult = { opened: [], resolved: [], deduped: [], errorRateAvailable: rate !== null };
  const dedupeSince = new Date(now.getTime() - ALERT_DEDUPE_MS).toISOString();
  const entries = [...state.entries()];
  // Per kind: clear → resolve every open row. Firing → unless one opened < 15 min ago is still open
  // (same guard on both statements; one batch is one transaction), resolve the older open rows and
  // open a new one, so at most one alert per kind is ever open.
  const recentOpen = `EXISTS (SELECT 1 FROM alerts WHERE kind = ? AND resolved_at IS NULL AND created_at > ?)`;
  const stmts: D1PreparedStatement[] = [];
  /** Index in `stmts` of the statement whose changes say what happened to each kind. */
  const decisive: number[] = [];
  for (const [kind, message] of entries) {
    if (message === null) {
      decisive.push(stmts.push(env.DB.prepare(`UPDATE alerts SET resolved_at = ? WHERE kind = ? AND resolved_at IS NULL`).bind(at, kind)) - 1);
      continue;
    }
    stmts.push(
      env.DB.prepare(`UPDATE alerts SET resolved_at = ? WHERE kind = ? AND resolved_at IS NULL AND NOT ${recentOpen}`)
        .bind(at, kind, kind, dedupeSince),
    );
    decisive.push(
      stmts.push(
        env.DB.prepare(`INSERT INTO alerts (id, kind, message, created_at) SELECT ?, ?, ?, ? WHERE NOT ${recentOpen}`)
          .bind(crypto.randomUUID(), kind, message, at, kind, dedupeSince),
      ) - 1,
    );
  }
  const results = await env.DB.batch(stmts);
  const opened: [AlertKind, string][] = [];
  for (const [i, [kind, message]] of entries.entries()) {
    const changed = (results[decisive[i]!]?.meta.changes ?? 0) > 0;
    if (message === null) {
      if (changed) out.resolved.push(kind);
    } else if (changed) {
      out.opened.push(kind);
      opened.push([kind, message]);
    } else {
      out.deduped.push(kind);
    }
  }

  const mailer = deps.mailer ?? new DevInboxMailer(env.DB);
  for (const [kind, message] of opened) {
    if (!env.ALERT_EMAIL) break;
    try {
      await mailer.send({ to: env.ALERT_EMAIL, subject: `[ALERT] ${kind}`, text: `kind: ${kind}\n${message}\ntime: ${at}\n` });
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', msg: 'alert_email_failed', kind, errorName: (err as Error).name }));
    }
  }
  return out;
}

/** Run in order every minute. */
export const jobs: CronJob[] = [
  { name: 'expirePayments', run: expirePayments },
  { name: 'reconcilePayments', run: (env, now) => reconcilePayments(env, now) },
  { name: 'autoAdvanceRounds', run: autoAdvanceRounds },
  {
    name: 'checkAlerts',
    run: async (env, now) => (now.getUTCMinutes() % ALERT_EVERY_MINUTES === 0 ? checkAlerts(env, now) : null),
  },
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
