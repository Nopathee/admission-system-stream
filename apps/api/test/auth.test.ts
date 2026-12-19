import { describe, it, expect, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import './helpers';
import {
  captureEnv, codeFrom, fetchApp, freshEmail, freshIp, postJson, requestOtp, sidCookie, verify, wrongCode, WEB, ADMIN,
} from './auth-helpers';
import { hitCounter } from '../src/lib/rate-limit';
import { verifyTurnstile } from '../src/lib/turnstile';
import { onError } from '../src/lib/errors';
import type { AppEnv, Env } from '../src/env';

type ErrBody = { error: { code: string } };

async function login(e: Env, sent: { text: string }[], email: string) {
  expect((await requestOtp(e, email)).status).toBe(202);
  const code = codeFrom(sent.at(-1) as never);
  return { code };
}

afterEach(() => vi.restoreAllMocks());

describe('POST /api/auth/otp', () => {
  it('→ 202 {ok:true} and queues a Thai email with a 6-digit code and TTL', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    const res = await requestOtp(e, email);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(email);
    expect(sent[0]!.subject).toBe('รหัสเข้าสู่ระบบรับสมัคร');
    expect(sent[0]!.text).toMatch(/\b\d{6}\b/);
    expect(sent[0]!.text).toContain(`${env.OTP_TTL_MINUTES} นาที`);
  });

  it('stores only an HMAC of the code, never the code', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    await requestOtp(e, email);
    const code = codeFrom(sent[0]!);
    const row = await env.DB.prepare('SELECT code_hash FROM otp_challenges WHERE email = ?').bind(email).first<{ code_hash: string }>();
    expect(row!.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.code_hash).not.toContain(code);
  });

  it('unknown and known email give identical response bodies', async () => {
    const { env: e, sent } = captureEnv();
    const known = freshEmail();
    const { code } = await login(e, sent, known);
    expect((await verify(e, known, code)).status).toBe(200);

    const r1 = await requestOtp(e, known);
    const r2 = await requestOtp(e, freshEmail());
    expect(r1.status).toBe(r2.status);
    expect(await r1.text()).toBe(await r2.text());
  });

  it('6th OTP request in an hour for the same email → 429 RATE_LIMITED', async () => {
    const { env: e } = captureEnv();
    const email = freshEmail();
    for (let i = 0; i < 5; i++) expect((await requestOtp(e, email)).status).toBe(202);
    const res = await requestOtp(e, email);
    expect(res.status).toBe(429);
    expect(((await res.json()) as ErrBody).error.code).toBe('RATE_LIMITED');
  });

  it('burst limit per IP (Rate Limiting binding) → 429 RATE_LIMITED', async () => {
    const { env: e } = captureEnv();
    const ip = freshIp();
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await requestOtp(e, freshEmail(), ip)).status);
    expect(statuses.slice(0, 5)).toEqual([202, 202, 202, 202, 202]);
    expect(statuses[5]).toBe(429);
  });

  it('bad Turnstile token → 400 TURNSTILE_FAILED and nothing queued', async () => {
    const { env: e, sent } = captureEnv();
    const res = await postJson(e, '/api/auth/otp', { email: freshEmail(), turnstileToken: 'nope' });
    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrBody).error.code).toBe('TURNSTILE_FAILED');
    expect(sent).toHaveLength(0);
  });

  it('invalid body → 400; malformed JSON → 400 BAD_REQUEST', async () => {
    const { env: e } = captureEnv();
    expect((await postJson(e, '/api/auth/otp', { email: 'not-an-email', turnstileToken: 'test-pass' })).status).toBe(400);
    const res = await postJson(e, '/api/auth/otp', '{not json');
    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrBody).error.code).toBe('BAD_REQUEST');
  });

  it('a new OTP request invalidates the previous code', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    await requestOtp(e, email);
    const first = codeFrom(sent[0]!);
    await requestOtp(e, email);
    const second = codeFrom(sent[1]!);
    if (first !== second) {
      const r = await verify(e, email, first);
      expect(r.status).toBe(400);
    }
    expect((await verify(e, email, second)).status).toBe(200);
  });
});

describe('POST /api/auth/verify + session', () => {
  it('right code → 200 + __Host-sid cookie; /api/me returns email', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    const { code } = await login(e, sent, email);
    const res = await verify(e, email, code);
    expect(res.status).toBe(200);
    const sc = res.headers.get('set-cookie')!;
    expect(sc).toMatch(/^__Host-sid=[A-Za-z0-9_-]{40,};/);
    for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/', 'Max-Age=86400']) expect(sc).toContain(part);

    const me = await fetchApp(e, '/api/me', { headers: { cookie: sidCookie(res) } });
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ email });
  });

  it('session stored as sha256 of the token, not the token', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    const { code } = await login(e, sent, email);
    const token = sidCookie(await verify(e, email, code)).split('=')[1]!;
    const hit = await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id_hash = ?').bind(token).first<{ n: number }>();
    expect(hit!.n).toBe(0);
  });

  it('code cannot be used twice', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    const { code } = await login(e, sent, email);
    expect((await verify(e, email, code)).status).toBe(200);
    expect((await verify(e, email, code)).status).toBe(400);
  });

  it('5 wrong codes then right code → 429 TOO_MANY_ATTEMPTS', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    const { code } = await login(e, sent, email);
    for (let i = 0; i < 5; i++) {
      const r = await verify(e, email, wrongCode(code));
      expect(r.status).toBe(400);
      expect(((await r.json()) as ErrBody).error.code).toBe('INVALID_CODE');
    }
    const res = await verify(e, email, code);
    expect(res.status).toBe(429);
    expect(((await res.json()) as ErrBody).error.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('5 parallel wrong attempts then right code → still 429 (atomic counter)', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    const { code } = await login(e, sent, email);
    await Promise.all(Array.from({ length: 5 }, () => verify(e, email, wrongCode(code))));
    const res = await verify(e, email, code);
    expect(res.status).toBe(429);
    expect(((await res.json()) as ErrBody).error.code).toBe('TOO_MANY_ATTEMPTS');
  });

  it('expired OTP → 400 INVALID_CODE', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    const { code } = await login(e, sent, email);
    await env.DB.prepare('UPDATE otp_challenges SET expires_at = ? WHERE email = ?')
      .bind(new Date(Date.now() - 1000).toISOString(), email).run();
    const res = await verify(e, email, code);
    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrBody).error.code).toBe('INVALID_CODE');
  });

  it('verify for an email with no challenge → 400 INVALID_CODE', async () => {
    const { env: e } = captureEnv();
    const res = await verify(e, freshEmail(), '123456');
    expect(res.status).toBe(400);
    expect(((await res.json()) as ErrBody).error.code).toBe('INVALID_CODE');
  });

  it('logging in twice reuses the same applicant', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    let { code } = await login(e, sent, email);
    await verify(e, email, code);
    ({ code } = await login(e, sent, email));
    await verify(e, email, code);
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM applicants WHERE email = ?').bind(email).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it('expired session → 401', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    const { code } = await login(e, sent, email);
    const cookie = sidCookie(await verify(e, email, code));
    await env.DB.prepare(
      'UPDATE sessions SET expires_at = ? WHERE applicant_id = (SELECT id FROM applicants WHERE email = ?)',
    ).bind(new Date(Date.now() - 1000).toISOString(), email).run();
    expect((await fetchApp(e, '/api/me', { headers: { cookie } })).status).toBe(401);
  });

  it('logout deletes the session; /api/me → 401 UNAUTHENTICATED', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    const { code } = await login(e, sent, email);
    const cookie = sidCookie(await verify(e, email, code));
    const out = await postJson(e, '/api/auth/logout', {}, { cookie });
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
    const me = await fetchApp(e, '/api/me', { headers: { cookie } });
    expect(me.status).toBe(401);
    expect(((await me.json()) as ErrBody).error.code).toBe('UNAUTHENTICATED');
  });

  it('/api/me without cookie → 401', async () => {
    const { env: e } = captureEnv();
    expect((await fetchApp(e, '/api/me')).status).toBe(401);
    expect((await fetchApp(e, '/api/me', { headers: { cookie: '__Host-sid=garbage' } })).status).toBe(401);
  });
});

describe('originCheck', () => {
  it('POST without Origin → 403 BAD_ORIGIN', async () => {
    const { env: e, sent } = captureEnv();
    const res = await postJson(e, '/api/auth/otp', { email: freshEmail(), turnstileToken: 'test-pass' }, { origin: null });
    expect(res.status).toBe(403);
    expect(((await res.json()) as ErrBody).error.code).toBe('BAD_ORIGIN');
    expect(sent).toHaveLength(0);
  });

  it('POST with foreign Origin → 403 BAD_ORIGIN', async () => {
    const { env: e } = captureEnv();
    for (const origin of ['https://evil.example', ADMIN]) {
      const res = await postJson(e, '/api/auth/otp', { email: freshEmail(), turnstileToken: 'test-pass' }, { origin });
      expect(res.status).toBe(403);
      expect(((await res.json()) as ErrBody).error.code).toBe('BAD_ORIGIN');
    }
  });

  it('/api/admin/* requires ADMIN_ORIGIN', async () => {
    const { env: e } = captureEnv();
    const bad = await postJson(e, '/api/admin/anything', {}, { origin: WEB });
    expect(bad.status).toBe(403);
    const ok = await postJson(e, '/api/admin/anything', {}, { origin: ADMIN });
    expect(ok.status).toBe(401); // passes the origin check, then staff auth (no Access JWT)
  });

  it('GET is not origin-checked', async () => {
    const { env: e } = captureEnv();
    expect((await fetchApp(e, '/api/health')).status).toBe(200);
  });
});

describe('hitCounter', () => {
  it('allows `limit` hits per window then blocks; resets after window', async () => {
    const key = `t:${crypto.randomUUID()}`;
    const results: boolean[] = [];
    for (let i = 0; i < 4; i++) results.push(await hitCounter(env.DB, key, 3, 3600));
    expect(results).toEqual([true, true, true, false]);
    await env.DB.prepare('UPDATE rate_counters SET window_start = window_start - 3600 WHERE key = ?').bind(key).run();
    expect(await hitCounter(env.DB, key, 3, 3600)).toBe(true);
  });
});

describe('verifyTurnstile', () => {
  it('test env accepts only the test token, without network', async () => {
    const f = vi.spyOn(globalThis, 'fetch');
    expect(await verifyTurnstile(env, 'test-pass', '1.2.3.4')).toBe(true);
    expect(await verifyTurnstile(env, 'other', '1.2.3.4')).toBe(false);
    expect(f).not.toHaveBeenCalled();
  });

  it('non-test env calls siteverify with the secret and never honours the test token', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      expect(String(input)).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
      const body = init!.body as FormData;
      const ok = body.get('secret') === env.TURNSTILE_SECRET && body.get('response') === 'real-token' && body.get('remoteip') === '1.2.3.4';
      return Response.json({ success: ok });
    });
    const prod = { ...env, ENVIRONMENT: 'production' } as Env;
    expect(await verifyTurnstile(prod, 'real-token', '1.2.3.4')).toBe(true);
    expect(await verifyTurnstile(prod, 'test-pass', '1.2.3.4')).toBe(false);
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('ENVIRONMENT=development: test-pass is rejected when siteverify says no', async () => {
    const f = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ success: false }));
    expect(await verifyTurnstile({ ...env, ENVIRONMENT: 'development' } as Env, 'test-pass', '1.2.3.4')).toBe(false);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('test runs with ENVIRONMENT=test from vitest bindings', () => {
    expect(env.ENVIRONMENT).toBe('test');
  });

  it('siteverify network failure → false', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('down'));
    expect(await verifyTurnstile({ ...env, ENVIRONMENT: 'staging' } as Env, 'x', '1.2.3.4')).toBe(false);
  });
});

describe('onError', () => {
  it('HTTPException keeps its status with a generic code', async () => {
    const a = new Hono<AppEnv>();
    a.onError(onError);
    a.get('/bad', () => { throw new HTTPException(400, { message: 'Malformed JSON in request body' }); });
    a.get('/teapot', () => { throw new HTTPException(418); });
    const r1 = await a.request('/bad', {}, env);
    expect(r1.status).toBe(400);
    expect(((await r1.json()) as ErrBody).error.code).toBe('BAD_REQUEST');
    const r2 = await a.request('/teapot', {}, env);
    expect(r2.status).toBe(418);
    expect(((await r2.json()) as ErrBody).error.code).toBe('HTTP_ERROR');
  });
});
