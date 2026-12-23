import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { ApiError } from '../lib/errors';

const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * CSRF guard: mutating requests must carry the Origin of the app that owns the route —
 * ADMIN_ORIGIN for /api/admin/*, WEB_ORIGIN for everything else. Webhooks are exempt
 * (server-to-server, authenticated by signature).
 */
export const originCheck: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (UNSAFE.has(c.req.method)) {
    const path = c.req.path;
    if (!path.startsWith('/api/webhooks/')) {
      const expected = path === '/api/admin' || path.startsWith('/api/admin/') ? c.env.ADMIN_ORIGIN : c.env.WEB_ORIGIN;
      if (c.req.header('origin') !== expected) throw new ApiError(403, 'BAD_ORIGIN');
    }
  }
  await next();
};
