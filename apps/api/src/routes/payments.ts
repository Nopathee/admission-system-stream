import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { and, desc, eq } from 'drizzle-orm';
import type { AppEnv } from '../env';
import { payments, programs, rounds } from '../db/schema';
import { ApiError } from '../lib/errors';
import { randomCode } from '../lib/crypto';
import { uniqueViolationColumns } from '../lib/db-errors';
import { metric } from '../lib/metrics';
import { applicantAuth } from '../middleware/applicant-auth';
import { ownedApplication } from '../services/applications';
import { getGateway } from '../payments/gateway';

export const paymentRoutes = new Hono<AppEnv>();
paymentRoutes.use('/applications/:id/payments', applicantAuth);
paymentRoutes.use('/applications/:id/payments/*', applicantAuth);

type PaymentRow = typeof payments.$inferSelect;

/** An existing PENDING QR is reused only if more than this remains before it expires. */
const REUSE_MIN_REMAINING_MS = 30_000;

function createdView(p: PaymentRow) {
  return { paymentId: p.id, qrPayload: p.qrPayload, amountSatang: p.amountSatang, expiresAt: p.expiresAt, status: p.status };
}

paymentRoutes.post('/applications/:id/payments', async (c) => {
  const row = await ownedApplication(c.env, c.req.param('id'), c.get('applicant').id);
  if (row.status !== 'PENDING_PAYMENT') throw new ApiError(409, 'NOT_PAYABLE');

  const db = drizzle(c.env.DB);
  const [round] = await db.select().from(rounds).where(eq(rounds.id, row.roundId)).limit(1);
  if (!round || round.phase !== 'OPEN') throw new ApiError(409, 'ROUND_CLOSED');

  const nowIso = new Date().toISOString();
  const [pending] = await db
    .select()
    .from(payments)
    .where(and(eq(payments.applicationId, row.id), eq(payments.status, 'PENDING')))
    .limit(1);
  if (pending) {
    // Reuse only if the applicant still has a usable window (> 30 s) to scan and pay.
    if (Date.parse(pending.expiresAt) - Date.now() > REUSE_MIN_REMAINING_MS) return c.json(createdView(pending));
    // Lapsed or about to: expire it so the one-PENDING-per-application index frees up.
    await db.update(payments).set({ status: 'EXPIRED' }).where(and(eq(payments.id, pending.id), eq(payments.status, 'PENDING')));
  }

  const [program] = await db.select({ fee: programs.feeSatang }).from(programs).where(eq(programs.id, row.programId)).limit(1);
  if (!program) throw new ApiError(500, 'INTERNAL');

  const ttl = Number(c.env.PAYMENT_TTL_MINUTES);
  const ttlMin = Number.isFinite(ttl) && ttl > 0 ? ttl : 15;
  const ref = randomCode('P', 11);
  const expiresAt = new Date(Date.now() + ttlMin * 60_000).toISOString();

  // Charge first; the row is inserted only after the gateway accepted, so a failure leaves nothing behind.
  const charge = await getGateway(c.env).createCharge({
    paymentRef: ref,
    applicationCode: row.code,
    amountSatang: program.fee,
    expiresAt,
  });

  // Race: a settle may land while createCharge is in flight (another QR of this application got paid).
  // Then this row is inserted PENDING after settle's batch expired the siblings, so it is not expired
  // and the webhook's immediate cancel did not see it. The payment cron's cancel retry still cancels it
  // (PENDING siblings of a PAID payment are included), and if it is paid first, settle marks it
  // DUPLICATE with a refund alert — the money is never lost.
  const created: PaymentRow = {
    id: crypto.randomUUID(),
    ref,
    applicationId: row.id,
    amountSatang: program.fee,
    status: 'PENDING',
    providerRef: charge.providerRef,
    qrPayload: charge.qrPayload,
    expiresAt,
    paidAt: null,
    receiptSentAt: null,
    lastCheckedAt: null,
    cancelledAt: null,
    cancelAttemptedAt: null,
    createdAt: nowIso,
  };
  try {
    await db.insert(payments).values(created);
  } catch (e) {
    // Lost a concurrent-create race against the one-PENDING index: return the winner's payment.
    if (uniqueViolationColumns(e)?.includes('application_id')) {
      const [winner] = await db
        .select()
        .from(payments)
        .where(and(eq(payments.applicationId, row.id), eq(payments.status, 'PENDING')))
        .orderBy(desc(payments.createdAt))
        .limit(1);
      if (winner) return c.json(createdView(winner));
    }
    throw e;
  }
  metric(c.env, 'payment_created', { route: '/applications/:id/payments' });
  return c.json(createdView(created), 201);
});

paymentRoutes.get('/applications/:id/payments/latest', async (c) => {
  const row = await ownedApplication(c.env, c.req.param('id'), c.get('applicant').id);
  const [p] = await drizzle(c.env.DB)
    .select()
    .from(payments)
    .where(eq(payments.applicationId, row.id))
    .orderBy(desc(payments.createdAt))
    .limit(1);
  if (!p) throw new ApiError(404, 'NOT_FOUND');
  return c.json({ status: p.status, expiresAt: p.expiresAt, amountSatang: p.amountSatang });
});
