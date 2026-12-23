/**
 * Fixed-window counter in D1. One atomic upsert: increments the counter, or resets it to 1 when the
 * stored window is older than `windowSec`. Returns true when this hit is within `limit`.
 */
export async function hitCounter(db: D1Database, key: string, limit: number, windowSec: number): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  const row = await db
    .prepare(
      `INSERT INTO rate_counters (key, window_start, count) VALUES (?1, ?2, 1)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE WHEN rate_counters.window_start <= ?2 - ?3 THEN 1 ELSE rate_counters.count + 1 END,
         window_start = CASE WHEN rate_counters.window_start <= ?2 - ?3 THEN ?2 ELSE rate_counters.window_start END
       RETURNING count`,
    )
    .bind(key, now, windowSec)
    .first<{ count: number }>();
  return (row?.count ?? Infinity) <= limit;
}
