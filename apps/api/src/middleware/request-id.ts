import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { metric } from '../lib/metrics';

/** Sets c.var.requestId, logs one JSON line per request (no PII: route pattern, never raw path/query). */
export const requestId: MiddlewareHandler<AppEnv> = async (c, next) => {
  const id = c.req.header('cf-ray') ?? crypto.randomUUID();
  c.set('requestId', id);
  c.set('actorKind', 'anonymous');
  const start = Date.now();
  try {
    await next();
  } finally {
    const ms = Date.now() - start;
    const status = c.res.status;
    const route = c.req.routePath;
    c.res.headers.set('x-request-id', id);
    console.log(
      JSON.stringify({ requestId: id, method: c.req.method, route, status, ms, actorKind: c.get('actorKind') }),
    );
    metric(c.env, 'request', { route, status, ms });
  }
};
