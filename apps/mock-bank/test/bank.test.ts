import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { env, applyD1Migrations, createExecutionContext } from 'cloudflare:test';
import { parseBillPaymentPayload, verifyWebhookSignature, type WebhookEvent } from '@adm/shared';
import worker from '../src/index';
import type { Env, WebhookJob } from '../src/env';

beforeAll(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
});
afterEach(() => vi.restoreAllMocks());

const ORIGIN = 'https://bank.test';
const AUTH = { Authorization: `Bearer ${env.API_KEY}`, 'Content-Type': 'application/json' };

function makeEnv() {
  const sent: WebhookJob[] = [];
  const e: Env = { ...env, WEBHOOK_JOBS: { send: async (m: WebhookJob) => void sent.push(m) } as unknown as Queue<WebhookJob> };
  return { e, sent };
}
async function req(path: string, init?: RequestInit, e: Env = env) {
  return worker.fetch(new Request(`${ORIGIN}${path}`, init), e, createExecutionContext());
}
let n = 0;
async function createCharge(e: Env = env, amountSatang = 150000) {
  n++;
  const res = await req('/charges', {
    method: 'POST', headers: AUTH,
    body: JSON.stringify({ paymentRef: `PAY${n}X${Date.now()}`, applicationCode: `APP${n}`, amountSatang, expiresAt: new Date(Date.now() + 900_000).toISOString() }),
  }, e);
  return { res, body: (await res.json()) as { providerRef: string; qrPayload: string } };
}
const uiPost = (path: string, body: unknown, e: Env, origin: string | null = ORIGIN) =>
  req(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) }, e);

describe('charges API', () => {
  it('rejects missing/wrong bearer with 401', async () => {
    const body = JSON.stringify({ paymentRef: 'P1', applicationCode: 'A1', amountSatang: 100, expiresAt: new Date().toISOString() });
    expect((await req('/charges', { method: 'POST', body })).status).toBe(401);
    expect((await req('/charges', { method: 'POST', body, headers: { Authorization: 'Bearer nope' } })).status).toBe(401);
    expect((await req('/charges/MBX')).status).toBe(401);
  });

  it('HEAD/other methods without bearer → 401', async () => {
    expect((await req('/charges/MBX', { method: 'HEAD' })).status).toBe(401);
    expect((await req('/charges', { method: 'HEAD' })).status).toBe(401);
    expect((await req('/charges/MBX', { method: 'DELETE' })).status).toBe(401);
  });

  it('missing/empty API_KEY → 401, never 500', async () => {
    for (const key of [undefined, '']) {
      const e = { ...env, API_KEY: key } as unknown as Env;
      for (const auth of ['Bearer ', 'Bearer x', '']) {
        const res = await req('/charges/MBX', { headers: { Authorization: auth } }, e);
        expect(res.status).toBe(401);
      }
    }
  });

  it('creates a charge whose QR parses back to ref2/amount', async () => {
    const { res, body } = await createCharge(env, 123456);
    expect(res.status).toBe(201);
    expect(body.providerRef).toMatch(/^MB[A-Z0-9]{16}$/);
    const parsed = parseBillPaymentPayload(body.qrPayload)!;
    expect(parsed.billerId).toBe(env.BILLER_ID);
    expect(parsed.ref1).toMatch(/^APP\d+$/);
    expect(parsed.ref2).toMatch(/^PAY\d+X\d+$/);
    expect(parsed.amountSatang).toBe(123456);
  });

  it('is idempotent on paymentRef', async () => {
    const payload = { paymentRef: 'PAYIDEM1', applicationCode: 'APPIDEM', amountSatang: 5000, expiresAt: new Date().toISOString() };
    const a = (await (await req('/charges', { method: 'POST', headers: AUTH, body: JSON.stringify(payload) })).json()) as { providerRef: string };
    const b = (await (await req('/charges', { method: 'POST', headers: AUTH, body: JSON.stringify(payload) })).json()) as { providerRef: string };
    expect(b.providerRef).toBe(a.providerRef);
  });

  it('validates input → 400', async () => {
    const res = await req('/charges', { method: 'POST', headers: AUTH, body: JSON.stringify({ paymentRef: 'bad ref', applicationCode: 'A', amountSatang: -1, expiresAt: 'x' }) });
    expect(res.status).toBe(400);
  });

  it('GET /charges/:ref returns status; 404 unknown', async () => {
    const { body } = await createCharge();
    const res = await req(`/charges/${body.providerRef}`, { headers: AUTH });
    expect(await res.json()).toEqual({ providerRef: body.providerRef, status: 'PENDING', amountSatang: 150000 });
    expect((await req('/charges/MBNOPE', { headers: AUTH })).status).toBe(404);
  });
});

describe('pay + webhooks', () => {
  it('pay success updates status and enqueues charge.succeeded', async () => {
    const { e, sent } = makeEnv();
    const { body } = await createCharge(e);
    const res = await uiPost(`/charges/${body.providerRef}/pay`, { outcome: 'success' }, e); // no bearer needed
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.badSignature).toBe(false);
    expect(sent[0]!.event).toMatchObject({ type: 'charge.succeeded', providerRef: body.providerRef, amountSatang: 150000 });
    const st = (await (await req(`/charges/${body.providerRef}`, { headers: AUTH })).json()) as { status: string };
    expect(st.status).toBe('SUCCEEDED');
    // already resolved → 409
    expect((await uiPost(`/charges/${body.providerRef}/pay`, { outcome: 'fail' }, e)).status).toBe(409);
  });

  it('pay fail → charge.failed / FAILED', async () => {
    const { e, sent } = makeEnv();
    const { body } = await createCharge(e);
    await uiPost(`/charges/${body.providerRef}/pay`, { outcome: 'fail' }, e);
    expect(sent[0]!.event.type).toBe('charge.failed');
  });

  it('UI POST rejects cross-origin or missing Origin with 403', async () => {
    const { e, sent } = makeEnv();
    const { body } = await createCharge(e);
    expect((await uiPost(`/charges/${body.providerRef}/pay`, { outcome: 'success' }, e, 'https://evil.test')).status).toBe(403);
    expect((await uiPost(`/charges/${body.providerRef}/pay`, { outcome: 'success' }, e, null)).status).toBe(403);
    expect(sent).toHaveLength(0);
  });

  it('concurrent pay: exactly one wins, one webhook job', async () => {
    const { e, sent } = makeEnv();
    const { body } = await createCharge(e);
    const rs = await Promise.all([
      uiPost(`/charges/${body.providerRef}/pay`, { outcome: 'success' }, e),
      uiPost(`/charges/${body.providerRef}/pay`, { outcome: 'success' }, e),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(sent).toHaveLength(1);
  });

  it('replay same reuses eventId; bad-signature flag set; replay before pay → 409', async () => {
    const { e, sent } = makeEnv();
    const { body } = await createCharge(e);
    expect((await uiPost(`/charges/${body.providerRef}/replay`, { mode: 'same' }, e)).status).toBe(409);
    await uiPost(`/charges/${body.providerRef}/pay`, { outcome: 'success' }, e);
    await uiPost(`/charges/${body.providerRef}/replay`, { mode: 'same' }, e);
    await uiPost(`/charges/${body.providerRef}/replay`, { mode: 'bad-signature' }, e);
    expect(sent).toHaveLength(3);
    expect(sent[1]!.event.eventId).toBe(sent[0]!.event.eventId);
    expect(sent[1]!.badSignature).toBe(false);
    expect(sent[2]!.badSignature).toBe(true);
  });

  it('expired charge can still be paid', async () => {
    const { e, sent } = makeEnv();
    const r = await req('/charges', { method: 'POST', headers: AUTH, body: JSON.stringify({ paymentRef: 'PAYEXP1', applicationCode: 'APPEXP', amountSatang: 100, expiresAt: '2020-01-01T00:00:00.000Z' }) }, e);
    const { providerRef } = (await r.json()) as { providerRef: string };
    expect((await uiPost(`/charges/${providerRef}/pay`, { outcome: 'success' }, e)).status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(await (await req('/')).text()).toContain('หมดอายุ');
  });

  it('form post redirects back to /', async () => {
    const { e } = makeEnv();
    const { body } = await createCharge(e);
    const res = await req(`/charges/${body.providerRef}/pay`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN }, body: 'outcome=success',
    }, e);
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/');
  });
});

describe('cancel (api → bank)', () => {
  const cancel = (ref: string, e: Env = env, headers: Record<string, string> = AUTH) =>
    req(`/charges/${ref}/cancel`, { method: 'POST', headers }, e);
  const statusOf = async (ref: string) => ((await (await req(`/charges/${ref}`, { headers: AUTH })).json()) as { status: string }).status;

  it('needs the bearer: none/wrong → 401 (even same-origin, like a UI post), charge untouched', async () => {
    const { body } = await createCharge();
    expect((await cancel(body.providerRef, env, {})).status).toBe(401);
    expect((await cancel(body.providerRef, env, { Authorization: 'Bearer nope' })).status).toBe(401);
    expect((await cancel(body.providerRef, env, { Origin: ORIGIN, 'Content-Type': 'application/json' })).status).toBe(401);
    expect((await req(`/charges/${body.providerRef}/cancel`, { method: 'GET' })).status).toBe(401);
    expect(await statusOf(body.providerRef)).toBe('PENDING');
  });

  it('PENDING → CANCELLED (200), GET shows CANCELLED; repeat → 200 idempotent; unknown → 404', async () => {
    const { body } = await createCharge();
    const r1 = await cancel(body.providerRef);
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ status: 'CANCELLED' });
    expect(await statusOf(body.providerRef)).toBe('CANCELLED');
    const r2 = await cancel(body.providerRef);
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ status: 'CANCELLED' });
    expect((await cancel('MBNOPE')).status).toBe(404);
  });

  it('SUCCEEDED or FAILED → 409 NOT_CANCELLABLE, status kept', async () => {
    const { e } = makeEnv();
    for (const outcome of ['success', 'fail']) {
      const { body } = await createCharge(e);
      await uiPost(`/charges/${body.providerRef}/pay`, { outcome }, e);
      const r = await cancel(body.providerRef, e);
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: 'NOT_CANCELLABLE' });
      expect(await statusOf(body.providerRef)).toBe(outcome === 'success' ? 'SUCCEEDED' : 'FAILED');
    }
  });

  it('paying a CANCELLED charge → 409 and no webhook job; UI shows ยกเลิกแล้ว without pay buttons', async () => {
    const { e, sent } = makeEnv();
    const { body } = await createCharge(e, 98700);
    await cancel(body.providerRef, e);
    expect((await uiPost(`/charges/${body.providerRef}/pay`, { outcome: 'success' }, e)).status).toBe(409);
    expect(sent).toHaveLength(0);
    expect(await statusOf(body.providerRef)).toBe('CANCELLED');
    const html = await (await req(`/pay?payload=${encodeURIComponent(body.qrPayload)}`)).text();
    expect(html).toContain('ยกเลิกแล้ว');
    expect(html).not.toContain(`/charges/${body.providerRef}/pay`);
  });

  it('concurrent cancel and pay: exactly one wins', async () => {
    const { e, sent } = makeEnv();
    const { body } = await createCharge(e);
    const [c, p] = await Promise.all([cancel(body.providerRef, e), uiPost(`/charges/${body.providerRef}/pay`, { outcome: 'success' }, e)]);
    const st = await statusOf(body.providerRef);
    if (st === 'CANCELLED') {
      expect([c.status, p.status]).toEqual([200, 409]);
      expect(sent).toHaveLength(0);
    } else {
      expect(st).toBe('SUCCEEDED');
      expect([c.status, p.status]).toEqual([409, 200]);
      expect(sent).toHaveLength(1);
    }
  });
});

describe('queue consumer', () => {
  const event: WebhookEvent = { eventId: 'EVT1', type: 'charge.succeeded', providerRef: 'MBX', paymentRef: 'PAY1', amountSatang: 100, occurredAt: '2026-12-20T00:00:00.000Z' };
  function batch(job: WebhookJob, attempts = 1) {
    const msg = { id: 'm1', body: job, attempts, ack: vi.fn(), retry: vi.fn() };
    return { msg, b: { queue: 'webhook-jobs', messages: [msg], ackAll: vi.fn(), retryAll: vi.fn() } as unknown as MessageBatch<WebhookJob> };
  }

  it('POSTs a signed webhook that verifies', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    const { msg, b } = batch({ event, badSignature: false });
    await worker.queue(b, env);
    const [url, init] = f.mock.calls[0]!;
    expect(String(url)).toBe(env.WEBHOOK_URL);
    const h = new Headers((init as RequestInit).headers);
    expect(h.get('X-Event-Id')).toBe('EVT1');
    const bodyText = (init as RequestInit).body as string;
    expect(JSON.parse(bodyText)).toEqual(event);
    const ts = Number(h.get('X-Timestamp'));
    expect(await verifyWebhookSignature(env.WEBHOOK_SECRET, ts, bodyText, h.get('X-Signature')!, Math.floor(Date.now() / 1000))).toBe('OK');
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it('bad-signature mode signs with a wrong secret', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok'));
    await worker.queue(batch({ event, badSignature: true }).b, env);
    const [, init] = f.mock.calls[0]!;
    const h = new Headers((init as RequestInit).headers);
    expect(await verifyWebhookSignature(env.WEBHOOK_SECRET, Number(h.get('X-Timestamp')), (init as RequestInit).body as string, h.get('X-Signature')!, Math.floor(Date.now() / 1000))).toBe('BAD_SIGNATURE');
  });

  it('500 → retry with backoff delay', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('boom', { status: 500 }));
    const { msg, b } = batch({ event, badSignature: false }, 2);
    await worker.queue(b, env);
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 20 });
    expect(msg.ack).not.toHaveBeenCalled();
  });

  it('4xx (e.g. bad-signature rejected) → ack, no retry', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('no', { status: 401 }));
    const { msg, b } = batch({ event, badSignature: true });
    await worker.queue(b, env);
    expect(msg.ack).toHaveBeenCalled();
    expect(msg.retry).not.toHaveBeenCalled();
  });

  it('network error → retry', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    const { msg, b } = batch({ event, badSignature: false }, 1);
    await worker.queue(b, env);
    expect(msg.retry).toHaveBeenCalledWith({ delaySeconds: 10 });
  });
});

describe('UI', () => {
  it('lists charges with buttons and escapes values', async () => {
    await env.DB.prepare('INSERT INTO charges (provider_ref, payment_ref, application_code, amount_satang, expires_at, qr_payload, created_at) VALUES (?,?,?,?,?,?,?)')
      .bind('MBUI1', 'PAYUI1', 'APP<b>UI', 250000, new Date(Date.now() + 900_000).toISOString(), 'x', new Date().toISOString()).run();
    const html = await (await req('/')).text();
    expect(html).toContain('จ่ายสำเร็จ');
    expect(html).toContain('จ่ายไม่สำเร็จ');
    expect(html).toContain('ส่ง webhook ซ้ำ');
    expect(html).toContain('ส่ง webhook ลายเซ็นผิด');
    expect(html).toContain('2,500.00');
    expect(html).not.toContain('APP<b>UI');
    expect(html).toContain('APP&lt;b&gt;UI');
  });

  it('/pay finds the charge from a pasted payload', async () => {
    const { body } = await createCharge(env, 77700);
    const html = await (await req(`/pay?payload=${encodeURIComponent(body.qrPayload)}`)).text();
    expect(html).toContain(body.providerRef);
    expect(html).toContain('777.00');
    const bad = await (await req('/pay?payload=garbage')).text();
    expect(bad).toContain('QR');
  });

  it('HTML pages send security headers; the CSP allows the inline <style> by its exact hash, no unsafe-inline, no script', async () => {
    for (const path of ['/', '/pay', '/pay?payload=garbage']) {
      const res = await req(path);
      expect(res.headers.get('content-type')).toContain('text/html');
      const html = await res.text();
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/\sstyle=/i); // no inline style attributes (a hash would not cover them)
      const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]!);
      expect(styles).toHaveLength(1);
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(styles[0]!)));
      const hash = `'sha256-${btoa(String.fromCharCode(...digest))}'`;
      const csp = res.headers.get('content-security-policy') ?? '';
      const directives = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v.join(' ')]));
      expect(directives['default-src']).toBe("'self'");
      expect(directives['style-src']).toBe(hash);
      expect(directives['script-src']).toBe("'none'");
      expect(directives['form-action']).toBe("'self'");
      expect(directives['frame-ancestors']).toBe("'none'");
      expect(directives['base-uri']).toBe("'none'");
      expect(directives['object-src']).toBe("'none'");
      expect(csp).not.toContain('unsafe-inline');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      // Not 'no-referrer': browsers then send `Origin: null` on the page's own form posts, which the same-origin guard rejects.
      expect(res.headers.get('referrer-policy')).toBe('same-origin');
    }
  });
});

it('runs with global_fetch_strictly_public: without it Cloudflare blocks the webhook fetch to the web Worker (error 1042)', () => {
  const { compatibilityFlags } = (globalThis as unknown as { Cloudflare: { compatibilityFlags: Record<string, boolean> } }).Cloudflare;
  expect(compatibilityFlags.global_fetch_strictly_public).toBe(true);
});
