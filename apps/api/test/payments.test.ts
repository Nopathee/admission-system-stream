import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import './helpers';
import { captureEnv, fetchApp, loginAs, WEB } from './auth-helpers';
import { signWebhook } from '@adm/shared';
import { MockBankGateway } from '../src/payments/mock-bank';
import type { Env } from '../src/env';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

type BankCall = { path: string; method: string; auth: string | null; body: Json | null };
/** Stub MOCK_BANK whose behaviour tests set via `bank.respond`. */
function makeBank() {
  const calls: BankCall[] = [];
  const bank = {
    calls,
    respond: (async (): Promise<Response> => new Response('{}', { status: 500 })) as (call: BankCall) => Promise<Response>,
    fetcher: {
      async fetch(req: Request): Promise<Response> {
        const text = req.method === 'POST' ? await req.text() : '';
        const call = { path: new URL(req.url).pathname, method: req.method, auth: req.headers.get('authorization'), body: text ? JSON.parse(text) : null };
        calls.push(call);
        return bank.respond(call);
      },
    } as unknown as Fetcher,
  };
  bank.respond = async (call) =>
    Response.json({ providerRef: `PR${calls.length}${Math.random().toString(36).slice(2, 8).toUpperCase()}`, qrPayload: `QR-${call.body?.paymentRef}` }, { status: 201 });
  return bank;
}

function withBank(e: Env, bank: ReturnType<typeof makeBank>): Env {
  return { ...e, MOCK_BANK: bank.fetcher };
}

async function resetData() {
  for (const t of ['documents', 'applications', 'audit_logs', 'rounds', 'programs', 'payments']) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare(`INSERT INTO programs (id, faculty, name, fee_satang, seats, active) VALUES ('prog-cs','f','n',50000,100,1),('prog-med','f','m',123456,10,1)`).run();
  await setRound('OPEN');
}

async function setRound(phase: string) {
  await env.DB.prepare('DELETE FROM rounds').run();
  await env.DB.prepare(
    `INSERT INTO rounds (id, name, opens_at, closes_at, announce_at, confirm_deadline, phase) VALUES ('r1','รอบ 1','2026-01-01T00:00:00Z','2026-02-01T00:00:00Z','2026-03-01T00:00:00Z','2026-04-01T00:00:00Z',?)`,
  ).bind(phase).run();
}

async function seedApp(email: string, status = 'PENDING_PAYMENT', programId = 'prog-cs'): Promise<string> {
  const a = await env.DB.prepare('SELECT id FROM applicants WHERE email = ?').bind(email).first<{ id: string }>();
  if (!a) throw new Error('applicant missing');
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO applications (id, code, round_id, applicant_id, program_id, status, updated_at) VALUES (?,?,?,?,?,?,?)`,
  ).bind(id, `APP7K2Q9${id.slice(0, 3).toUpperCase().replace(/[^A-Z0-9]/g, 'X')}`, 'r1', a.id, programId, status, new Date().toISOString()).run();
  return id;
}

const post = (e: Env, cookie: string, id: string) =>
  fetchApp(e, `/api/applications/${id}/payments`, { method: 'POST', headers: { cookie, origin: WEB, 'cf-connecting-ip': '1.1.1.1' } });
const latest = (e: Env, cookie: string, id: string) =>
  fetchApp(e, `/api/applications/${id}/payments/latest`, { headers: { cookie, origin: WEB, 'cf-connecting-ip': '1.1.1.1' } });
const count = async (appId: string, status?: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) n FROM payments WHERE application_id = ?${status ? ' AND status = ?' : ''}`).bind(...(status ? [appId, status] : [appId])).first<{ n: number }>())!.n;

describe('payment creation', () => {
  beforeEach(resetData);

  it('creates a payment with the program fee, calls the bank with bearer + contract body', async () => {
    const { env: base, sent } = captureEnv();
    const bank = makeBank();
    const e = withBank(base, bank);
    const { cookie, email } = await loginAs(e, sent);
    const id = await seedApp(email, 'PENDING_PAYMENT', 'prog-med');
    const res = await post(e, cookie, id);
    expect(res.status).toBe(201);
    const b = (await res.json()) as Json;
    expect(b.amountSatang).toBe(123456);
    expect(b.status).toBe('PENDING');
    expect(b.qrPayload).toMatch(/^QR-P[A-Z0-9]{11}$/);
    expect(b.paymentId).toBeTruthy();
    const ttlMs = Date.parse(b.expiresAt) - Date.now();
    expect(ttlMs).toBeGreaterThan(14 * 60_000);
    expect(ttlMs).toBeLessThanOrEqual(15 * 60_000);
    expect(bank.calls).toHaveLength(1);
    expect(bank.calls[0]!.path).toBe('/charges');
    expect(bank.calls[0]!.auth).toBe('Bearer test-mock-bank-key');
    expect(bank.calls[0]!.body).toMatchObject({ amountSatang: 123456, expiresAt: b.expiresAt });
    expect(bank.calls[0]!.body!.applicationCode).toMatch(/^APP[A-Z0-9]+$/);
    // no PII / internals leak
    expect(Object.keys(b).sort()).toEqual(['amountSatang', 'expiresAt', 'paymentId', 'qrPayload', 'status']);
    const row = await env.DB.prepare('SELECT provider_ref FROM payments WHERE id = ?').bind(b.paymentId).first<Json>();
    expect(row!.provider_ref).toBeTruthy();
  });

  it('second call within TTL returns the same payment without calling the bank again', async () => {
    const { env: base, sent } = captureEnv();
    const bank = makeBank();
    const e = withBank(base, bank);
    const { cookie, email } = await loginAs(e, sent);
    const id = await seedApp(email);
    const a = (await (await post(e, cookie, id)).json()) as Json;
    const r2 = await post(e, cookie, id);
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as Json).paymentId).toBe(a.paymentId);
    expect(bank.calls).toHaveLength(1);
  });

  it('after expiry a new payment is created and the old one marked EXPIRED', async () => {
    const { env: base, sent } = captureEnv();
    const e = withBank(base, makeBank());
    const { cookie, email } = await loginAs(e, sent);
    const id = await seedApp(email);
    const a = (await (await post(e, cookie, id)).json()) as Json;
    await env.DB.prepare(`UPDATE payments SET expires_at = ? WHERE id = ?`).bind(new Date(Date.now() - 1000).toISOString(), a.paymentId).run();
    const r2 = await post(e, cookie, id);
    expect(r2.status).toBe(201);
    expect(((await r2.json()) as Json).paymentId).not.toBe(a.paymentId);
    const old = await env.DB.prepare('SELECT status FROM payments WHERE id = ?').bind(a.paymentId).first<Json>();
    expect(old!.status).toBe('EXPIRED');
    expect(await count(id)).toBe(2);
  });

  it('reuses a PENDING payment only while more than 30 s remain (31 s → reuse, 29 s → new)', async () => {
    const { env: base, sent } = captureEnv();
    const bank = makeBank();
    const e = withBank(base, bank);
    const { cookie, email } = await loginAs(e, sent);
    const id = await seedApp(email);
    const a = (await (await post(e, cookie, id)).json()) as Json;
    const setLeft = (ms: number) =>
      env.DB.prepare('UPDATE payments SET expires_at = ? WHERE id = ?').bind(new Date(Date.now() + ms).toISOString(), a.paymentId).run();

    await setLeft(31_000);
    const reuse = await post(e, cookie, id);
    expect(reuse.status).toBe(200);
    expect(((await reuse.json()) as Json).paymentId).toBe(a.paymentId);
    expect(bank.calls).toHaveLength(1);

    await setLeft(29_000);
    const fresh = await post(e, cookie, id);
    expect(fresh.status).toBe(201);
    expect(((await fresh.json()) as Json).paymentId).not.toBe(a.paymentId);
    expect(bank.calls).toHaveLength(2);
    expect((await env.DB.prepare('SELECT status FROM payments WHERE id = ?').bind(a.paymentId).first<Json>())!.status).toBe('EXPIRED');
    expect(await count(id, 'PENDING')).toBe(1);
  });

  it('DRAFT application → 409; round in REVIEW → 409 ROUND_CLOSED; other applicant → 404', async () => {
    const { env: base, sent } = captureEnv();
    const e = withBank(base, makeBank());
    const { cookie, email } = await loginAs(e, sent);
    const draft = await seedApp(email, 'DRAFT');
    expect((await post(e, cookie, draft)).status).toBe(409);
    await setRound('REVIEW');
    const { cookie: c1, email: em1 } = await loginAs(e, sent);
    const pp = await seedApp(em1);
    const res = await post(e, c1, pp);
    expect(res.status).toBe(409);
    expect(((await res.json()) as Json).error.code).toBe('ROUND_CLOSED');
    await setRound('OPEN');
    const { cookie: other } = await loginAs(e, sent);
    expect((await post(e, other, pp)).status).toBe(404);
    expect((await latest(e, other, pp)).status).toBe(404);
  });

  it('gateway failure (503 or network error) → 502 GATEWAY_ERROR and no payments row', async () => {
    const { env: base, sent } = captureEnv();
    const bank = makeBank();
    const e = withBank(base, bank);
    const { cookie, email } = await loginAs(e, sent);
    const id = await seedApp(email);
    bank.respond = async () => new Response('down', { status: 503 });
    let res = await post(e, cookie, id);
    expect(res.status).toBe(502);
    expect(((await res.json()) as Json).error.code).toBe('GATEWAY_ERROR');
    bank.respond = async () => {
      throw new Error('network');
    };
    res = await post(e, cookie, id);
    expect(res.status).toBe(502);
    expect(await count(id)).toBe(0);
  });

  it('two concurrent POSTs create only one PENDING payment and return the same one', async () => {
    const { env: base, sent } = captureEnv();
    const bank = makeBank();
    const e = withBank(base, bank);
    const { cookie, email } = await loginAs(e, sent);
    const id = await seedApp(email);
    const [r1, r2] = await Promise.all([post(e, cookie, id), post(e, cookie, id)]);
    expect([r1.status, r2.status].every((s) => s === 200 || s === 201)).toBe(true);
    const [b1, b2] = [(await r1.json()) as Json, (await r2.json()) as Json];
    expect(b1.paymentId).toBe(b2.paymentId);
    expect(await count(id, 'PENDING')).toBe(1);
    expect(await count(id)).toBe(1);
  });

  it('GET latest: 404 before any payment; then status/expiresAt/amountSatang only', async () => {
    const { env: base, sent } = captureEnv();
    const e = withBank(base, makeBank());
    const { cookie, email } = await loginAs(e, sent);
    const id = await seedApp(email);
    const none = await latest(e, cookie, id);
    expect(none.status).toBe(404);
    expect(((await none.json()) as Json).error.code).toBe('NOT_FOUND');
    const created = (await (await post(e, cookie, id)).json()) as Json;
    const res = await latest(e, cookie, id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'PENDING', expiresAt: created.expiresAt, amountSatang: 50000 });
  });

  it('requires a session', async () => {
    const res = await fetchApp(env as unknown as Env, '/api/applications/x/payments', { method: 'POST', headers: { origin: WEB } });
    expect(res.status).toBe(401);
  });
});

describe('MockBankGateway', () => {
  const body = JSON.stringify({ eventId: 'e1', type: 'charge.succeeded', providerRef: 'PR1', paymentRef: 'P1', amountSatang: 50000, occurredAt: '2026-01-01T00:00:00Z' });
  const gw = () => new MockBankGateway(env as unknown as Env);
  const hook = async (b: string, ts: number, sigOver?: string) =>
    new Request('https://api.test/hook', {
      method: 'POST',
      headers: { 'X-Timestamp': String(ts), 'X-Signature': sigOver ?? (await signWebhook(env.WEBHOOK_SECRET, ts, b)) },
      body: b,
    });
  const now = () => Math.floor(Date.now() / 1000);

  it('verifyWebhook returns the parsed event for a valid signature', async () => {
    expect(await gw().verifyWebhook(await hook(body, now()))).toMatchObject({ eventId: 'e1', type: 'charge.succeeded', amountSatang: 50000 });
  });
  it('bad signature → 401 BAD_SIGNATURE', async () => {
    await expect(gw().verifyWebhook(await hook(body, now(), 'deadbeef'))).rejects.toMatchObject({ status: 401, code: 'BAD_SIGNATURE' });
    await expect(gw().verifyWebhook(await hook(body + ' ', now(), await signWebhook(env.WEBHOOK_SECRET, now(), body)))).rejects.toMatchObject({ code: 'BAD_SIGNATURE' });
  });
  it('old timestamp → 401 STALE_WEBHOOK', async () => {
    await expect(gw().verifyWebhook(await hook(body, now() - 400))).rejects.toMatchObject({ status: 401, code: 'STALE_WEBHOOK' });
  });
  it('cancelCharge: POST /charges/:ref/cancel with bearer; 200 → CANCELLED, 409 NOT_CANCELLABLE → NOT_CANCELLABLE', async () => {
    const bank = makeBank();
    const g = new MockBankGateway(withBank(env as unknown as Env, bank));
    bank.respond = async () => Response.json({ providerRef: 'PR1', status: 'CANCELLED' });
    expect(await g.cancelCharge('PR 1')).toBe('CANCELLED');
    expect(bank.calls[0]).toMatchObject({ path: '/charges/PR%201/cancel', method: 'POST', auth: 'Bearer test-mock-bank-key' });
    bank.respond = async () => Response.json({ error: 'NOT_CANCELLABLE' }, { status: 409 });
    expect(await g.cancelCharge('PR1')).toBe('NOT_CANCELLABLE');
  });
  it('cancelCharge: other errors → 502 GATEWAY_ERROR', async () => {
    const bank = makeBank();
    const g = new MockBankGateway(withBank(env as unknown as Env, bank));
    for (const r of [
      () => new Response('down', { status: 503 }),
      () => Response.json({ error: 'not found' }, { status: 404 }),
      () => Response.json({ error: 'other' }, { status: 409 }),
      () => Response.json({ status: 'PENDING' }),
      () => new Response('not json'),
    ]) {
      bank.respond = async () => r();
      await expect(g.cancelCharge('PR1')).rejects.toMatchObject({ status: 502, code: 'GATEWAY_ERROR' });
    }
    bank.respond = async () => { throw new Error('network'); };
    await expect(g.cancelCharge('PR1')).rejects.toMatchObject({ status: 502, code: 'GATEWAY_ERROR' });
  });
  it('getCharge accepts CANCELLED', async () => {
    const bank = makeBank();
    bank.respond = async () => Response.json({ providerRef: 'PR1', status: 'CANCELLED', amountSatang: 100 });
    expect(await new MockBankGateway(withBank(env as unknown as Env, bank)).getCharge('PR1')).toEqual({ status: 'CANCELLED', amountSatang: 100 });
  });
  it('validly signed but malformed body → 400', async () => {
    await expect(gw().verifyWebhook(await hook('not json', now()))).rejects.toMatchObject({ status: 400 });
    await expect(gw().verifyWebhook(await hook('{"eventId":"x"}', now()))).rejects.toMatchObject({ status: 400 });
  });
});
