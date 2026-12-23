import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { eq } from 'drizzle-orm';
import type { AppEnv } from '../env';
import { programs } from '../db/schema';
import { currentRound } from '../services/applications';

export const publicRoutes = new Hono<AppEnv>();

export const PROGRAMS_KEY = 'programs:active';

publicRoutes.get('/programs', async (c) => {
  const cached = await c.env.CACHE.get(PROGRAMS_KEY);
  if (cached) return c.body(cached, 200, { 'content-type': 'application/json' });
  const rows = await drizzle(c.env.DB)
    .select({ id: programs.id, faculty: programs.faculty, name: programs.name, feeSatang: programs.feeSatang, seats: programs.seats })
    .from(programs)
    .where(eq(programs.active, true));
  const json = JSON.stringify(rows);
  // Answer first: the cache write must not add latency, and a failed one only means the next request reads D1 again.
  c.executionCtx.waitUntil(
    c.env.CACHE.put(PROGRAMS_KEY, json, { expirationTtl: 60 }).catch(() => console.warn(JSON.stringify({ msg: 'programs_cache_write_failed' }))),
  );
  return c.body(json, 200, { 'content-type': 'application/json' });
});

publicRoutes.get('/rounds/current', async (c) => {
  const r = await currentRound(c.env);
  if (!r) return c.json(null);
  return c.json({ id: r.id, name: r.name, phase: r.phase, opensAt: r.opensAt, closesAt: r.closesAt, announceAt: r.announceAt, confirmDeadline: r.confirmDeadline });
});
