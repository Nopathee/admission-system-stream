import { Hono } from 'hono';
import type { AppEnv } from '../../env';
import { pageParams } from '../../lib/paging';

/** Admin audit log viewer. Mounted under /api/admin behind staffAuth('admin'). */
export const adminAuditRoutes = new Hono<AppEnv>();

const parse = (s: unknown) => (typeof s === 'string' ? JSON.parse(s) : null);

adminAuditRoutes.get('/audit', async (c) => {
  const { page, limit, offset } = pageParams(c);
  const entityId = c.req.query('entityId');
  const w = entityId ? 'WHERE entity_id = ?' : '';
  const binds = entityId ? [entityId] : [];
  const [count, rows] = await c.env.DB.batch<Record<string, unknown>>([
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM audit_logs ${w}`).bind(...binds),
    c.env.DB.prepare(
      `SELECT id, actor, action, entity, entity_id AS entityId, before, after, created_at AS createdAt
       FROM audit_logs ${w} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    ).bind(...binds, limit, offset),
  ]);
  const items = rows!.results.map((r) => ({ ...r, before: parse(r.before), after: parse(r.after) }));
  return c.json({ items, page, pageSize: limit, total: Number(count!.results[0]?.n ?? 0) });
});
