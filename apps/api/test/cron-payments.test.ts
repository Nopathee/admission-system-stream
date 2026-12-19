import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import './helpers';
import worker from '../src/index';
import { expirePayments, reconcilePayments, runScheduled, jobs } from '../src/cron/index';
import { captureEnv } from './auth-helpers';
import { all, q, resetPaymentData, seedApp, seedPayment } from './settle-helpers';
import type { Env } from '../src/env';

type Charge = { status: 'PENDING' | 'SUCCEEDED' | 'FAILED'; amountSatang: number };

/** MOCK_BANK stub answering GET /charges/:ref from a map; unknown refs → 500. */
function bankWith(charges: Record<string, Charge | 'throw'>) {
  const calls: string[] = [];
  const fetcher = {
    async fetch(req: Request): Promise<Response> {
      const ref = decodeURIComponent(new URL(req.url).pathname.replace('/charges/', ''));
      calls.push(ref);
      const c = charges[ref];
      if (c === 'throw') throw new Error('network');
      if (!c) return new Response('nope', { status: 500 });
      return Response.json({ providerRef: ref, ...c });
    },
  } as unknown as Fetcher;
  return { calls, fetcher };
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const status = async (id: string) => (await q<{ status: string }>('SELECT status FROM payments WHERE id = ?', id))!.status;

describe('payment cron', () => {
  beforeEach(resetPaymentData);

  it('expirePayments marks past-due PENDING as EXPIRED and leaves others alone', async () => {
    const { appId } = await seedApp();
    const { appId: app2 } = await seedApp();
    const due = await seedPayment(appId, { expiresAt: ago(1000) });
    const live = await seedPayment(app2, { expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const { appId: app3 } = await seedApp('UNDER_REVIEW');
    const paid = await seedPayment(app3, { status: 'PAID', expiresAt: ago(1000) });
    const n = await expirePayments(env as unknown as Env, new Date());
    expect(n).toBe(1);
    expect(await status(due.id)).toBe('EXPIRED');
    expect(await status(live.id)).toBe('PENDING');
    expect(await status(paid.id)).toBe('PAID');
  });

  it('reconcilePayments settles a PENDING payment whose charge SUCCEEDED (webhook lost) through settlePayment', async () => {
    const { env: base, sent } = captureEnv();
    const { appId } = await seedApp();
    const p = await seedPayment(appId, { createdAt: ago(3 * 60_000) });
    const bank = bankWith({ [p.providerRef]: { status: 'SUCCEEDED', amountSatang: 123456 } });
    const r = await reconcilePayments({ ...base, MOCK_BANK: bank.fetcher }, new Date());
    expect(r).toMatchObject({ checked: 1, settled: 1 });
    expect(await status(p.id)).toBe('PAID');
    expect((await q<{ status: string }>('SELECT status FROM applications WHERE id = ?', appId))!.status).toBe('UNDER_REVIEW');
    expect(await all('SELECT action FROM audit_logs WHERE entity_id = ?', appId)).toHaveLength(2);
    expect(sent).toHaveLength(1);
  });

  it('reconcile: FAILED charge → payment FAILED; PENDING charge untouched; young payments not checked', async () => {
    const { appId: a1 } = await seedApp();
    const { appId: a2 } = await seedApp();
    const { appId: a3 } = await seedApp();
    const failed = await seedPayment(a1, { createdAt: ago(5 * 60_000) });
    const pending = await seedPayment(a2, { createdAt: ago(5 * 60_000) });
    const young = await seedPayment(a3, { createdAt: ago(30_000) });
    const bank = bankWith({
      [failed.providerRef]: { status: 'FAILED', amountSatang: 123456 },
      [pending.providerRef]: { status: 'PENDING', amountSatang: 123456 },
      [young.providerRef]: { status: 'SUCCEEDED', amountSatang: 123456 },
    });
    await reconcilePayments({ ...(env as unknown as Env), MOCK_BANK: bank.fetcher }, new Date());
    expect(await status(failed.id)).toBe('FAILED');
    expect(await status(pending.id)).toBe('PENDING');
    expect(await status(young.id)).toBe('PENDING');
    expect(bank.calls).not.toContain(young.providerRef);
  });

  it('reconcile checks at most 20, oldest first, and a gateway error is skipped, not thrown', async () => {
    const charges: Record<string, Charge | 'throw'> = {};
    const seeded: { providerRef: string; createdAt: string }[] = [];
    for (let i = 0; i < 22; i++) {
      const { appId } = await seedApp();
      const createdAt = ago((30 - i) * 60_000);
      const p = await seedPayment(appId, { createdAt });
      charges[p.providerRef] = i === 0 ? 'throw' : { status: 'SUCCEEDED', amountSatang: 123456 };
      seeded.push({ providerRef: p.providerRef, createdAt });
    }
    const { env: base } = captureEnv();
    const bank = bankWith(charges);
    const r = await reconcilePayments({ ...base, MOCK_BANK: bank.fetcher }, new Date());
    expect(bank.calls).toEqual(seeded.slice(0, 20).map((s) => s.providerRef));
    expect(r).toMatchObject({ checked: 20, settled: 19, errors: 1 });
    expect((await q<{ n: number }>("SELECT COUNT(*) n FROM payments WHERE status = 'PENDING'"))!.n).toBe(3);
  });

  it('runScheduled runs expire then reconcile; jobs are a list; scheduled() wires it via waitUntil', async () => {
    expect(jobs.map((j) => j.name)).toEqual(['expirePayments', 'reconcilePayments']);
    const { appId } = await seedApp();
    // past due AND old: expire runs first, so reconcile must not see it
    const p = await seedPayment(appId, { createdAt: ago(20 * 60_000), expiresAt: ago(1000) });
    const bank = bankWith({ [p.providerRef]: { status: 'SUCCEEDED', amountSatang: 123456 } });
    await runScheduled(createScheduledController({ scheduledTime: Date.now(), cron: '* * * * *' }), { ...(env as unknown as Env), MOCK_BANK: bank.fetcher });
    expect(await status(p.id)).toBe('EXPIRED');
    expect(bank.calls).toHaveLength(0);

    const { appId: a2 } = await seedApp();
    const due = await seedPayment(a2, { expiresAt: ago(1000) });
    const ctx = createExecutionContext();
    await worker.scheduled!(createScheduledController({ scheduledTime: Date.now(), cron: '* * * * *' }), env as unknown as Env, ctx);
    await waitOnExecutionContext(ctx);
    expect(await status(due.id)).toBe('EXPIRED');
  });

  it('a throwing job does not stop the later jobs', async () => {
    const { appId } = await seedApp();
    const p = await seedPayment(appId, { createdAt: ago(5 * 60_000) });
    const bank = bankWith({ [p.providerRef]: { status: 'SUCCEEDED', amountSatang: 123456 } });
    const brokenFirst = {
      ...(env as unknown as Env),
      MOCK_BANK: bank.fetcher,
      DB: new Proxy(env.DB, {
        get(t, k) {
          if (k === 'prepare') {
            return (sql: string) => {
              if (/SET status = 'EXPIRED'/.test(sql)) throw new Error('boom');
              return t.prepare(sql);
            };
          }
          const v = Reflect.get(t, k);
          return typeof v === 'function' ? v.bind(t) : v;
        },
      }),
    } as Env;
    await expect(runScheduled(createScheduledController({ scheduledTime: Date.now(), cron: '* * * * *' }), brokenFirst)).resolves.toBeUndefined();
    expect(await status(p.id)).toBe('PAID');
  });
});
