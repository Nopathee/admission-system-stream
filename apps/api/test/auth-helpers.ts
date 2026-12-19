import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { app } from '../src/index';
import type { EmailMessage, Env } from '../src/env';

export const WEB = env.WEB_ORIGIN;
export const ADMIN = env.ADMIN_ORIGIN;

let ipSeq = 0;
/** Unique IP per call site so the burst Rate Limiting binding never couples tests. */
export function freshIp(): string {
  ipSeq++;
  return `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
}

let emailSeq = 0;
export function freshEmail(): string {
  emailSeq++;
  return `user${emailSeq}-${crypto.randomUUID().slice(0, 8)}@example.com`;
}

/** Env whose NOTIFY_QUEUE captures messages instead of sending them. */
export function captureEnv(): { env: Env; sent: EmailMessage[] } {
  const sent: EmailMessage[] = [];
  const queue = {
    async send(body: EmailMessage) {
      sent.push(body);
    },
    async sendBatch(msgs: Iterable<{ body: EmailMessage }>) {
      for (const m of msgs) sent.push(m.body);
    },
  } as unknown as Queue<EmailMessage>;
  return { env: { ...(env as unknown as Env), NOTIFY_QUEUE: queue }, sent };
}

export async function fetchApp(e: Env, path: string, init: RequestInit = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`https://api.test${path}`, init), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

export function postJson(
  e: Env,
  path: string,
  body: unknown,
  opts: { origin?: string | null; ip?: string; cookie?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const origin = opts.origin === undefined ? WEB : opts.origin;
  if (origin !== null) headers.origin = origin;
  headers['cf-connecting-ip'] = opts.ip ?? freshIp();
  if (opts.cookie) headers.cookie = opts.cookie;
  return fetchApp(e, path, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
}

export function requestOtp(e: Env, email: string, ip?: string): Promise<Response> {
  return postJson(e, '/api/auth/otp', { email, turnstileToken: 'test-pass' }, { ip });
}

export function verify(e: Env, email: string, code: string, ip?: string): Promise<Response> {
  return postJson(e, '/api/auth/verify', { email, code }, { ip });
}

export function codeFrom(msg: EmailMessage): string {
  const m = msg.text.match(/\b(\d{6})\b/);
  if (!m) throw new Error('no code in email');
  return m[1]!;
}

/** `__Host-sid=<token>` from a Set-Cookie header. */
export function sidCookie(res: Response): string {
  const sc = res.headers.get('set-cookie') ?? '';
  const m = sc.match(/__Host-sid=([^;]*)/);
  if (!m) throw new Error('no session cookie');
  return `__Host-sid=${m[1]}`;
}

/** Same 6-digit code but guaranteed wrong. */
export function wrongCode(code: string): string {
  return code === '000000' ? '111111' : '000000';
}

/** Logs a fresh applicant in through the real OTP flow; returns the session cookie. */
export async function loginAs(e: Env, sent: EmailMessage[], email: string = freshEmail()): Promise<{ email: string; cookie: string }> {
  const ip = freshIp();
  await requestOtp(e, email, ip);
  const code = codeFrom(sent.at(-1)!);
  const res = await verify(e, email, code, ip);
  if (res.status !== 200) throw new Error(`login failed: ${res.status}`);
  return { email, cookie: sidCookie(res) };
}
