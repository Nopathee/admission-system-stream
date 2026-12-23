import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../env';
import { ApiError } from '../lib/errors';
import { sha256Hex } from '../lib/crypto';
import { readSessionToken } from '../lib/session';

/** Resolves the `__Host-sid` cookie to an unexpired session → c.var.applicant, else 401 UNAUTHENTICATED. */
export const applicantAuth: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = readSessionToken(c.req.header('cookie'));
  if (!token) throw new ApiError(401, 'UNAUTHENTICATED');
  const row = await c.env.DB.prepare(
    `SELECT a.id AS id, a.email AS email FROM sessions s JOIN applicants a ON a.id = s.applicant_id
     WHERE s.id_hash = ? AND s.expires_at > ?`,
  )
    .bind(await sha256Hex(token), new Date().toISOString())
    .first<{ id: string; email: string }>();
  if (!row) throw new ApiError(401, 'UNAUTHENTICATED');
  c.set('applicant', { id: row.id, email: row.email });
  c.set('actorKind', 'applicant');
  await next();
};
