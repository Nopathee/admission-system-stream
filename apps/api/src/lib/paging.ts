import type { Context } from 'hono';
import { ApiError } from './errors';

export const PAGE_SIZE = 50;

/** `?page=` (1-based, default 1) → { page, limit, offset }; anything but a positive integer → 400. */
export function pageParams(c: Context): { page: number; limit: number; offset: number } {
  const raw = c.req.query('page');
  const page = raw === undefined || raw === '' ? 1 : /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(page) || page < 1) throw new ApiError(400, 'VALIDATION_FAILED');
  return { page, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE };
}
