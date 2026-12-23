import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { runHealthChecks } from '../lib/health';

export { runHealthChecks };

export const health = new Hono<AppEnv>().get('/health', async (c) => {
  const r = await runHealthChecks(c.env);
  if (r.ok) return c.json(r, 200);
  return c.json({ ...r, failing: Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k) }, 503);
});
