import { env } from 'cloudflare:test';
import { SignJWT, importJWK } from 'jose';
import type { Env } from '../src/env';
import { encryptPII } from '../src/lib/crypto';
import { ADMIN, fetchApp } from './auth-helpers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>;

export const REVIEWER = 'reviewer@uni.test';
export const ADMIN_EMAIL = 'admin@uni.test';
export const NATIONAL_ID = '1101700230708';

/** Mints a Cloudflare Access-style JWT signed with the per-run test key. */
export async function accessToken(
  email: string | null,
  o: { aud?: string; iss?: string; exp?: string | number; privateJwk?: string; alg?: string; kid?: string } = {},
): Promise<string> {
  const alg = o.alg ?? 'ES256';
  const key = await importJWK(JSON.parse(o.privateJwk ?? env.TEST_ACCESS_PRIVATE_JWK), alg);
  return new SignJWT(email === null ? {} : { email })
    .setProtectedHeader({ alg, kid: o.kid ?? 'test-access-key' })
    .setIssuer(o.iss ?? `https://${env.ACCESS_TEAM_DOMAIN}`)
    .setAudience(o.aud ?? env.ACCESS_AUD)
    .setIssuedAt()
    .setExpirationTime(o.exp ?? '5m')
    .sign(key);
}

export async function staffFetch(
  e: Env,
  who: string | { token: string },
  method: string,
  path: string,
  body?: unknown,
  extra: Record<string, string> = {},
): Promise<Response> {
  const token = typeof who === 'string' ? await accessToken(who) : who.token;
  const headers: Record<string, string> = { 'cf-access-jwt-assertion': token, origin: ADMIN, ...extra };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetchApp(e, path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

const TABLES = [
  'documents', 'applications', 'applicants', 'audit_logs', 'rounds', 'programs', 'reviews', 'payments',
  'webhook_events', 'alerts', 'dev_inbox', 'staff', 'sessions', 'otp_challenges',
];

/** Clean slate: program prog-cs (fee 50000, `seats` seats), round r1 in `phase`, one reviewer + one admin. */
export async function resetStaffData(o: { phase?: string; seats?: number } = {}): Promise<void> {
  for (const t of TABLES) await env.DB.prepare(`DELETE FROM ${t}`).run();
  for (const obj of (await env.FILES.list()).objects) await env.FILES.delete(obj.key);
  await env.CACHE.delete('programs:active');
  await env.DB.prepare(`INSERT INTO programs (id, faculty, name, fee_satang, seats, active) VALUES ('prog-cs','วิทยาศาสตร์','วิทยาการคอมพิวเตอร์',50000,?,1)`)
    .bind(o.seats ?? 100)
    .run();
  await env.DB.prepare(
    `INSERT INTO rounds (id, name, opens_at, closes_at, announce_at, confirm_deadline, phase) VALUES ('r1','รอบ 1','2026-01-01T00:00:00Z','2026-02-01T00:00:00Z','2026-03-01T00:00:00Z','2026-04-01T00:00:00Z',?)`,
  ).bind(o.phase ?? 'REVIEW').run();
  await env.DB.prepare(`INSERT INTO staff (email, role) VALUES (?, 'reviewer'), (?, 'admin')`).bind(REVIEWER, ADMIN_EMAIL).run();
}

let seq = 0;
/** Applicant + application in r1 with encrypted national id. */
export async function seedApplication(
  status: string,
  o: { result?: 'ADMIT' | 'REJECT'; nationalId?: string; roundId?: string } = {},
): Promise<{ appId: string; code: string; email: string; applicantId: string }> {
  seq++;
  const applicantId = crypto.randomUUID();
  const email = `app${seq}-${applicantId.slice(0, 6)}@example.com`;
  await env.DB.prepare('INSERT INTO applicants (id, email, created_at) VALUES (?,?,?)').bind(applicantId, email, new Date().toISOString()).run();
  const appId = crypto.randomUUID();
  const code = `APP${String(seq).padStart(8, '0')}`;
  const nid = o.nationalId ?? mkNationalId(seq);
  await env.DB.prepare(
    `INSERT INTO applications (id, code, round_id, applicant_id, program_id, status, first_name, last_name, national_id_enc, national_id_hash, phone, result, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
    .bind(appId, code, o.roundId ?? 'r1', applicantId, 'prog-cs', status, 'สมชาย', 'ใจดี', await encryptPII(env, nid), `hash-${appId}`, '0812345678', o.result ?? null, new Date().toISOString())
    .run();
  return { appId, code, email, applicantId };
}

/** Valid Thai national id derived from n. */
export function mkNationalId(n: number): string {
  const first12 = `11017${String(n).padStart(7, '0')}`;
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(first12[i]) * (13 - i);
  return first12 + String((11 - (sum % 11)) % 10);
}

export async function q<T = Json>(sql: string, ...binds: unknown[]): Promise<T | null> {
  return env.DB.prepare(sql).bind(...binds).first<T>();
}

export async function all<T = Json>(sql: string, ...binds: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...binds).all<T>()).results;
}

/** env.DB whose first batch() runs `hook` just before it: simulates a concurrent write landing in between. */
export function dbWithBeforeFirstBatch(hook: () => Promise<void>): D1Database {
  let fired = false;
  return new Proxy(env.DB, {
    get(t, p) {
      if (p === 'batch') {
        return async (stmts: D1PreparedStatement[]) => {
          if (!fired) {
            fired = true;
            await hook();
          }
          return t.batch(stmts);
        };
      }
      const v = Reflect.get(t, p, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}
