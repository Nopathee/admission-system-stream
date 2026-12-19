import type { MiddlewareHandler } from 'hono';
import { createLocalJWKSet, createRemoteJWKSet, jwtVerify } from 'jose';
import type { JWTVerifyGetKey } from 'jose';
import type { AppEnv, Env, StaffRole } from '../env';
import { ApiError } from '../lib/errors';

const RANK: Record<StaffRole, number> = { reviewer: 1, admin: 2 };

/** One JWKS per team domain per isolate, so the certs are fetched once and cached by jose. */
const remoteJwks = new Map<string, JWTVerifyGetKey>();
const localJwks = new Map<string, JWTVerifyGetKey>();

/** Cloudflare Access signs with RS256; the per-run test key is ES256 and is accepted only in the test branch. */
const ACCESS_ALGS = ['RS256'];
const TEST_ALGS = ['ES256'];

function isTestJwks(env: Env): boolean {
  return env.ENVIRONMENT === 'test' && !!env.ACCESS_TEST_JWKS;
}

function jwksFor(env: Env): JWTVerifyGetKey {
  // Test runner only: ENVIRONMENT is 'test' solely in vitest bindings; every wrangler env sets another value.
  if (isTestJwks(env) && env.ACCESS_TEST_JWKS) {
    let k = localJwks.get(env.ACCESS_TEST_JWKS);
    if (!k) {
      k = createLocalJWKSet(JSON.parse(env.ACCESS_TEST_JWKS));
      localJwks.set(env.ACCESS_TEST_JWKS, k);
    }
    return k;
  }
  let k = remoteJwks.get(env.ACCESS_TEAM_DOMAIN);
  if (!k) {
    k = createRemoteJWKSet(new URL(`https://${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`));
    remoteJwks.set(env.ACCESS_TEAM_DOMAIN, k);
  }
  return k;
}

/** Verifies the Access JWT; returns the lowercased email claim, or null if the token is not acceptable. */
async function accessEmail(env: Env, token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, jwksFor(env), {
      audience: env.ACCESS_AUD,
      issuer: `https://${env.ACCESS_TEAM_DOMAIN}`,
      algorithms: isTestJwks(env) ? TEST_ALGS : ACCESS_ALGS,
    });
    return typeof payload.email === 'string' && payload.email.length > 0 ? payload.email.toLowerCase() : null;
  } catch {
    return null;
  }
}

/**
 * Cloudflare Access JWT (`Cf-Access-Jwt-Assertion`) → `staff` row → c.var.staff.
 * Missing/invalid token → 401 UNAUTHENTICATED; not staff or role below `minRole` → 403 FORBIDDEN.
 * Re-used on nested routes: once c.var.staff is set, only the role is checked.
 */
export function staffAuth(minRole: StaffRole): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    let staff = c.get('staff');
    if (!staff) {
      const token = c.req.header('cf-access-jwt-assertion');
      if (!token) throw new ApiError(401, 'UNAUTHENTICATED');
      const email = await accessEmail(c.env, token);
      if (!email) throw new ApiError(401, 'UNAUTHENTICATED');
      const row = await c.env.DB.prepare('SELECT role FROM staff WHERE lower(email) = ?').bind(email).first<{ role: StaffRole }>();
      if (!row || !Object.hasOwn(RANK, row.role)) throw new ApiError(403, 'FORBIDDEN');
      staff = { email, role: row.role };
      c.set('staff', staff);
      c.set('actorKind', 'staff');
    }
    if (RANK[staff.role] < RANK[minRole]) throw new ApiError(403, 'FORBIDDEN');
    await next();
  };
}
