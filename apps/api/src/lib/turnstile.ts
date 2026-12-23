import type { Env } from '../env';

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TEST_TOKEN = 'test-pass';

/** Verifies a Turnstile token. The test-token shortcut exists only when ENVIRONMENT === 'test'. */
export async function verifyTurnstile(
  env: Pick<Env, 'ENVIRONMENT' | 'TURNSTILE_SECRET'>,
  token: string,
  ip: string,
): Promise<boolean> {
  if (env.ENVIRONMENT === 'test') return token === TEST_TOKEN;
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET);
  form.append('response', token);
  if (ip) form.append('remoteip', ip);
  try {
    const res = await fetch(SITEVERIFY, { method: 'POST', body: form });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: unknown };
    return data.success === true;
  } catch {
    return false;
  }
}
