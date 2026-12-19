import { Hono } from 'hono';
import type { AppEnv } from '../../env';
import { pageParams } from '../../lib/paging';

/** Simulated mailbox (every email the system sends). Mounted under /api/admin behind staffAuth('admin'). */
export const adminInboxRoutes = new Hono<AppEnv>();

adminInboxRoutes.get('/inbox', async (c) => {
  const { page, limit, offset } = pageParams(c);
  const to = c.req.query('to')?.trim().toLowerCase();
  const w = to ? 'WHERE lower(to_email) = ?' : '';
  const binds = to ? [to] : [];
  const [count, rows] = await c.env.DB.batch<Record<string, unknown>>([
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM dev_inbox ${w}`).bind(...binds),
    c.env.DB.prepare(
      `SELECT id, to_email AS "to", subject, body, created_at AS createdAt FROM dev_inbox ${w}
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).bind(...binds, limit, offset),
  ]);
  return c.json({ items: rows!.results, page, pageSize: limit, total: Number(count!.results[0]?.n ?? 0) });
});
