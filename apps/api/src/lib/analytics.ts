import type { Env } from '../env';

/**
 * Reads the METRICS dataset back through the Analytics Engine SQL API
 * (`POST https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT_ID}/analytics_engine/sql`, bearer
 * CF_AE_TOKEN). Data-point layout: see lib/metrics.ts. Every reader returns null when the API is not
 * configured (local dev) or fails, and never throws.
 */
type AeEnv = Pick<Env, 'CF_ACCOUNT_ID' | 'CF_AE_TOKEN' | 'AE_DATASET'>;
type Row = Record<string, unknown>;

export type ErrorRate = { requests: number; errors: number };
export type TrendBucket = { t: string; requests: number; errors: number; p95Ms: number };
export const FUNNEL_EVENTS = ['otp_requested', 'application_submitted', 'payment_paid'] as const;
export type Funnel = Record<(typeof FUNNEL_EVENTS)[number], number>;
export type Trends = { available: true; minutes: number; buckets: TrendBucket[]; funnel: Funnel } | { available: false };

/**
 * Account, token and dataset all set. The dataset name is spliced into SQL, so it must also be a plain
 * identifier (it comes from config, never from a request).
 */
export function aeConfigured(env: AeEnv): boolean {
  return Boolean(env.CF_ACCOUNT_ID && env.CF_AE_TOKEN && /^[A-Za-z0-9_]+$/.test(env.AE_DATASET ?? ''));
}

/** One AE SQL fetch (one subrequest); null when unconfigured, on a non-2xx, a network error or a bad body. */

async function aeSql(env: AeEnv, sql: string): Promise<Row[] | null> {
  if (!aeConfigured(env)) return null;
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(env.CF_ACCOUNT_ID!)}/analytics_engine/sql`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.CF_AE_TOKEN}` },
      body: sql,
    });
    if (!res.ok) {
      console.error(JSON.stringify({ level: 'error', msg: 'ae_query_failed', status: res.status }));
      return null;
    }
    const body = (await res.json()) as { data?: unknown };
    return Array.isArray(body.data) ? (body.data as Row[]) : null;
  } catch (err) {
    console.error(JSON.stringify({ level: 'error', msg: 'ae_query_failed', errorName: (err as Error).name }));
    return null;
  }
}

/** AE returns UInt64 sums as strings; anything unparsable counts as 0. */
const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** `2026-12-20 10:05:00` (AE DateTime, UTC) → ISO string. */
const isoTime = (v: unknown): string => {
  const d = new Date(`${String(v).replace(' ', 'T')}${/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z'}`);
  return Number.isNaN(d.getTime()) ? String(v) : d.toISOString();
};

const BUCKET_MS = 5 * 60_000;

/**
 * Every 5-minute bucket from the one holding `now − minutes` to the one holding `now` (epoch-aligned,
 * as toStartOfInterval is), with AE's buckets filled in and empty ones zero. AE buckets off the grid
 * (clock skew) are kept. Sorted by time.
 */
function zeroFill(rows: TrendBucket[], minutes: number, now: Date): TrendBucket[] {
  const byT = new Map(rows.map((r) => [r.t, r]));
  const end = Math.floor(now.getTime() / BUCKET_MS) * BUCKET_MS;
  for (let t = Math.floor((now.getTime() - minutes * 60_000) / BUCKET_MS) * BUCKET_MS; t <= end; t += BUCKET_MS) {
    const iso = new Date(t).toISOString();
    if (!byT.has(iso)) byT.set(iso, { t: iso, requests: 0, errors: 0, p95Ms: 0 });
  }
  return [...byT.values()].sort((a, b) => a.t.localeCompare(b.t));
}

/** Weighted by _sample_interval so sampled data points still count fully. */
const REQUESTS = 'SUM(_sample_interval)';
const ERRORS = 'SUM(IF(double2 >= 500, _sample_interval, 0))';

/** Requests and 5xx responses (`request` data points) in the last 5 minutes; null if unavailable. One fetch. */
export async function queryErrorRate(env: AeEnv): Promise<ErrorRate | null> {
  if (!aeConfigured(env)) return null;
  const rows = await aeSql(
    env,
    `SELECT ${REQUESTS} AS requests, ${ERRORS} AS errors FROM ${env.AE_DATASET}
     WHERE index1 = 'request' AND timestamp > NOW() - INTERVAL '5' MINUTE`,
  );
  if (!rows) return null;
  return { requests: num(rows[0]?.requests), errors: num(rows[0]?.errors) };
}

/**
 * Last `minutes` minutes: per-5-minute buckets of requests / 5xx / p95 latency (empty ones zero-filled), and funnel event counts.
 * Two fetches in parallel; either failing → { available: false }.
 */
export async function queryTrends(env: AeEnv, minutes: number, now: Date = new Date()): Promise<Trends> {
  if (!aeConfigured(env) || !Number.isInteger(minutes)) return { available: false };
  const ds = env.AE_DATASET;
  const since = `timestamp > NOW() - INTERVAL '${minutes}' MINUTE`;
  const [buckets, funnel] = await Promise.all([
    aeSql(
      env,
      `SELECT toStartOfInterval(timestamp, INTERVAL '5' MINUTE) AS t, ${REQUESTS} AS requests, ${ERRORS} AS errors,
              quantileExactWeighted(0.95)(double1, _sample_interval) AS p95Ms
       FROM ${ds} WHERE index1 = 'request' AND ${since}
       GROUP BY t ORDER BY t`,
    ),
    aeSql(
      env,
      `SELECT index1 AS event, ${REQUESTS} AS n FROM ${ds}
       WHERE index1 IN (${FUNNEL_EVENTS.map((e) => `'${e}'`).join(', ')}) AND ${since}
       GROUP BY event`,
    ),
  ]);
  if (!buckets || !funnel) return { available: false };
  const f = Object.fromEntries(FUNNEL_EVENTS.map((e) => [e, 0])) as Funnel;
  for (const r of funnel) {
    const e = String(r.event);
    if ((FUNNEL_EVENTS as readonly string[]).includes(e)) f[e as keyof Funnel] = num(r.n);
  }
  return {
    available: true,
    minutes,
    buckets: zeroFill(buckets.map((r) => ({ t: isoTime(r.t), requests: num(r.requests), errors: num(r.errors), p95Ms: num(r.p95Ms) })), minutes, now),
    funnel: f,
  };
}
