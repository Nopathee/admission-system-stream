import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import './helpers';
import { captureEnv, fetchApp } from './auth-helpers';
import { all, cancelledAt, event, flushQueue, q, resetPaymentData, seedApp, seedPayment, sendHook, setRound, stubBank } from './settle-helpers';
import type { Json } from './settle-helpers';
import type { Env } from '../src/env';

const appStatus = async (id: string) => (await q<{ status: string }>('SELECT status FROM applications WHERE id = ?', id))!.status;
const payStatus = async (id: string) => (await q<{ status: string; paid_at: string | null }>('SELECT status, paid_at FROM payments WHERE id = ?', id))!;
const audits = (appId: string, action?: string) =>
  all(`SELECT action, before, after, actor FROM audit_logs WHERE entity_id = ?${action ? ' AND action = ?' : ''} ORDER BY created_at`, ...(action ? [appId, action] : [appId]));
const alertsOf = (kind: string) => all<{ kind: string; message: string }>('SELECT kind, message FROM alerts WHERE kind = ?', kind);

describe('POST /api/webhooks/mock-bank', () => {
  beforeEach(resetPaymentData);

  it('valid charge.succeeded → payment PAID, application UNDER_REVIEW, audits, receipt in dev_inbox', async () => {
    const { env: e, sent } = captureEnv();
    const { appId, code, email } = await seedApp();
    const p = await seedPayment(appId);
    const res = await sendHook(e, event(p));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'PAID' });
    expect(await appStatus(appId)).toBe('UNDER_REVIEW');
    const pay = await payStatus(p.id);
    expect(pay.status).toBe('PAID');
    expect(pay.paid_at).toBeTruthy();
    const a = await audits(appId);
    expect(a.map((r) => r.action)).toEqual(['PAYMENT_CONFIRMED', 'BEGIN_REVIEW']);
    expect(JSON.parse(a[0]!.before)).toEqual({ status: 'PENDING_PAYMENT' });
    expect(JSON.parse(a[0]!.after)).toEqual({ status: 'PAID' });
    expect(JSON.parse(a[1]!.after)).toEqual({ status: 'UNDER_REVIEW' });
    expect(a.every((r) => r.actor === 'system')).toBe(true);
    expect((await q('SELECT outcome FROM webhook_events WHERE event_id LIKE ?', 'evt_%'))!.outcome).toBe('PAID');

    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(email);
    expect(sent[0]!.subject).toBe(`ใบเสร็จค่าสมัคร ${code}`);
    expect(sent[0]!.text).toContain('1,234.56 บาท');
    await flushQueue(sent);
    const inbox = await all<{ subject: string; body: string }>('SELECT subject, body FROM dev_inbox WHERE to_email = ?', email);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.subject).toBe(`ใบเสร็จค่าสมัคร ${code}`);
  });

  it('same event twice → second DUPLICATE_EVENT, a single PAYMENT_CONFIRMED audit, one email', async () => {
    const { env: e, sent } = captureEnv();
    const { appId } = await seedApp();
    const p = await seedPayment(appId);
    const ev = event(p);
    expect(((await (await sendHook(e, ev)).json()) as Json).outcome).toBe('PAID');
    const r2 = await sendHook(e, ev);
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ ok: true, outcome: 'DUPLICATE_EVENT' });
    expect(await audits(appId, 'PAYMENT_CONFIRMED')).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });

  it('a retry after the event row was lost still answers PAID without side effects (settle is idempotent)', async () => {
    const { env: e, sent } = captureEnv();
    const { appId } = await seedApp();
    const p = await seedPayment(appId);
    const ev = event(p);
    await sendHook(e, ev);
    await env.DB.prepare('DELETE FROM webhook_events').run();
    const r2 = await sendHook(e, ev);
    expect(((await r2.json()) as Json).outcome).toBe('PAID');
    expect(await audits(appId)).toHaveLength(2);
    expect(sent).toHaveLength(1);
  });

  it('bad signature → 401, nothing written; timestamp 10 minutes old → 401', async () => {
    const { env: e, sent } = captureEnv();
    const { appId } = await seedApp();
    const p = await seedPayment(appId);
    const bad = await sendHook(e, event(p), { sig: 'deadbeef' });
    expect(bad.status).toBe(401);
    expect(((await bad.json()) as Json).error.code).toBe('BAD_SIGNATURE');
    const stale = await sendHook(e, event(p), { ts: Math.floor(Date.now() / 1000) - 600 });
    expect(stale.status).toBe(401);
    expect(((await stale.json()) as Json).error.code).toBe('STALE_WEBHOOK');
    expect(await appStatus(appId)).toBe('PENDING_PAYMENT');
    expect((await payStatus(p.id)).status).toBe('PENDING');
    expect(await all('SELECT * FROM webhook_events')).toHaveLength(0);
    expect(await audits(appId)).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('needs no Origin and no session (signature is the only auth)', async () => {
    const { env: e } = captureEnv();
    const { appId } = await seedApp();
    const p = await seedPayment(appId);
    const res = await sendHook(e, event(p));
    expect(res.status).toBe(200);
    // and it is POST-only
    expect((await fetchApp(e, '/api/webhooks/mock-bank')).status).toBe(404);
  });

  it('wrong amount → AMOUNT_MISMATCH, unchanged, alert row without PII', async () => {
    const { env: e, sent } = captureEnv();
    const { appId, email } = await seedApp();
    const p = await seedPayment(appId);
    const res = await sendHook(e, event(p, { amount: 100 }));
    expect(await res.json()).toEqual({ ok: true, outcome: 'AMOUNT_MISMATCH' });
    expect(await appStatus(appId)).toBe('PENDING_PAYMENT');
    expect((await payStatus(p.id)).status).toBe('PENDING');
    const al = await alertsOf('AMOUNT_MISMATCH');
    expect(al).toHaveLength(1);
    expect(al[0]!.message).toContain(p.ref);
    expect(al[0]!.message).not.toContain(email);
    expect(sent).toHaveLength(0);
    // a redelivery under a new event id (or reconcile every minute) does not pile up identical open alerts
    expect(((await (await sendHook(e, event(p, { amount: 100 }))).json()) as Json).outcome).toBe('AMOUNT_MISMATCH');
    expect(await alertsOf('AMOUNT_MISMATCH')).toHaveLength(1);
  });

  it('success for an EXPIRED payment while application is PENDING_PAYMENT → PAID', async () => {
    const { env: e } = captureEnv();
    const { appId } = await seedApp();
    const p = await seedPayment(appId, { status: 'EXPIRED', expiresAt: new Date(Date.now() - 60_000).toISOString() });
    const res = await sendHook(e, event(p));
    expect(((await res.json()) as Json).outcome).toBe('PAID');
    expect((await payStatus(p.id)).status).toBe('PAID');
    expect(await appStatus(appId)).toBe('UNDER_REVIEW');
  });

  it('success for a second payment after the application was already paid → DUPLICATE + alert', async () => {
    const { env: e, sent } = captureEnv();
    const { appId } = await seedApp();
    const p1 = await seedPayment(appId, { status: 'EXPIRED' });
    const p2 = await seedPayment(appId);
    expect(((await (await sendHook(e, event(p2))).json()) as Json).outcome).toBe('PAID');
    const res = await sendHook(e, event(p1));
    expect(((await res.json()) as Json).outcome).toBe('DUPLICATE');
    expect((await payStatus(p1.id)).status).toBe('DUPLICATE');
    expect((await payStatus(p1.id)).paid_at).toBeTruthy();
    expect(await appStatus(appId)).toBe('UNDER_REVIEW');
    expect(await audits(appId, 'PAYMENT_CONFIRMED')).toHaveLength(1);
    const al = await alertsOf('DUPLICATE_PAYMENT');
    expect(al).toHaveLength(1);
    expect(al[0]!.message).toContain(p1.ref);
    expect(sent).toHaveLength(1); // only the first receipt
    // a redelivery of the duplicate (new event id) adds no second alert
    expect(((await (await sendHook(e, event(p1))).json()) as Json).outcome).toBe('DUPLICATE');
    expect(await alertsOf('DUPLICATE_PAYMENT')).toHaveLength(1);
  });

  it('success arriving while the round is in REVIEW (or CLOSED) is still accepted', async () => {
    const { env: e } = captureEnv();
    await setRound('REVIEW');
    const { appId } = await seedApp();
    const p = await seedPayment(appId);
    expect(((await (await sendHook(e, event(p))).json()) as Json).outcome).toBe('PAID');
    expect(await appStatus(appId)).toBe('UNDER_REVIEW');
  });

  it('charge.failed → PENDING payment FAILED, application unchanged', async () => {
    const { env: e, sent } = captureEnv();
    const { appId } = await seedApp();
    const p = await seedPayment(appId);
    const res = await sendHook(e, event(p, { type: 'charge.failed' }));
    expect(((await res.json()) as Json).outcome).toBe('FAILED');
    expect((await payStatus(p.id)).status).toBe('FAILED');
    expect(await appStatus(appId)).toBe('PENDING_PAYMENT');
    expect(sent).toHaveLength(0);
  });

  it('unknown payment: succeeded → IGNORED + UNMATCHED_PAYMENT alert (no 500, nothing credited); failed → IGNORED, no alert', async () => {
    const { env: e, sent } = captureEnv();
    const { appId } = await seedApp();
    const p = await seedPayment(appId);
    const orphan = { ref: 'PORPHAN00001', providerRef: 'PRORPHAN001' };
    const res = await sendHook(e, event(orphan));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'IGNORED' });
    const al = await alertsOf('UNMATCHED_PAYMENT');
    expect(al).toHaveLength(1);
    expect(al[0]!.message).toContain('PORPHAN00001');
    expect(al[0]!.message).toContain('PRORPHAN001');
    // right paymentRef but a different providerRef is also unmatched
    expect(((await (await sendHook(e, event({ ref: p.ref, providerRef: 'PROTHER' }))).json()) as Json).outcome).toBe('IGNORED');
    expect((await payStatus(p.id)).status).toBe('PENDING');
    expect(await alertsOf('UNMATCHED_PAYMENT')).toHaveLength(2);
    const f = await sendHook(e, event(orphan, { type: 'charge.failed' }));
    expect(((await f.json()) as Json).outcome).toBe('IGNORED');
    expect(await alertsOf('UNMATCHED_PAYMENT')).toHaveLength(2);
    expect(await appStatus(appId)).toBe('PENDING_PAYMENT');
    expect(sent).toHaveLength(0);
  });

  it('validly signed but malformed body → 400, nothing written', async () => {
    const { env: e } = captureEnv();
    const res = await sendHook(e as Env, { eventId: 'x' });
    expect(res.status).toBe(400);
    expect(await all('SELECT * FROM webhook_events')).toHaveLength(0);
  });

  it('two concurrent deliveries of the same success settle once', async () => {
    const { env: e, sent } = captureEnv();
    const { appId } = await seedApp();
    const p = await seedPayment(appId);
    const ev = event(p);
    const [a, b] = await Promise.all([sendHook(e, ev), sendHook(e, ev)]);
    const outs = [((await a.json()) as Json).outcome, ((await b.json()) as Json).outcome];
    expect(outs).toContain('PAID');
    for (const o of outs) expect(['PAID', 'DUPLICATE_EVENT']).toContain(o);
    expect(await audits(appId, 'PAYMENT_CONFIRMED')).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });
});

describe('unresolvable settle race', () => {
  beforeEach(resetPaymentData);

  it('→ 500 and no event recorded, so the bank retries (and the retry settles)', async () => {
    const { env: base, sent } = captureEnv();
    const { appId } = await seedApp();
    const p = await seedPayment(appId);
    // Every batch "loses the race": pretend no row changed, without executing anything.
    const racingDb = new Proxy(env.DB, {
      get(t, k) {
        if (k === 'batch') return async (stmts: unknown[]) => stmts.map(() => ({ success: true, results: [], meta: { changes: 0 } }));
        const v = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const ev = event(p);
    const res = await sendHook({ ...base, DB: racingDb } as Env, ev);
    expect(res.status).toBe(500);
    expect(await all('SELECT * FROM webhook_events')).toHaveLength(0);
    expect(await appStatus(appId)).toBe('PENDING_PAYMENT');
    const retry = await sendHook(base, ev);
    expect(((await retry.json()) as Json).outcome).toBe('PAID');
    expect(sent).toHaveLength(1);
  });
});

describe('settle batch guard (D1/SQLite semantics relied on)', () => {
  beforeEach(resetPaymentData);

  it('an UPDATE guarded by changes() > 0 is skipped when the previous statement changed nothing', async () => {
    const { appId } = await seedApp();
    await env.DB.batch([
      env.DB.prepare(`UPDATE payments SET status = 'PAID' WHERE id = 'no-such-payment'`),
      env.DB.prepare(`UPDATE applications SET status = 'UNDER_REVIEW' WHERE id = ? AND changes() > 0`).bind(appId),
    ]);
    expect(await appStatus(appId)).toBe('PENDING_PAYMENT');
  });
});

describe('cancel unused QR charges once the application is paid', () => {
  beforeEach(resetPaymentData);
  const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

  it('paying A expires PENDING sibling B in the settle and cancels B and EXPIRED sibling C at the bank (cancelled_at set)', async () => {
    const { env: base } = captureEnv();
    const { appId } = await seedApp();
    const { appId: otherApp } = await seedApp();
    const c = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(40 * 60_000), createdAt: ago(55 * 60_000) });
    const a = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(20 * 60_000), createdAt: ago(35 * 60_000) });
    const b = await seedPayment(appId);
    const other = await seedPayment(otherApp);
    const bank = stubBank();
    const res = await sendHook({ ...base, MOCK_BANK: bank.fetcher }, event(a));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, outcome: 'PAID' });
    expect((await payStatus(a.id)).status).toBe('PAID');
    expect((await payStatus(b.id)).status).toBe('EXPIRED');
    expect((await payStatus(c.id)).status).toBe('EXPIRED');
    expect(bank.cancelled.sort()).toEqual([b.providerRef, c.providerRef].sort());
    expect(bank.auth.every((h) => h === 'Bearer test-mock-bank-key')).toBe(true);
    expect(await cancelledAt(b.id)).toBeTruthy();
    expect(await cancelledAt(c.id)).toBeTruthy();
    expect(await cancelledAt(a.id)).toBeNull();
    expect((await payStatus(other.id)).status).toBe('PENDING');
    expect(await cancelledAt(other.id)).toBeNull();
  });

  it('a failing bank cancel (503 or network error) never changes the webhook answer; cancelled_at stays NULL', async () => {
    for (const answer of ['error', 'throw'] as const) {
      const { env: base } = captureEnv();
      const { appId } = await seedApp();
      const a = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(60_000) });
      const b = await seedPayment(appId);
      const bank = stubBank({}, { [b.providerRef]: answer });
      const res = await sendHook({ ...base, MOCK_BANK: bank.fetcher }, event(a));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, outcome: 'PAID' });
      expect(bank.cancelled).toEqual([b.providerRef]);
      expect((await payStatus(b.id)).status).toBe('EXPIRED');
      expect(await cancelledAt(b.id)).toBeNull();
    }
  });

  it('bank NOT_CANCELLABLE (paid meanwhile) → sibling left as is, cancelled_at NULL; its own success → DUPLICATE', async () => {
    const { env: base } = captureEnv();
    const { appId } = await seedApp();
    const a = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(60_000) });
    const b = await seedPayment(appId);
    const bank = stubBank({}, { [b.providerRef]: 'NOT_CANCELLABLE' });
    const e = { ...base, MOCK_BANK: bank.fetcher };
    expect(((await (await sendHook(e, event(a))).json()) as Json).outcome).toBe('PAID');
    expect((await payStatus(b.id)).status).toBe('EXPIRED');
    expect(await cancelledAt(b.id)).toBeNull();
    expect(((await (await sendHook(e, event(b))).json()) as Json).outcome).toBe('DUPLICATE');
    expect(await alertsOf('DUPLICATE_PAYMENT')).toHaveLength(1);
  });

  it('a replayed success (event row lost) neither re-expires nor re-cancels a cancelled sibling', async () => {
    const { env: base, sent } = captureEnv();
    const { appId } = await seedApp();
    const a = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(60_000) });
    const b = await seedPayment(appId);
    const bank = stubBank();
    const e = { ...base, MOCK_BANK: bank.fetcher };
    const ev = event(a);
    await sendHook(e, ev);
    const stamp = await cancelledAt(b.id);
    await env.DB.prepare('DELETE FROM webhook_events').run();
    expect(((await (await sendHook(e, ev)).json()) as Json).outcome).toBe('PAID');
    expect(bank.cancelled).toEqual([b.providerRef]);
    expect(await cancelledAt(b.id)).toBe(stamp);
    expect(await audits(appId)).toHaveLength(2);
    expect(sent).toHaveLength(1);
  });

  it('a replayed success (event row lost) does not call the bank again, even for a sibling still uncancelled', async () => {
    const { env: base } = captureEnv();
    const { appId } = await seedApp();
    const a = await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(60_000) });
    const b = await seedPayment(appId);
    const bank = stubBank({}, { [b.providerRef]: 'error' });
    const e = { ...base, MOCK_BANK: bank.fetcher };
    const ev = event(a);
    await sendHook(e, ev);
    expect(bank.cancelled).toHaveLength(1);
    await env.DB.prepare('DELETE FROM webhook_events').run();
    expect(((await (await sendHook(e, ev)).json()) as Json).outcome).toBe('PAID');
    expect(bank.cancelled).toHaveLength(1); // the cron retries it
    expect(await cancelledAt(b.id)).toBeNull();
  });

  it('the webhook cancels at most 5 siblings (oldest first); the cron does the rest', async () => {
    const { env: base } = captureEnv();
    const { appId } = await seedApp();
    const sibs = [];
    for (let i = 0; i < 7; i++) sibs.push(await seedPayment(appId, { status: 'EXPIRED', expiresAt: ago(60_000), createdAt: ago((60 - i) * 60_000) }));
    const a = await seedPayment(appId);
    const bank = stubBank();
    await sendHook({ ...base, MOCK_BANK: bank.fetcher }, event(a));
    expect(bank.cancelled).toEqual(sibs.slice(0, 5).map((s) => s.providerRef));
  });

  it('no siblings → no bank call', async () => {
    const { env: base } = captureEnv();
    const { appId } = await seedApp();
    const a = await seedPayment(appId);
    const bank = stubBank();
    await sendHook({ ...base, MOCK_BANK: bank.fetcher }, event(a));
    expect(bank.cancelled).toHaveLength(0);
  });
});
