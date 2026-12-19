import type { Env } from '../env';

export type HealthResult = { ok: boolean; checks: { d1: boolean; kv: boolean; r2: boolean } };

async function probe(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch {
    return false;
  }
}

/** Binding calls runHealthChecks makes: one each to D1, KV and R2. */
export const HEALTH_CHECK_CALLS = 3;

export async function runHealthChecks(env: Pick<Env, 'DB' | 'CACHE' | 'FILES'>): Promise<HealthResult> {
  const [d1, kv, r2] = await Promise.all([
    probe(() => env.DB.prepare('SELECT 1').first()),
    probe(() => env.CACHE.get('health-probe')),
    probe(() => env.FILES.head('health-probe')),
  ]);
  return { ok: d1 && kv && r2, checks: { d1, kv, r2 } };
}
