import type { Env } from '../src/env';

/** Proxies `o` so each call to one of `methods` bumps `bump()` first. */
function countMethods<T extends object>(o: T, methods: string[], bump: () => void): T {
  return new Proxy(o, {
    get(t, p) {
      const v = Reflect.get(t, p, t);
      if (typeof v !== 'function') return v;
      if (methods.includes(p as string)) {
        return (...a: unknown[]) => {
          bump();
          return (v as (...x: unknown[]) => unknown).apply(t, a);
        };
      }
      return v.bind(t);
    },
  });
}

/**
 * Wraps an env so every binding call is counted the way the cron budget counts them: each D1 statement
 * execution (run/all/first/raw) or batch, each queue send/sendBatch, and each KV / R2 operation.
 * Service-binding and outbound fetches are counted by the caller (stubs call `bump`).
 */
export function counting(e: Env): { env: Env; calls: () => number; bump: () => void } {
  let n = 0;
  const bump = () => {
    n++;
  };
  const stmt = (s: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(s, {
      get(t, p) {
        if (p === 'bind') return (...a: unknown[]) => stmt(t.bind(...a));
        const v = Reflect.get(t, p, t);
        if (typeof v !== 'function') return v;
        if (p === 'run' || p === 'all' || p === 'first' || p === 'raw') {
          return (...a: unknown[]) => {
            n++;
            return (v as (...x: unknown[]) => unknown).apply(t, a);
          };
        }
        return v.bind(t);
      },
    });
  const db = new Proxy(e.DB, {
    get(t, p) {
      if (p === 'prepare') return (sql: string) => stmt(t.prepare(sql));
      if (p === 'batch') {
        return (s: D1PreparedStatement[]) => {
          n++;
          return t.batch(s);
        };
      }
      const v = Reflect.get(t, p, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return {
    env: {
      ...e,
      DB: db,
      NOTIFY_QUEUE: countMethods(e.NOTIFY_QUEUE, ['send', 'sendBatch'], bump),
      CACHE: countMethods(e.CACHE, ['get', 'getWithMetadata', 'put', 'delete', 'list'], bump),
      FILES: countMethods(e.FILES, ['head', 'get', 'put', 'delete', 'list', 'createMultipartUpload'], bump),
    },
    calls: () => n,
    bump,
  };
}
