import { HSTS, SECURITY_HEADERS } from './security-headers';

export interface Env {
  /** api Worker (workers_dev: false): reachable only through this service binding. */
  API: Fetcher;
  /** Static assets (the built SPA). */
  ASSETS: Fetcher;
}

/** Decoding passes before a path is considered hostile (each pass peels one layer of %-encoding). */
const MAX_DECODE_PASSES = 4;

/**
 * Path segments after fully percent-decoding, resolving `.`/`..` and dropping empty segments (`//`).
 * Same rules as apps/web/worker/index.ts, except that case is kept here: matching lowercases, but the
 * rest of the path is forwarded as written (document kinds are upper-case). Null if the encoding is
 * malformed or still changing after MAX_DECODE_PASSES.
 */
export function decodedSegments(pathname: string): string[] | null {
  let p = pathname;
  for (let i = 0; ; i++) {
    let d: string;
    try {
      d = decodeURIComponent(p);
    } catch {
      return null;
    }
    if (d === p) break;
    if (i === MAX_DECODE_PASSES) return null;
    p = d;
  }
  const out: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out;
}

/** Exactly `/api/admin` and below (case-insensitive, after normalisation). `admin;x` is not admin. */
function isAdminPath(segs: string[]): boolean {
  return segs[0]?.toLowerCase() === 'api' && segs[1]?.toLowerCase() === 'admin';
}

function jsonError(status: number, code: string, message: string): Response {
  const res = Response.json({ error: { code, message } }, { status });
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  res.headers.set('cache-control', 'no-store');
  return res;
}

async function proxyToApi(request: Request, segs: string[], env: Env): Promise<Response> {
  // Forward under the canonical prefix the match was made on, so the api routes exactly the path
  // this Worker decided is admin (no second, different interpretation of an encoded path).
  const url = new URL(request.url);
  url.pathname = ['/api/admin', ...segs.slice(2).map(encodeURIComponent)].join('/');
  // Cf-Access-Jwt-Assertion (added by Access in front of this Worker) and CF-Connecting-IP pass through
  // unchanged. Cookies are dropped: the api authenticates staff by the Access header only.
  const forwarded = new Request(url, request);
  forwarded.headers.delete('cookie');
  let upstream: Response;
  try {
    upstream = await env.API.fetch(forwarded);
  } catch {
    return jsonError(502, 'BAD_GATEWAY', 'Bad Gateway');
  }
  // Service-binding responses have immutable headers: re-wrap before touching them.
  const res = new Response(upstream.body, upstream);
  res.headers.set('x-content-type-options', 'nosniff');
  res.headers.set('strict-transport-security', HSTS);
  return res;
}

export default {
  async fetch(request, env): Promise<Response> {
    const segs = decodedSegments(new URL(request.url).pathname);
    if (segs === null) return jsonError(400, 'BAD_REQUEST', 'Bad Request');

    if (segs[0]?.toLowerCase() === 'api') {
      // Only the staff API is reachable through this Worker; applicant routes and webhooks are web's.
      if (isAdminPath(segs)) return proxyToApi(request, segs, env);
      return jsonError(404, 'NOT_FOUND', 'Not Found');
    }

    // Normally unreachable (run_worker_first is /api/* only; dist/_headers covers assets), but if the
    // Worker does see an asset request, serve it with the same headers.
    const asset = await env.ASSETS.fetch(request);
    const res = new Response(asset.body, asset);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
    return res;
  },
} satisfies ExportedHandler<Env>;
