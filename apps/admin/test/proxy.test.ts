import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import worker, { type Env } from '../worker/index';
import { CSP, SECURITY_HEADERS, renderHeadersFile } from '../worker/security-headers';

const BASE = 'https://admin.test';
const JWT = 'eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6InN0YWZmQHVuaS50ZXN0In0.sig';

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

describe('/api/admin/* is forwarded to the API service binding', () => {
  it('forwards /api/admin/dashboard/live with the Access JWT header intact', async () => {
    const res = await call('/api/admin/dashboard/live', { headers: { 'Cf-Access-Jwt-Assertion': JWT } });
    expect(res.status).toBe(200);
    const echo = (await res.json()) as Echo;
    expect(echo).toMatchObject({ stub: 'api', method: 'GET', path: '/api/admin/dashboard/live' });
    expect(echo.headers['cf-access-jwt-assertion']).toBe(JWT);
  });

  it('forwards CF-Connecting-IP and the query string', async () => {
    const res = await call('/api/admin/applications?status=VERIFIED&page=2', { headers: { 'CF-Connecting-IP': '203.0.113.7' } });
    const echo = (await res.json()) as Echo;
    expect(echo.search).toBe('?status=VERIFIED&page=2');
    expect(echo.headers['cf-connecting-ip']).toBe('203.0.113.7');
  });

  it('forwards method, body, origin and content-type; passes the status back', async () => {
    const res = await call('/api/admin/created', {
      method: 'POST',
      headers: { origin: 'http://localhost:5174', 'content-type': 'application/json', 'cf-access-jwt-assertion': JWT },
      body: JSON.stringify({ a: 1 }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('x-upstream')).toBe('api');
    const echo = (await res.json()) as Echo;
    expect(echo).toMatchObject({ method: 'POST', path: '/api/admin/created', body: '{"a":1}' });
    expect(echo.headers.origin).toBe('http://localhost:5174');
    expect(echo.headers['content-type']).toBe('application/json');
    expect(echo.headers['cf-access-jwt-assertion']).toBe(JWT);
  });

  it('does not forward cookies (the api authenticates staff by the Access header only)', async () => {
    const res = await call('/api/admin/me', { headers: { cookie: 'CF_Authorization=x; other=y', 'cf-access-jwt-assertion': JWT } });
    const echo = (await res.json()) as Echo;
    expect(echo.headers.cookie).toBeUndefined();
    expect(echo.headers['cf-access-jwt-assertion']).toBe(JWT);
  });

  // Matched after the same normalisation as web (decode, collapse, lowercase); forwarded under the canonical
  // /api/admin prefix so the api sees exactly the path the proxy decided on. Case after the prefix is kept
  // (document kinds are upper-case, ids are opaque).
  for (const [path, forwardedAs] of [
    ['/api/admin', '/api/admin'],
    ['/api/admin/', '/api/admin'],
    ['/api/%61dmin/x', '/api/admin/x'],
    ['/api/%2561dmin/x', '/api/admin/x'],
    ['/API/Admin/me', '/api/admin/me'],
    ['/api//admin///me', '/api/admin/me'],
    ['//api/./admin/me', '/api/admin/me'],
    ['/api/x/../admin/me', '/api/admin/me'],
    ['/api/admin/applications/AbC-1/documents/PHOTO', '/api/admin/applications/AbC-1/documents/PHOTO'],
    ['/api/admin/inbox/a%20b', '/api/admin/inbox/a%20b'],
  ] as const) {
    it(`${path} → forwarded as ${forwardedAs}`, async () => {
      const res = await call(path, { headers: { 'cf-access-jwt-assertion': JWT } });
      expect(res.status).toBe(200);
      const echo = (await res.json()) as Echo;
      expect(echo.path).toBe(forwardedAs);
      expect(echo.headers['cf-access-jwt-assertion']).toBe(JWT);
    });
  }

  it('API responses carry no-sniff and HSTS (headers re-wrapped, not mutated in place)', async () => {
    const res = await call('/api/admin/me');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('strict-transport-security')).toContain('max-age=');
  });

  it('502 when the API binding throws', async () => {
    const API = { fetch: async () => { throw new Error('down'); } } as unknown as Fetcher;
    const res = await call('/api/admin/me', undefined, { API });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('BAD_GATEWAY');
  });
});

describe('every other /api/* path is 404 (never reaches the api)', () => {
  const variants = [
    '/api',
    '/api/',
    '/api/programs',
    '/api/health',
    '/api/me',
    '/api/auth/otp',
    '/api/webhooks/mock-bank',
    '/api/applications/mine',
    '/api/admin/../programs',
    '/api/admin/%2e%2e/programs',
    '/api/admin/x/../../programs',
    '/api/admin%2F..%2Fprograms',
    '/API/programs',
    '/api/administrator',
    '/api/admins/x',
    '/api/admin;x/applications',
  ];
  for (const path of variants) {
    it(`404 for ${path}`, async () => {
      const res = await call(path, { headers: { 'cf-access-jwt-assertion': JWT } });
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain('"stub":"api"');
    });
  }

  it('404 for mutations too', async () => {
    const res = await call('/api/auth/otp', { method: 'POST', body: '{}' });
    expect(res.status).toBe(404);
  });

  it('400 on malformed percent-encoding instead of guessing', async () => {
    const res = await call('/api/%zzadmin/x');
    expect(res.status).toBe(400);
  });
});

describe('non-API requests (assets)', () => {
  it('serves from ASSETS with security headers and CSP', async () => {
    const { ASSETS, hits } = fakeAssets();
    const res = await call('/applications/123', undefined, { ASSETS });
    expect(hits).toEqual(['/applications/123']);
    expect(res.status).toBe(200);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(res.headers.get(k), k).toBe(v);
  });

  it('CSP is strict: self only, blob: just for document image previews, no inline/eval, no framing', () => {
    expect(CSP).toContain("default-src 'self'");
    expect(CSP).toContain("script-src 'self'");
    expect(CSP).toContain("style-src 'self'");
    expect(CSP).toContain("img-src 'self' data: blob:");
    expect(CSP).toContain("object-src 'none'");
    expect(CSP).toContain("frame-src 'none'");
    expect(CSP).toContain("frame-ancestors 'none'");
    expect(CSP).not.toContain('unsafe-inline');
    expect(CSP).not.toContain('unsafe-eval');
    expect(CSP).not.toMatch(/https?:/);
  });

  it('blob: is allowed for images only: never for frames, objects, scripts or navigation targets', () => {
    // PDFs are download-only in the SPA, so no directive other than img-src needs blob:.
    const directives = CSP.split('; ').filter((d) => d.includes('blob:'));
    expect(directives).toEqual(["img-src 'self' data: blob:"]);
    expect(CSP).toContain("frame-src 'none'");
    expect(CSP).toContain("object-src 'none'");
  });

  it('_headers file applies the same headers to every static asset', () => {
    const lines = renderHeadersFile().split('\n');
    expect(lines[0]).toBe('/*');
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(lines).toContain(`  ${k}: ${v}`);
  });
});
