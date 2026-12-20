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
    expect(await res.json()).toEqual({ email: REVIEWER, role: 'reviewer', demoMode: true });
  });

  it('/me reports demoMode only when DEMO_MODE is exactly "true" (the admin SPA shows demo buttons from it)', async () => {
    const { env: e } = captureEnv();
    for (const v of ['false', 'TRUE', '1', '']) {
      const res = await staffFetch({ ...e, DEMO_MODE: v } as typeof e, ADMIN_EMAIL, 'GET', '/api/admin/me');
      expect(((await res.json()) as Json).demoMode, v).toBe(false);
    }
    const on = await staffFetch({ ...e, DEMO_MODE: 'true' }, ADMIN_EMAIL, 'GET', '/api/admin/me');
    expect(await on.json()).toEqual({ email: ADMIN_EMAIL, role: 'admin', demoMode: true });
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

  it('outside ENVIRONMENT=test: team certs are fetched, the test key/ES256 is refused, RS256 from the certs works', async () => {
    const { env: e } = captureEnv();
    const domain = 'team-x.cloudflareaccess.com';
    const staging = { ...e, ENVIRONMENT: 'staging' as const, ACCESS_TEAM_DOMAIN: domain };
    const rs = await generateKeyPair('RS256', { extractable: true });
    const rsPublic = { ...(await exportJWK(rs.publicKey)), kid: 'team-key', alg: 'RS256', use: 'sig' };
    const rsPrivate = JSON.stringify({ ...(await exportJWK(rs.privateKey)), kid: 'team-key', alg: 'RS256' });
    // The certs endpoint also lists the test public key: it must still be refused (ES256 not allowed).
    const testPublic = (JSON.parse(e.ACCESS_TEST_JWKS!) as { keys: object[] }).keys;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ keys: [rsPublic, ...testPublic] }));
    try {
      const esToken = await accessToken(ADMIN_EMAIL, { iss: `https://${domain}` });
      // Same ES256 token is fine in the test branch…
      expect((await staffFetch({ ...staging, ENVIRONMENT: 'test' }, { token: esToken }, 'GET', '/api/admin/me')).status).toBe(200);
      // …but not against the real Access path.
      expect((await staffFetch(staging, { token: esToken }, 'GET', '/api/admin/me')).status).toBe(401);

      const rsToken = await accessToken(ADMIN_EMAIL, { iss: `https://${domain}`, alg: 'RS256', kid: 'team-key', privateJwk: rsPrivate });
      const ok = await staffFetch(staging, { token: rsToken }, 'GET', '/api/admin/me');
      expect(ok.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalled();
      expect(String(fetchSpy.mock.calls[0]![0])).toBe(`https://${domain}/cdn-cgi/access/certs`);
      // And the RS256 team token is refused in the test branch (only the test alg there).
      expect((await staffFetch({ ...staging, ENVIRONMENT: 'test' }, { token: rsToken }, 'GET', '/api/admin/me')).status).toBe(401);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
