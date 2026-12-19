import { Hono } from 'hono';
import { otpRequestSchema, otpVerifySchema } from '@adm/shared';
import type { AppEnv } from '../env';
import { ApiError } from '../lib/errors';
import { readJson } from '../lib/body';
import { hmacHex, randomToken, sha256Hex, timingSafeEqual } from '../lib/crypto';
import { hitCounter } from '../lib/rate-limit';
import { verifyTurnstile } from '../lib/turnstile';
import { enqueueEmail } from '../lib/notify';
import { metric } from '../lib/metrics';
import { applicantAuth } from '../middleware/applicant-auth';
import { SESSION_TTL_SEC, clearSessionCookie, readSessionToken, sessionCookie } from '../lib/session';

const MAX_ATTEMPTS = 5;
const OTP_EMAIL_LIMIT = 5;
const OTP_IP_LIMIT = 20;
const HOUR = 3600;

export const OTP_EMAIL_SUBJECT = 'รหัสเข้าสู่ระบบรับสมัคร';

export function otpEmailText(code: string, ttlMinutes: string): string {
  return [
    `รหัสเข้าสู่ระบบของคุณคือ ${code}`,
    `รหัสนี้จะหมดอายุใน ${ttlMinutes} นาที`,
    'หากคุณไม่ได้ขอรหัสนี้ ไม่ต้องดำเนินการใด ๆ',
  ].join('\n');
}

/** Uniform 6-digit code (rejection sampling, no modulo bias). */
function sixDigitCode(): string {
  const LIMIT = 4_294_000_000; // largest multiple of 1e6 ≤ 2^32
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0]! < LIMIT) return String(buf[0]! % 1_000_000).padStart(6, '0');
  }
}

const normEmail = (e: string) => e.trim().toLowerCase();
const clientIp = (h: string | undefined) => h ?? 'unknown';

export const auth = new Hono<AppEnv>()
  .post('/auth/otp', async (c) => {
    const body = await readJson(c, otpRequestSchema);
    const email = normEmail(body.email);
    const ip = clientIp(c.req.header('cf-connecting-ip'));

    if (!(await verifyTurnstile(c.env, body.turnstileToken, ip))) throw new ApiError(400, 'TURNSTILE_FAILED');

    const burst = await c.env.OTP_RATE.limit({ key: ip });
    if (!burst.success) throw new ApiError(429, 'RATE_LIMITED');
    if (!(await hitCounter(c.env.DB, `otp:email:${email}`, OTP_EMAIL_LIMIT, HOUR))) throw new ApiError(429, 'RATE_LIMITED');
    if (!(await hitCounter(c.env.DB, `otp:ip:${ip}`, OTP_IP_LIMIT, HOUR))) throw new ApiError(429, 'RATE_LIMITED');

    const code = sixDigitCode();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + Number(c.env.OTP_TTL_MINUTES) * 60_000).toISOString();
    const codeHash = await hmacHex(c.env.HASH_PEPPER, `${email}:${code}`);
    await c.env.DB.batch([
      // A new request invalidates every older unconsumed challenge for this email.
      c.env.DB.prepare('UPDATE otp_challenges SET consumed_at = ? WHERE email = ? AND consumed_at IS NULL').bind(
        now.toISOString(),
        email,
      ),
      c.env.DB.prepare(
        'INSERT INTO otp_challenges (id, email, code_hash, attempts, expires_at) VALUES (?, ?, ?, 0, ?)',
      ).bind(crypto.randomUUID(), email, codeHash, expiresAt),
    ]);
    await enqueueEmail(c.env, { to: email, subject: OTP_EMAIL_SUBJECT, text: otpEmailText(code, c.env.OTP_TTL_MINUTES) });
    metric(c.env, 'otp_requested');
    // Same body whether or not the email belongs to an existing applicant.
    return c.json({ ok: true }, 202);
  })

  .post('/auth/verify', async (c) => {
    const body = await readJson(c, otpVerifySchema);
    const email = normEmail(body.email);
    const db = c.env.DB;
    const nowIso = new Date().toISOString();

    const ch = await db
      .prepare(
        `SELECT id, code_hash FROM otp_challenges
         WHERE email = ? AND consumed_at IS NULL AND expires_at > ?
         ORDER BY expires_at DESC LIMIT 1`,
      )
      .bind(email, nowIso)
      .first<{ id: string; code_hash: string }>();
    if (!ch) {
      metric(c.env, 'otp_failed', { label: 'no_challenge' });
      throw new ApiError(400, 'INVALID_CODE');
    }

    // Atomic: each attempt (right or wrong) must win a slot before the code is compared.
    const slot = await db
      .prepare('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ? AND attempts < ? RETURNING attempts')
      .bind(ch.id, MAX_ATTEMPTS)
      .first<{ attempts: number }>();
    if (!slot) {
      metric(c.env, 'otp_failed', { label: 'too_many_attempts' });
      throw new ApiError(429, 'TOO_MANY_ATTEMPTS');
    }

    const hash = await hmacHex(c.env.HASH_PEPPER, `${email}:${body.code}`);
    if (!timingSafeEqual(hash, ch.code_hash)) {
      metric(c.env, 'otp_failed', { label: 'wrong_code' });
      throw new ApiError(400, 'INVALID_CODE');
    }

    const consumed = await db
      .prepare('UPDATE otp_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL RETURNING id')
      .bind(nowIso, ch.id)
      .first<{ id: string }>();
    if (!consumed) throw new ApiError(400, 'INVALID_CODE');

    const applicant = await db
      .prepare(
        `INSERT INTO applicants (id, email, created_at) VALUES (?, ?, ?)
         ON CONFLICT(email) DO UPDATE SET email = excluded.email
         RETURNING id`,
      )
      .bind(crypto.randomUUID(), email, nowIso)
      .first<{ id: string }>();

    const token = randomToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_SEC * 1000).toISOString();
    await db
      .prepare('INSERT INTO sessions (id_hash, applicant_id, expires_at) VALUES (?, ?, ?)')
      .bind(await sha256Hex(token), applicant!.id, expiresAt)
      .run();

    c.header('set-cookie', sessionCookie(token));
    return c.json({ ok: true }, 200);
  })

  .post('/auth/logout', async (c) => {
    const token = readSessionToken(c.req.header('cookie'));
    if (token) await c.env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(await sha256Hex(token)).run();
    c.header('set-cookie', clearSessionCookie());
    return c.json({ ok: true }, 200);
  })

  .get('/me', applicantAuth, (c) => c.json({ email: c.get('applicant').email }));
