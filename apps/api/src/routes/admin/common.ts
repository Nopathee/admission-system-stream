import type { Context, MiddlewareHandler } from 'hono';
import type { Actor } from '@adm/shared';
import type { AppEnv } from '../../env';
import { ApiError } from '../../lib/errors';

export function staffActorOf(c: Context<AppEnv>): Actor {
  const s = c.get('staff');
  return { kind: 'staff', email: s.email, role: s.role };
}

/** Demo-only routes exist only when DEMO_MODE is exactly 'true'; otherwise they are 404. */
export const demoOnly: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.env.DEMO_MODE !== 'true') throw new ApiError(404, 'NOT_FOUND');
  await next();
};
