/** Concatenated messages of an error and its causes (drivers wrap the SQLite message in `cause`). */
function messages(e: unknown): string {
  const out: string[] = [];
  for (let cur: unknown = e, i = 0; cur instanceof Error && i < 5; cur = cur.cause, i++) out.push(cur.message);
  return out.join(' | ');
}

/**
 * For a SQLite `UNIQUE constraint failed: t.a, t.b` error returns the failed columns ("t.a, t.b"),
 * otherwise null (FK / NOT NULL / CHECK failures and non-DB errors are NOT unique violations).
 */
export function uniqueViolationColumns(e: unknown): string | null {
  const m = messages(e).match(/UNIQUE constraint failed: ([\w.,\s]+)/i);
  return m ? m[1]!.trim() : null;
}
