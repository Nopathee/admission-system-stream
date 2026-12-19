import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, createScheduledController, waitOnExecutionContext } from 'cloudflare:test';
import './helpers';
import worker from '../src/index';
import { expirePayments, reconcilePayments, runScheduled, jobs, PAYMENT_CRON_CALL_BUDGET } from '../src/cron/index';
import { captureEnv } from './auth-helpers';
import { event, sendHook } from './settle-helpers';
import type { EmailMessage } from '../src/env';
import { all, cancelledAt, q, resetPaymentData, seedApp, seedPayment, stubBank } from './settle-helpers';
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
    const r = await reconcilePayments({ ...base, MOCK_BANK: bank.fetcher }, new Date(), { budget: 1000 });
    expect(bank.calls).toEqual(seeded.slice(0, 20).map((s) => s.providerRef));
    expect(r).toMatchObject({ checked: 20, settled: 19, errors: 1 });
    expect((await q<{ n: number }>("SELECT COUNT(*) n FROM payments WHERE status = 'PENDING'"))!.n).toBe(3);
  });

  it('runScheduled runs expire then reconcile; jobs are a list; scheduled() wires it via waitUntil', async () => {
    expect(jobs.map((j) => j.name).slice(0, 2)).toEqual(['expirePayments', 'reconcilePayments']);
    const { appId } = await seedApp();
    // past due AND old: expire runs first, then reconcile sees it as recently EXPIRED (stamped) and checks it
    const p = await seedPayment(appId, { createdAt: ago(20 * 60_000), expiresAt: ago(1000) });
    const bank = bankWith({ [p.providerRef]: { status: 'PENDING', amountSatang: 123456 } });
    await runScheduled(createScheduledController({ scheduledTime: Date.now(), cron: '* * * * *' }), { ...(env as unknown as Env), MOCK_BANK: bank.fetcher });
    expect(await status(p.id)).toBe('EXPIRED');
    expect(bank.calls).toEqual([p.providerRef]);
    expect((await q<{ last_checked_at: string | null }>('SELECT last_checked_at FROM payments WHERE id = ?', p.id))!.last_checked_at).toBeTruthy();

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
              if (/SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at/.test(sql)) throw new Error('boom'); // expirePayments only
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

  it('stops at the call budget (≤ 30 incl. expire) and leaves the rest PENDING for the next run', async () => {
    const charges: Record<string, Charge> = {};
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const { appId } = await seedApp();
      const p = await seedPayment(appId, { createdAt: ago((30 - i) * 60_000) });
      charges[p.providerRef] = { status: 'SUCCEEDED', amountSatang: 123456 };
      ids.push(p.id);
    }
    const { env: base } = captureEnv();
    const bank = bankWith(charges);
    const e = { ...base, MOCK_BANK: bank.fetcher };
    const r1 = await reconcilePayments(e, new Date());
    expect(r1.budgetExhausted).toBe(true);
    expect(r1.calls).toBeLessThanOrEqual(PAYMENT_CRON_CALL_BUDGET - 1);
    expect(r1.settled).toBeGreaterThan(0);
    expect(r1.settled).toBeLessThan(10);
    const pendingAfter1 = (await q<{ n: number }>("SELECT COUNT(*) n FROM payments WHERE status = 'PENDING'"))!.n;
    expect(pendingAfter1).toBe(10 - r1.settled);
    // oldest first
    for (const id of ids.slice(0, r1.settled)) expect(await status(id)).toBe('PAID');
    const r2 = await reconcilePayments(e, new Date());
    expect(r2.settled).toBe(r1.settled);
    expect((await q<{ n: number }>("SELECT COUNT(*) n FROM payments WHERE status = 'PENDING'"))!.n).toBe(pendingAfter1 - r2.settled);
  });

  it('a receipt whose enqueue failed is re-sent by the cron later, exactly once', async () => {
    const { appId, code, email } = await seedApp();
    const p = await seedPayment(appId);
    const brokenQueue = { async send() { throw new Error('queue down'); } } as unknown as Queue<EmailMessage>;
    const res = await sendHook({ ...(env as unknown as Env), NOTIFY_QUEUE: brokenQueue }, event(p));
    expect(((await res.json()) as { outcome: string }).outcome).toBe('PAID');
    expect((await q<{ receipt_sent_at: string | null }>('SELECT receipt_sent_at FROM payments WHERE id = ?', p.id))!.receipt_sent_at).toBeNull();

    const { env: base, sent } = captureEnv();
    // too fresh: the inline send may still be in flight
    await reconcilePayments(base, new Date());
    expect(sent).toHaveLength(0);
    const later = new Date(Date.now() + 3 * 60_000);
    const r = await reconcilePayments(base, later);
    expect(r.receipts).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(email);
    expect(sent[0]!.subject).toBe(`ใบเสร็จค่าสมัคร ${code}`);
    expect((await q<{ receipt_sent_at: string | null }>('SELECT receipt_sent_at FROM payments WHERE id = ?', p.id))!.receipt_sent_at).toBeTruthy();
    await reconcilePayments(base, later);
    expect(sent).toHaveLength(1);
  });

  it('an inline receipt stamps receipt_sent_at so the cron never re-sends it', async () => {
    const { env: base, sent } = captureEnv();
    const { appId } = await seedApp();
    const p = await seedPayment(appId);
    await sendHook(base, event(p));
    expect(sent).toHaveLength(1);
    expect((await q<{ receipt_sent_at: string | null }>('SELECT receipt_sent_at FROM payments WHERE id = ?', p.id))!.receipt_sent_at).toBeTruthy();
    await reconcilePayments(base, new Date(Date.now() + 3 * 60_000));
    expect(sent).toHaveLength(1);
  });

  it('AMOUNT_MISMATCH is not counted as settled, and the payment is not re-fetched while its alert is open', async () => {
    const { appId } = await seedApp();
    const p = await seedPayment(appId, { createdAt: ago(5 * 60_000) });
    const bank = bankWith({ [p.providerRef]: { status: 'SUCCEEDED', amountSatang: 100 } });
    const e = { ...(env as unknown as Env), MOCK_BANK: bank.fetcher };
    const r1 = await reconcilePayments(e, new Date());
    expect(r1).toMatchObject({ checked: 1, settled: 0 });
    expect(await status(p.id)).toBe('PENDING');
    expect(await all("SELECT * FROM alerts WHERE kind = 'AMOUNT_MISMATCH'")).toHaveLength(1);
    const r2 = await reconcilePayments(e, new Date());
    expect(r2.checked).toBe(0);
    expect(bank.calls).toHaveLength(1);
    // once staff resolve the alert it is looked at again
    await env.DB.prepare("UPDATE alerts SET resolved_at = ? WHERE kind = 'AMOUNT_MISMATCH'").bind(new Date().toISOString()).run();
    expect((await reconcilePayments(e, new Date())).checked).toBe(1);
  });

  describe('recently EXPIRED payments (late payer, lost webhook)', () => {
    const checkedAt = async (id: string) =>
      (await q<{ last_checked_at: string | null }>('SELECT last_checked_at FROM payments WHERE id = ?', id))!.last_checked_at;

    it('expired 30 min ago + bank SUCCEEDED → PAID, application UNDER_REVIEW, receipt sent', async () => {
      const { env: base, sent } = captureEnv();
      const { appId, code } = await seedApp();
      const p = await seedPayment(appId, { status: 'EXPIRED', createdAt: ago(45 * 60_000), expiresAt: ago(30 * 60_000) });
      const bank = bankWith({ [p.providerRef]: { status: 'SUCCEEDED', amountSatang: 123456 } });
      const r = await reconcilePayments({ ...base, MOCK_BANK: bank.fetcher }, new Date());
      expect(r).toMatchObject({ checked: 1, settled: 1 });
      expect(await status(p.id)).toBe('PAID');
      expect((await q<{ status: string }>('SELECT status FROM applications WHERE id = ?', appId))!.status).toBe('UNDER_REVIEW');
      expect(sent).toHaveLength(1);
      expect(sent[0]!.subject).toBe(`ใบเสร็จค่าสมัคร ${code}`);
    });

    it('expired 30 min ago but the application was already paid → DUPLICATE + alert', async () => {
      const { appId } = await seedApp('UNDER_REVIEW');
      const p = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(30 * 60_000) });
      const bank = bankWith({ [p.providerRef]: { status: 'SUCCEEDED', amountSatang: 123456 } });
      await reconcilePayments({ ...(env as unknown as Env), MOCK_BANK: bank.fetcher }, new Date());
      expect(await status(p.id)).toBe('DUPLICATE');
      expect(await all("SELECT * FROM alerts WHERE kind = 'DUPLICATE_PAYMENT'")).toHaveLength(1);
    });

    it('expired 2 h ago → not checked', async () => {
      const { appId } = await seedApp();
      const p = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(2 * 60 * 60_000) });
      const bank = bankWith({ [p.providerRef]: { status: 'SUCCEEDED', amountSatang: 123456 } });
      const r = await reconcilePayments({ ...(env as unknown as Env), MOCK_BANK: bank.fetcher }, new Date());
      expect(r.checked).toBe(0);
      expect(bank.calls).toHaveLength(0);
      expect(await status(p.id)).toBe('EXPIRED');
    });

    it('checked 5 min ago → skipped; checked 11 min ago → checked again', async () => {
      const { appId: a1 } = await seedApp();
      const { appId: a2 } = await seedApp();
      const recent = await seedPayment(a1, { status: 'EXPIRED', expiresAt: ago(20 * 60_000), lastCheckedAt: ago(5 * 60_000) });
      const stale = await seedPayment(a2, { status: 'EXPIRED', expiresAt: ago(20 * 60_000), lastCheckedAt: ago(11 * 60_000) });
      const bank = bankWith({
        [recent.providerRef]: { status: 'PENDING', amountSatang: 123456 },
        [stale.providerRef]: { status: 'PENDING', amountSatang: 123456 },
      });
      await reconcilePayments({ ...(env as unknown as Env), MOCK_BANK: bank.fetcher }, new Date());
      expect(bank.calls).toEqual([stale.providerRef]);
    });

    it('bank PENDING → stays EXPIRED, stamped, not re-asked within 10 minutes', async () => {
      const { appId } = await seedApp();
      const p = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(10 * 60_000) });
      const bank = bankWith({ [p.providerRef]: { status: 'PENDING', amountSatang: 123456 } });
      const e = { ...(env as unknown as Env), MOCK_BANK: bank.fetcher };
      await reconcilePayments(e, new Date());
      expect(await status(p.id)).toBe('EXPIRED');
      expect(await checkedAt(p.id)).toBeTruthy();
      await reconcilePayments(e, new Date(Date.now() + 60_000));
      expect(bank.calls).toHaveLength(1);
      await reconcilePayments(e, new Date(Date.now() + 11 * 60_000));
      expect(bank.calls).toHaveLength(2);
    });

    it('bank FAILED → payment FAILED, so it drops out', async () => {
      const { appId } = await seedApp();
      const p = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(10 * 60_000) });
      const bank = bankWith({ [p.providerRef]: { status: 'FAILED', amountSatang: 123456 } });
      const e = { ...(env as unknown as Env), MOCK_BANK: bank.fetcher };
      const r = await reconcilePayments(e, new Date());
      expect(r.settled).toBe(1);
      expect(await status(p.id)).toBe('FAILED');
      await reconcilePayments(e, new Date(Date.now() + 11 * 60_000));
      expect(bank.calls).toHaveLength(1);
    });

    it('shares the budget with PENDING: PENDING first, then EXPIRED oldest first, never over budget', async () => {
      const charges: Record<string, Charge> = {};
      const pend: string[] = [];
      const exp: string[] = [];
      for (let i = 0; i < 6; i++) {
        const { appId } = await seedApp();
        const p = await seedPayment(appId, { createdAt: ago((10 - i) * 60_000) });
        charges[p.providerRef] = { status: 'SUCCEEDED', amountSatang: 123456 };
        pend.push(p.id);
      }
      for (let i = 0; i < 6; i++) {
        const { appId } = await seedApp();
        const p = await seedPayment(appId, { status: 'EXPIRED', createdAt: ago(70 * 60_000), expiresAt: ago((50 - i) * 60_000) });
        charges[p.providerRef] = { status: 'SUCCEEDED', amountSatang: 123456 };
        exp.push(p.id);
      }
      const { env: base } = captureEnv();
      const e = { ...base, MOCK_BANK: bankWith(charges).fetcher };

      const r1 = await reconcilePayments(e, new Date());
      expect(r1.calls).toBeLessThanOrEqual(PAYMENT_CRON_CALL_BUDGET - 1);
      expect(r1.budgetExhausted).toBe(true);
      for (const id of exp) expect(await status(id)).toBe('EXPIRED'); // PENDING go first
      const r2 = await reconcilePayments(e, new Date());
      expect(r2.calls).toBeLessThanOrEqual(PAYMENT_CRON_CALL_BUDGET - 1);
      for (const id of pend) expect(await status(id)).toBe('PAID');
      const paidExpired = [];
      for (const id of exp) paidExpired.push((await status(id)) === 'PAID');
      expect(paidExpired.filter(Boolean).length).toBeGreaterThan(0);
      // oldest expired first: the PAID ones are a prefix
      const firstUnpaid = paidExpired.indexOf(false);
      if (firstUnpaid >= 0) expect(paidExpired.slice(firstUnpaid).every((x) => !x)).toBe(true);
      // keeps going on later runs until all are settled
      for (let i = 0; i < 4; i++) {
        const r = await reconcilePayments(e, new Date());
        expect(r.calls).toBeLessThanOrEqual(PAYMENT_CRON_CALL_BUDGET - 1);
      }
      for (const id of exp) expect(await status(id)).toBe('PAID');
    });
  });

  describe('cancelling unused QR charges of paid applications', () => {
    const later = () => new Date(Date.now() + 3 * 60_000);

    it('a failed immediate cancel is retried by the cron (sibling of a PAID payment, cancelled_at NULL) → cancelled_at set, not asked again', async () => {
      const { env: base } = captureEnv();
      const { appId } = await seedApp();
      const a = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(60_000) });
      const b = await seedPayment(appId);
      await sendHook({ ...base, MOCK_BANK: stubBank({}, { [b.providerRef]: 'error' }).fetcher }, event(a));
      expect(await cancelledAt(b.id)).toBeNull();

      const bank = stubBank();
      const e = { ...base, MOCK_BANK: bank.fetcher };
      // too fresh: the webhook's own cancel may still be in flight
      await reconcilePayments(e, new Date());
      expect(bank.cancelled).toHaveLength(0);
      const r = await reconcilePayments(e, later());
      expect(r.cancelled).toBe(1);
      expect(bank.cancelled).toEqual([b.providerRef]);
      expect(await cancelledAt(b.id)).toBeTruthy();
      expect(await status(b.id)).toBe('EXPIRED');
      await reconcilePayments(e, new Date(Date.now() + 30 * 60_000));
      expect(bank.cancelled).toHaveLength(1);
    });

    const field = async (id: string, col: string) =>
      (await q<Record<string, string | null>>(`SELECT ${col} AS v FROM payments WHERE id = ?`, id))!.v;

    it('NOT_CANCELLABLE + bank SUCCEEDED (webhook lost), sibling expired within the hour → DUPLICATE + DUPLICATE_PAYMENT alert', async () => {
      const { appId } = await seedApp('UNDER_REVIEW');
      await seedPayment(appId, { status: 'PAID', paidAt: ago(5 * 60_000), expiresAt: ago(60_000) });
      const b = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(20 * 60_000) });
      const bank = stubBank({ [b.providerRef]: { status: 'SUCCEEDED', amountSatang: 123456 } }, { [b.providerRef]: 'NOT_CANCELLABLE' });
      const e = { ...(env as unknown as Env), MOCK_BANK: bank.fetcher };
      const r = await reconcilePayments(e, new Date());
      expect(r.calls).toBeLessThanOrEqual(PAYMENT_CRON_CALL_BUDGET - 1);
      expect(await status(b.id)).toBe('DUPLICATE');
      expect(await cancelledAt(b.id)).toBeNull();
      const alerts = await all<{ message: string }>("SELECT message FROM alerts WHERE kind = 'DUPLICATE_PAYMENT'");
      expect(alerts).toHaveLength(1);
      expect(alerts[0]!.message).toContain(`paymentRef=${b.ref}`);
      // it left both queries: later runs neither cancel nor re-check it
      await reconcilePayments(e, new Date(Date.now() + 11 * 60_000));
      expect(bank.cancelled).toHaveLength(1);
      expect(bank.gets).toHaveLength(1);
    });

    it('NOT_CANCELLABLE + bank FAILED → sibling FAILED and no longer retried', async () => {
      const { appId } = await seedApp('UNDER_REVIEW');
      await seedPayment(appId, { status: 'PAID', paidAt: ago(5 * 60_000), expiresAt: ago(60_000) });
      const b = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(3 * 60 * 60_000) });
      const bank = stubBank({ [b.providerRef]: { status: 'FAILED', amountSatang: 123456 } }, { [b.providerRef]: 'NOT_CANCELLABLE' });
      const e = { ...(env as unknown as Env), MOCK_BANK: bank.fetcher };
      const r = await reconcilePayments(e, new Date());
      expect(r.errors).toBe(0);
      expect(await status(b.id)).toBe('FAILED');
      for (const m of [11, 30, 60]) await reconcilePayments(e, new Date(Date.now() + m * 60_000));
      expect(bank.cancelled).toHaveLength(1);
      expect(bank.gets).toHaveLength(1);
    });

    it('a cancel retry that failed is re-tried only after 10 minutes and never touches last_checked_at', async () => {
      const { appId } = await seedApp('UNDER_REVIEW');
      await seedPayment(appId, { status: 'PAID', paidAt: ago(5 * 60_000), expiresAt: ago(60_000) });
      const b = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(3 * 60 * 60_000) });
      const bank = stubBank({}, { [b.providerRef]: 'error' });
      const e = { ...(env as unknown as Env), MOCK_BANK: bank.fetcher };
      await reconcilePayments(e, new Date());
      expect(await field(b.id, 'cancel_attempted_at')).toBeTruthy();
      expect(await field(b.id, 'last_checked_at')).toBeNull();
      await reconcilePayments(e, new Date(Date.now() + 5 * 60_000));
      expect(bank.cancelled).toHaveLength(1);
      await reconcilePayments(e, new Date(Date.now() + 11 * 60_000));
      expect(bank.cancelled).toHaveLength(2);
      expect(await cancelledAt(b.id)).toBeNull();
    });

    it('a sibling the retry pass touched is still re-checked by the EXPIRED reconcile in the same run', async () => {
      const { appId } = await seedApp('UNDER_REVIEW');
      await seedPayment(appId, { status: 'PAID', paidAt: ago(5 * 60_000), expiresAt: ago(60_000) });
      const b = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(20 * 60_000) });
      // cancel fails, bank says still PENDING: the EXPIRED re-check still asks (not starved by the retry stamp)
      const bank = stubBank({ [b.providerRef]: { status: 'PENDING', amountSatang: 123456 } }, { [b.providerRef]: 'error' });
      await reconcilePayments({ ...(env as unknown as Env), MOCK_BANK: bank.fetcher }, new Date());
      expect(bank.cancelled).toEqual([b.providerRef]);
      expect(bank.gets).toEqual([b.providerRef]);
    });

    it('a bank error on cancel is counted, logged and skipped (not thrown)', async () => {
      const { appId } = await seedApp('UNDER_REVIEW');
      await seedPayment(appId, { status: 'PAID', paidAt: ago(5 * 60_000), expiresAt: ago(60_000) });
      const b = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(3 * 60 * 60_000) });
      const e = { ...(env as unknown as Env), MOCK_BANK: stubBank({}, { [b.providerRef]: 'throw' }).fetcher };
      const r = await reconcilePayments(e, new Date());
      expect(r.errors).toBe(1);
      expect(await cancelledAt(b.id)).toBeNull();
    });

    it('reconcile settling a payment PAID cancels its siblings inline in the same run', async () => {
      const { env: base } = captureEnv();
      const { appId } = await seedApp();
      const a = await seedPayment(appId, { status: 'EXPIRED', createdAt: ago(40 * 60_000), expiresAt: ago(20 * 60_000) });
      const b = await seedPayment(appId, { createdAt: ago(60_000) });
      const bank = stubBank({ [a.providerRef]: { status: 'SUCCEEDED', amountSatang: 123456 } });
      const r = await reconcilePayments({ ...base, MOCK_BANK: bank.fetcher }, new Date());
      expect(r.settled).toBe(1);
      expect(r.cancelled).toBe(1);
      expect(await status(a.id)).toBe('PAID');
      expect(await status(b.id)).toBe('EXPIRED');
      expect(bank.cancelled).toEqual([b.providerRef]);
      expect(await cancelledAt(b.id)).toBeTruthy();
    });

    it('a cancelled EXPIRED payment is no longer re-checked at the gateway', async () => {
      const { appId } = await seedApp('UNDER_REVIEW');
      await seedPayment(appId, { status: 'PAID', paidAt: ago(30 * 60_000) });
      const b = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(20 * 60_000), cancelledAt: ago(19 * 60_000) });
      const bank = stubBank({ [b.providerRef]: { status: 'CANCELLED', amountSatang: 123456 } });
      const r = await reconcilePayments({ ...(env as unknown as Env), MOCK_BANK: bank.fetcher }, new Date());
      expect(r.checked).toBe(0);
      expect(bank.gets).toHaveLength(0);
      expect(bank.cancelled).toHaveLength(0);
    });

    it('bank answers CANCELLED for a re-checked EXPIRED payment → left alone, no error', async () => {
      const { appId } = await seedApp();
      const b = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(20 * 60_000) });
      const bank = stubBank({ [b.providerRef]: { status: 'CANCELLED', amountSatang: 123456 } });
      const r = await reconcilePayments({ ...(env as unknown as Env), MOCK_BANK: bank.fetcher }, new Date());
      expect(r).toMatchObject({ checked: 1, settled: 0, errors: 0 });
      expect(await status(b.id)).toBe('EXPIRED');
    });

    it('respects the call budget with many siblings and a reconcile backlog; the rest are cancelled on later runs', async () => {
      const charges: Record<string, { status: 'SUCCEEDED'; amountSatang: number }> = {};
      const cancels: Record<string, 'NOT_CANCELLABLE'> = {};
      const siblings: string[] = [];
      const paidAtBank: string[] = [];
      for (let i = 0; i < 8; i++) {
        const { appId } = await seedApp('UNDER_REVIEW');
        await seedPayment(appId, { status: 'PAID', paidAt: ago((20 - i) * 60_000) });
        const sib = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(3 * 60 * 60_000) });
        if (i % 3 === 1) {
          // paid at the bank meanwhile (webhook lost): must end DUPLICATE, also within budget
          cancels[sib.providerRef] = 'NOT_CANCELLABLE';
          charges[sib.providerRef] = { status: 'SUCCEEDED', amountSatang: 123456 };
          paidAtBank.push(sib.id);
        } else siblings.push(sib.id);
      }
      for (let i = 0; i < 10; i++) {
        const { appId } = await seedApp();
        const p = await seedPayment(appId, { createdAt: ago((30 - i) * 60_000) });
        charges[p.providerRef] = { status: 'SUCCEEDED', amountSatang: 123456 };
      }
      const { env: base } = captureEnv();
      const bank = stubBank(charges, cancels);
      const e = { ...base, MOCK_BANK: bank.fetcher };
      const r1 = await reconcilePayments(e, new Date());
      expect(r1.calls).toBeLessThanOrEqual(PAYMENT_CRON_CALL_BUDGET - 1);
      expect(r1.cancelled).toBeGreaterThan(0);
      expect(r1.cancelled).toBeLessThan(siblings.length);
      expect(r1.settled).toBeGreaterThan(0); // the sweep never starves reconcile
      // later runs 11 min apart: a sibling whose retry was throttled (no spare budget to settle) comes back
      for (let i = 1; i <= 6; i++) {
        const r = await reconcilePayments(e, new Date(Date.now() + i * 11 * 60_000));
        expect(r.calls).toBeLessThanOrEqual(PAYMENT_CRON_CALL_BUDGET - 1);
      }
      for (const id of siblings) expect(await cancelledAt(id)).toBeTruthy();
      for (const id of paidAtBank) expect(await status(id)).toBe('DUPLICATE');
      expect((await q<{ n: number }>("SELECT COUNT(*) n FROM payments WHERE status = 'PENDING'"))!.n).toBe(0);
    });
  });
});

