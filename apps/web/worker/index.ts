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
 * Path segments after fully percent-decoding, resolving `.`/`..`, dropping empty segments (`//`) and
 * lowercasing — so `/API//%61dmin/./x` and `/api/admin/x` compare equal. Null if the encoding is malformed
 * or still changing after MAX_DECODE_PASSES.
 */
export function normalizedSegments(pathname: string): string[] | null {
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
    else out.push(seg.toLowerCase());
  }
  return out;
}

/** `/api/admin` and below, including matrix-style `admin;x`. */
function isAdminPath(segs: string[]): boolean {
  return segs[0] === 'api' && segs[1] !== undefined && segs[1].split(';')[0] === 'admin';
}

function jsonError(status: number, code: string, message: string): Response {
  const res = Response.json({ error: { code, message } }, { status });
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  res.headers.set('cache-control', 'no-store');
  return res;
}

async function proxyToApi(request: Request, env: Env): Promise<Response> {
  // Copy into a mutable request. CF-Connecting-IP passes through unchanged: on Cloudflare the edge
  // overwrites any client-sent value, so it is the real client IP the api rate-limits on.
  const forwarded = new Request(request);
  // Access identity is meaningful only on the admin Worker; never let an applicant-side caller supply one.
  forwarded.headers.delete('cf-access-jwt-assertion');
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
    const segs = normalizedSegments(new URL(request.url).pathname);
    if (segs === null) return jsonError(400, 'BAD_REQUEST', 'Bad Request');

    if (segs[0] === 'api') {
      if (isAdminPath(segs)) return jsonError(404, 'NOT_FOUND', 'Not Found');
      return proxyToApi(request, env);
    }

    // Normally unreachable (run_worker_first is /api/* only; dist/_headers covers assets), but if the
    // Worker does see an asset request, serve it with the same headers.
    const asset = await env.ASSETS.fetch(request);
    const res = new Response(asset.body, asset);
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
    return res;
  },
} satisfies ExportedHandler<Env>;
