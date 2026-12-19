import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';

export const securityHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  const h = c.res.headers;
  h.set('content-security-policy', "default-src 'none'; frame-ancestors 'none'");
  h.set('x-content-type-options', 'nosniff');
  h.set('strict-transport-security', 'max-age=63072000; includeSubDomains');
  h.set('referrer-policy', 'no-referrer');
  h.set('cache-control', 'no-store');
};
