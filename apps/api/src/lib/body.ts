import type { Context } from 'hono';
import { ApiError } from './errors';

type Parser<T> = { safeParse(v: unknown): { success: true; data: T } | { success: false } };

/** Reads a JSON body and validates it: malformed JSON → 400 BAD_REQUEST, schema mismatch → 400 VALIDATION_FAILED. */
export async function readJson<T>(c: Context, schema: Parser<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(400, 'BAD_REQUEST', 'Malformed JSON');
  }
  const r = schema.safeParse(raw);
  if (!r.success) throw new ApiError(400, 'VALIDATION_FAILED');
  return r.data;
}
