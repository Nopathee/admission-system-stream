import { Hono } from 'hono';
import type { ApplicationStatus } from '@adm/shared';
import type { AppEnv } from '../../env';
import { ApiError } from '../../lib/errors';
import { queryTrends } from '../../lib/analytics';

/** Every status, zero-filled (a Record literal so a new status fails to compile until listed). */
const ZERO_BY_STATUS: Record<ApplicationStatus, number> = {
  DRAFT: 0, PENDING_PAYMENT: 0, PAID: 0, UNDER_REVIEW: 0, RETURNED: 0,
  VERIFIED: 0, ADMITTED: 0, REJECTED: 0, CONFIRMED: 0, FORFEITED: 0,
};
const PAYMENT_STATUSES = ['PENDING', 'PAID', 'EXPIRED', 'FAILED', 'DUPLICATE'] as const;
/** Open alerts returned, newest first. */
const OPEN_ALERTS_LIMIT = 100;

export type Alert = { id: string; kind: string; message: string; createdAt: string; resolvedAt: string | null };

/** Mounted under /api/admin (staffAuth('reviewer'): reviewer and admin). */
export const adminDashboardRoutes = new Hono<AppEnv>();

/**
 * Live counts from D1 in one batch. Revenue = PAID payments only (DUPLICATE money is refunded), every
 * program listed (0 when none), in program id order. Counts cover all rounds.
 */
adminDashboardRoutes.get('/dashboard/live', async (c) => {
  const db = c.env.DB;
  const [byStatus, revenue, payments, dead, open] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT status, COUNT(*) AS n FROM applications GROUP BY status`),
    db.prepare(
      `SELECT pr.id AS programId, pr.name AS name, COALESCE(SUM(p.amount_satang), 0) AS satang
       FROM programs pr
       LEFT JOIN applications a ON a.program_id = pr.id
       LEFT JOIN payments p ON p.application_id = a.id AND p.status = 'PAID'
       GROUP BY pr.id, pr.name ORDER BY pr.id`,
    ),
    db.prepare(`SELECT status, COUNT(*) AS n FROM payments GROUP BY status`),
    db.prepare(`SELECT COUNT(*) AS n FROM dead_letters`),
    db.prepare(
      `SELECT id, kind, message, created_at AS createdAt, resolved_at AS resolvedAt FROM alerts
       WHERE resolved_at IS NULL ORDER BY created_at DESC, id DESC LIMIT ?`,
    ).bind(OPEN_ALERTS_LIMIT),
  ]);

  const statusCounts = { ...ZERO_BY_STATUS };
  for (const r of byStatus!.results) {
    const s = String(r.status);
    if (s in statusCounts) statusCounts[s as ApplicationStatus] = Number(r.n);
  }
  const paymentCounts = Object.fromEntries(PAYMENT_STATUSES.map((s) => [s.toLowerCase(), 0])) as Record<Lowercase<(typeof PAYMENT_STATUSES)[number]>, number>;
  for (const r of payments!.results) {
    const k = String(r.status).toLowerCase();
    if (k in paymentCounts) paymentCounts[k as keyof typeof paymentCounts] = Number(r.n);
  }
  return c.json({
    byStatus: statusCounts,
    revenueByProgram: revenue!.results.map((r) => ({ programId: String(r.programId), name: String(r.name), satang: Number(r.satang) })),
    payments: paymentCounts,
    deadLetters: Number(dead!.results[0]?.n ?? 0),
    openAlerts: open!.results as Alert[],
  });
});

/** `?minutes=` (default 60): an integer 5–1440, else 400. AE unavailable or failing → 200 {available:false}. */
adminDashboardRoutes.get('/dashboard/trends', async (c) => {
  const raw = c.req.query('minutes');
  const minutes = raw === undefined || raw === '' ? 60 : /^\d{1,4}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) throw new ApiError(400, 'VALIDATION_FAILED');
  return c.json(await queryTrends(c.env, minutes));
});
