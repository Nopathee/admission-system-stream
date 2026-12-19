import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import './helpers';
import type { Env } from '../src/env';
import { ADMIN } from './auth-helpers';
import { fetchApp } from './auth-helpers';
import { REVIEWER, resetStaffData, seedApplication, staffFetch } from './staff-helpers';
import type { Json } from './staff-helpers';

const base = env as unknown as Env;
/** Env with the Analytics Engine SQL API configured (the test default leaves CF_ACCOUNT_ID empty). */
const aeEnv: Env = { ...base, CF_ACCOUNT_ID: 'acct-test', CF_AE_TOKEN: 'test-ae-token', AE_DATASET: 'admission_metrics_test' };

let paySeq = 0;
async function seedPayment(appId: string, status: string, amount: number): Promise<void> {
  paySeq++;
  const now = new Date().toISOString();
  await env.DB.prepare(
    `INSERT INTO payments (id, ref, application_id, amount_satang, status, expires_at, created_at, paid_at) VALUES (?,?,?,?,?,?,?,?)`,
  )
    .bind(crypto.randomUUID(), `REF${String(paySeq).padStart(6, '0')}`, appId, amount, status, now, now, status === 'PAID' || status === 'DUPLICATE' ? now : null)
    .run();
}

describe('GET /api/admin/dashboard/live', () => {
  beforeEach(async () => {
    await resetStaffData({ phase: 'OPEN' });
    await env.DB.prepare('DELETE FROM dead_letters').run();
    await env.DB.prepare(`INSERT INTO programs (id, faculty, name, fee_satang, seats, active) VALUES ('prog-math','วิทยาศาสตร์','คณิตศาสตร์',30000,10,1)`).run();
  });

  it('needs a staff Access JWT', async () => {
    const res = await fetchApp(base, '/api/admin/dashboard/live', { headers: { origin: ADMIN } });
    expect(res.status).toBe(401);
  });

  it('counts match the seeded rows', async () => {
    const a1 = await seedApplication('UNDER_REVIEW');
    const a2 = await seedApplication('UNDER_REVIEW');
    const a3 = await seedApplication('PENDING_PAYMENT');
    const a4 = await seedApplication('PENDING_PAYMENT');
    await seedApplication('DRAFT');
    await env.DB.prepare(`UPDATE applications SET program_id = 'prog-math' WHERE id = ?`).bind(a2.appId).run();

    await seedPayment(a1.appId, 'PAID', 50000);
    await seedPayment(a1.appId, 'DUPLICATE', 50000); // must be refunded: not revenue
    await seedPayment(a2.appId, 'PAID', 30000);
    await seedPayment(a3.appId, 'PENDING', 50000);
    await seedPayment(a3.appId, 'EXPIRED', 50000);
    await seedPayment(a4.appId, 'FAILED', 50000);

    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO dead_letters (id, queue, payload, created_at) VALUES ('d1','q','{}',?), ('d2','q','{}',?)`).bind(now, now),
      env.DB.prepare(
        `INSERT INTO alerts (id, kind, message, created_at, resolved_at) VALUES
           ('al1','ERROR_RATE','errors=5 requests=40','2026-12-20T00:00:00.000Z',NULL),
           ('al2','HEALTH_CHECK','failing=kv','2026-12-20T00:05:00.000Z',NULL),
           ('al3','DEAD_LETTERS','new=1','2026-12-19T00:00:00.000Z','2026-12-19T01:00:00.000Z')`,
      ),
    ]);

    const res = await staffFetch(base, REVIEWER, 'GET', '/api/admin/dashboard/live');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Json;
    expect(body.byStatus).toEqual({
      DRAFT: 1, PENDING_PAYMENT: 2, PAID: 0, UNDER_REVIEW: 2, RETURNED: 0,
      VERIFIED: 0, ADMITTED: 0, REJECTED: 0, CONFIRMED: 0, FORFEITED: 0,
    });
    expect(body.revenueByProgram).toEqual([
      { programId: 'prog-cs', name: 'วิทยาการคอมพิวเตอร์', satang: 50000 },
      { programId: 'prog-math', name: 'คณิตศาสตร์', satang: 30000 },
    ]);
    expect(body.payments).toEqual({ pending: 1, paid: 2, expired: 1, failed: 1, duplicate: 1 });
    expect(body.deadLetters).toBe(2);
    expect(body.openAlerts).toEqual([
      { id: 'al2', kind: 'HEALTH_CHECK', message: 'failing=kv', createdAt: '2026-12-20T00:05:00.000Z', resolvedAt: null },
      { id: 'al1', kind: 'ERROR_RATE', message: 'errors=5 requests=40', createdAt: '2026-12-20T00:00:00.000Z', resolvedAt: null },
    ]);
  });
});

describe('GET /api/admin/dashboard/trends', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('AE response → per-5-min buckets (empty ones zero-filled) and funnel counts (bearer CF_AE_TOKEN, account URL)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T10:07:00.000Z'));
    const seen: { url: string; auth: string | null; sql: string }[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input as RequestInfo, init);
      const sql = await req.text();
      seen.push({ url: req.url, auth: req.headers.get('authorization'), sql });
      if (sql.includes("index1 = 'request'")) {
        return Response.json({
          meta: [],
          data: [
            { t: '2026-12-20 10:00:00', requests: '40', errors: '2', p95Ms: 120.5 },
            { t: '2026-12-20 10:05:00', requests: 10, errors: 0, p95Ms: '80' },
          ],
          rows: 2,
        });
      }
      return Response.json({ meta: [], data: [{ event: 'otp_requested', n: '12' }, { event: 'payment_paid', n: 3 }], rows: 2 });
    });

    const res = await staffFetch(aeEnv, REVIEWER, 'GET', '/api/admin/dashboard/trends?minutes=15');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Json;
    expect(body).toEqual({
      available: true,
      minutes: 15,
      buckets: [
        { t: '2026-12-20T09:50:00.000Z', requests: 0, errors: 0, p95Ms: 0 },
        { t: '2026-12-20T09:55:00.000Z', requests: 0, errors: 0, p95Ms: 0 },
        { t: '2026-12-20T10:00:00.000Z', requests: 40, errors: 2, p95Ms: 120.5 },
        { t: '2026-12-20T10:05:00.000Z', requests: 10, errors: 0, p95Ms: 80 },
      ],
      funnel: { otp_requested: 12, application_submitted: 0, payment_paid: 3 },
    });
    expect(seen).toHaveLength(2);
    for (const s of seen) {
      expect(s.url).toBe('https://api.cloudflare.com/client/v4/accounts/acct-test/analytics_engine/sql');
      expect(s.auth).toBe('Bearer test-ae-token');
      expect(s.sql).toContain('admission_metrics_test');
      expect(s.sql).toContain("INTERVAL '15' MINUTE");
    }
  });

  it('AE 500 → 200 {available:false}', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('boom', { status: 500 }));
    const res = await staffFetch(aeEnv, REVIEWER, 'GET', '/api/admin/dashboard/trends');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ available: false });
  });

  it('AE not configured (no CF_ACCOUNT_ID / CF_AE_TOKEN) → {available:false} without any fetch', async () => {
    const f = vi.spyOn(globalThis, 'fetch');
    const res = await staffFetch({ ...aeEnv, CF_ACCOUNT_ID: '', CF_AE_TOKEN: undefined }, REVIEWER, 'GET', '/api/admin/dashboard/trends');
    expect(await res.json()).toEqual({ available: false });
    expect(f).not.toHaveBeenCalled();
  });

  it('minutes must be an integer 5–1440 → else 400 VALIDATION_FAILED', async () => {
    for (const m of ['0', '4', '1441', 'abc', '60;DROP']) {
      const res = await staffFetch(aeEnv, REVIEWER, 'GET', `/api/admin/dashboard/trends?minutes=${encodeURIComponent(m)}`);
      expect(res.status).toBe(400);
    }
  });
});
