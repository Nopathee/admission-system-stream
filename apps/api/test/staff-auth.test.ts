import { describe, it, expect, beforeEach, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';
import './helpers';
import { captureEnv, fetchApp, loginAs } from './auth-helpers';
import { ADMIN_EMAIL, REVIEWER, accessToken, resetStaffData, staffFetch } from './staff-helpers';
import type { Json } from './staff-helpers';

describe('staff auth (Cloudflare Access JWT)', () => {
  beforeEach(() => resetStaffData());

  it('no Cf-Access-Jwt-Assertion header → 401 UNAUTHENTICATED', async () => {
    const { env: e } = captureEnv();
    const res = await fetchApp(e, '/api/admin/me');
    expect(res.status).toBe(401);
    expect(((await res.json()) as Json).error.code).toBe('UNAUTHENTICATED');
    // Unknown admin paths are not probe-able without a token either.
    expect((await fetchApp(e, '/api/admin/nope')).status).toBe(401);
  });

  it('token with wrong aud / wrong issuer / expired / foreign key / no email → 401', async () => {
    const { env: e } = captureEnv();
    const other = await generateKeyPair('ES256', { extractable: true });
    const foreign = JSON.stringify({ ...(await exportJWK(other.privateKey)), kid: 'test-access-key', alg: 'ES256' });
    const bad = [
      await accessToken(ADMIN_EMAIL, { aud: 'someone-else' }),
      await accessToken(ADMIN_EMAIL, { iss: 'https://evil.cloudflareaccess.com' }),
      await accessToken(ADMIN_EMAIL, { exp: Math.floor(Date.now() / 1000) - 600 }),
      await accessToken(ADMIN_EMAIL, { privateJwk: foreign }),
      await accessToken(null),
      'not-a-jwt',
    ];
    for (const token of bad) {
      const res = await staffFetch(e, { token }, 'GET', '/api/admin/me');
      expect(res.status, token.slice(0, 20)).toBe(401);
    }
  });

  it('valid token but email not in staff → 403 FORBIDDEN', async () => {
    const { env: e } = captureEnv();
    const res = await staffFetch(e, 'stranger@uni.test', 'GET', '/api/admin/me');
    expect(res.status).toBe(403);
    expect(((await res.json()) as Json).error.code).toBe('FORBIDDEN');
  });

  it('valid staff token → identity from the email claim, case-insensitive', async () => {
    const { env: e } = captureEnv();
    const res = await staffFetch(e, 'Reviewer@UNI.test', 'GET', '/api/admin/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ email: REVIEWER, role: 'reviewer' });
  });

  it('reviewer calling admin routes → 403; admin → allowed', async () => {
    const { env: e } = captureEnv();
    for (const [method, path, body] of [
      ['GET', '/api/admin/rounds', undefined],
      ['POST', '/api/admin/rounds/r1/announce', {}],
      ['POST', '/api/admin/programs', { faculty: 'f', name: 'n', feeSatang: 1, seats: 1 }],
      ['GET', '/api/admin/inbox', undefined],
    ] as const) {
      const res = await staffFetch(e, REVIEWER, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect((await staffFetch(e, ADMIN_EMAIL, 'GET', '/api/admin/rounds')).status).toBe(200);
    // admin inherits reviewer rights
    expect((await staffFetch(e, ADMIN_EMAIL, 'GET', '/api/admin/applications')).status).toBe(200);
  });

  it('valid applicant cookie but no JWT on /api/admin/* → 401', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    const res = await fetchApp(e, '/api/admin/applications', { headers: { cookie } });
    expect(res.status).toBe(401);
  });

  it('the test JWKS is ignored outside ENVIRONMENT=test (team certs are fetched instead)', async () => {
    const { env: e } = captureEnv();
    const token = await accessToken(ADMIN_EMAIL, { iss: 'https://team-x.cloudflareaccess.com' });
    const staging = { ...e, ENVIRONMENT: 'staging' as const, ACCESS_TEAM_DOMAIN: 'team-x.cloudflareaccess.com' };
    expect((await staffFetch({ ...staging, ENVIRONMENT: 'test' }, { token }, 'GET', '/api/admin/me')).status).toBe(200);
    // The team's real certs don't contain the test key → 401, never 200.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ keys: [] }));
    try {
      const res = await staffFetch(staging, { token }, 'GET', '/api/admin/me');
      expect(res.status).toBe(401);
      expect(fetchSpy).toHaveBeenCalled();
      expect(String(fetchSpy.mock.calls[0]![0])).toBe('https://team-x.cloudflareaccess.com/cdn-cgi/access/certs');
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
