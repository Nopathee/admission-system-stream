import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import worker, { type Env } from '../worker/index';
import { SECURITY_HEADERS, renderHeadersFile } from '../worker/security-headers';

const BASE = 'https://web.test';

type Echo = { stub: string; method: string; path: string; search: string; headers: Record<string, string>; body: string | null };

/** Fake static-assets binding: records whether it was hit. */
function fakeAssets() {
  const hits: string[] = [];
  const ASSETS = {
    fetch: async (input: RequestInfo | URL) => {
      hits.push(new URL(input instanceof Request ? input.url : String(input)).pathname);
      return new Response('<!doctype html><title>spa</title>', { headers: { 'content-type': 'text/html' } });
    },
  } as unknown as Fetcher;
  return { ASSETS, hits };
}

async function call(path: string, init?: RequestInit, extra?: Partial<Env>): Promise<Response> {
  const e: Env = { API: env.API, ASSETS: fakeAssets().ASSETS, ...extra };
  const req = new Request(`${BASE}${path}`, init) as Request<unknown, IncomingRequestCfProperties>;
  return worker.fetch(req, e);
}

describe('/api/admin/* is never proxied', () => {
  const variants = [
    '/api/admin',
    '/api/admin/',
    '/api/admin/x',
    '/api/admin/applications?x=1',
    '/API/admin/x',
    '/api/ADMIN/x',
    '/Api/Admin',
    '/api/%61dmin/x',
    '/api/%41DMIN/x',
    '/api/%2561dmin/x', // double-encoded
    '/api//admin/x',
    '/api///admin',
    '//api/admin/x',
    '/api/./admin/x',
    '/api/x/../admin/x',
    '/api/%2e/admin/x',
    '/api/x/%2e%2e/admin/x',
    '/api%2Fadmin/x',
    '/api/admin%2Fx',
    '/api/admin;x/applications',
  ];
  for (const path of variants) {
    it(`404 for ${path}`, async () => {
      const res = await call(path, { headers: { 'cf-access-jwt-assertion': 'stolen' } });
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain('"stub":"api"');
    });
  }

  it('404 for mutations too', async () => {
    const res = await call('/api/admin/rounds', { method: 'POST', body: '{}' });
    expect(res.status).toBe(404);
  });

  it('does not block look-alike non-admin paths', async () => {
    for (const path of ['/api/administrator', '/api/applications/admin', '/api/admins']) {
      const res = await call(path);
      expect(res.status, path).toBe(200);
      expect(((await res.json()) as Echo).stub).toBe('api');
    }
  });

  it('400 on malformed percent-encoding instead of guessing', async () => {
    const res = await call('/api/%zzadmin/x');
    expect(res.status).toBe(400);
  });
});

describe('/api/* is forwarded to the API service binding', () => {
  it('forwards /api/health', async () => {
    const res = await call('/api/health?verbose=1');
    expect(res.status).toBe(200);
    const echo = (await res.json()) as Echo;
    expect(echo).toMatchObject({ stub: 'api', method: 'GET', path: '/api/health', search: '?verbose=1' });
  });

  it('strips Cf-Access-Jwt-Assertion (any case) from the forwarded request', async () => {
    const res = await call('/api/health', { headers: { 'Cf-Access-Jwt-Assertion': 'forged.jwt.value', 'x-keep': 'yes' } });
    const echo = (await res.json()) as Echo;
    expect(echo.headers['cf-access-jwt-assertion']).toBeUndefined();
    expect(echo.headers['x-keep']).toBe('yes');
  });

  it('forwards CF-Connecting-IP unchanged', async () => {
    const res = await call('/api/auth/otp', { method: 'POST', headers: { 'CF-Connecting-IP': '203.0.113.7' }, body: '{}' });
    const echo = (await res.json()) as Echo;
    expect(echo.headers['cf-connecting-ip']).toBe('203.0.113.7');
  });

  it('forwards method, body, cookie and origin; passes status and set-cookie back', async () => {
    const res = await call('/api/created', {
      method: 'POST',
      headers: { origin: 'http://localhost:5173', cookie: '__Host-sid=t', 'content-type': 'application/json' },
      body: JSON.stringify({ a: 1 }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('set-cookie')).toContain('__Host-sid=abc');
    expect(res.headers.get('x-upstream')).toBe('api');
    const echo = (await res.json()) as Echo;
    expect(echo).toMatchObject({ method: 'POST', body: '{"a":1}' });
    expect(echo.headers.origin).toBe('http://localhost:5173');
    expect(echo.headers.cookie).toBe('__Host-sid=t');
  });

  it('forwards the webhook path (mock-bank reaches the api only through web)', async () => {
    const res = await call('/api/webhooks/mock-bank', { method: 'POST', body: '{}' });
    expect(((await res.json()) as Echo).path).toBe('/api/webhooks/mock-bank');
  });

  it('API responses carry no-sniff and HSTS (headers re-wrapped, not mutated in place)', async () => {
    const res = await call('/api/health');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('strict-transport-security')).toContain('max-age=');
  });
});

describe('non-API requests (assets)', () => {
  it('serves from ASSETS with security headers and CSP', async () => {
    const { ASSETS, hits } = fakeAssets();
    const res = await call('/apply', undefined, { ASSETS });
    expect(hits).toEqual(['/apply']);
    expect(res.status).toBe(200);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(res.headers.get(k), k).toBe(v);
    const csp = res.headers.get('content-security-policy')!;
    expect(csp).toContain("script-src 'self' https://challenges.cloudflare.com");
    expect(csp).toContain('frame-src https://challenges.cloudflare.com');
    expect(csp).toContain("img-src 'self' data:");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('strict-transport-security')).toContain('max-age=');
  });

  it('_headers file applies the same headers to every static asset', () => {
    const file = renderHeadersFile();
    const lines = file.split('\n');
    expect(lines[0]).toBe('/*');
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(lines).toContain(`  ${k}: ${v}`);
  });
});
