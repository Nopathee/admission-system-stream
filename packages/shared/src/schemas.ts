import { z } from 'zod';
import { isValidThaiNationalId } from './national-id';

export const applicationInputSchema = z.object({
  firstName: z.string().min(1).max(100),
  lastName: z.string().min(1).max(100),
  nationalId: z.string().refine(isValidThaiNationalId, 'invalid national id'),
  phone: z.string().regex(/^0\d{9}$/),
  programId: z.string().min(1),
});

export const otpRequestSchema = z.object({
  email: z.string().email().max(254),
  turnstileToken: z.string().min(1),
});

export const otpVerifySchema = z.object({
  email: z.string().email().max(254),
  code: z.string().regex(/^\d{6}$/),
});

export const reviewSchema = z
  .object({
    action: z.enum(['VERIFY', 'RETURN']),
    comment: z.string().max(1000).optional(),
  })
  .refine((v) => v.action !== 'RETURN' || (v.comment !== undefined && v.comment.trim().length > 0), {
    message: 'comment required when returning',
    path: ['comment'],
  });

export const resultSchema = z.object({ result: z.enum(['ADMIT', 'REJECT']) });

export type ApplicationInput = z.infer<typeof applicationInputSchema>;
export type ReviewInput = z.infer<typeof reviewSchema>;

const isoDateTime = z.string().datetime({ offset: true });

/** Admin round fields (phase is never set directly: rounds start OPEN and move via advance/announce). */
export const roundFieldsSchema = z.object({
  name: z.string().trim().min(1).max(200),
  opensAt: isoDateTime,
  closesAt: isoDateTime,
  announceAt: isoDateTime,
  confirmDeadline: isoDateTime,
});

/** opens < closes ≤ announce < confirm deadline. */
export function roundDatesInOrder(r: { opensAt: string; closesAt: string; announceAt: string; confirmDeadline: string }): boolean {
  const [o, c, a, d] = [r.opensAt, r.closesAt, r.announceAt, r.confirmDeadline].map((s) => Date.parse(s)) as [number, number, number, number];
  return o < c && c <= a && a < d;
}

export const roundInputSchema = roundFieldsSchema.refine(roundDatesInOrder, { message: 'dates out of order' });

export const programInputSchema = z.object({
  faculty: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(200),
  feeSatang: z.number().int().min(0).max(100_000_000),
  seats: z.number().int().min(0).max(100_000),
  active: z.boolean().optional(),
});

export type RoundInput = z.infer<typeof roundInputSchema>;
export type ProgramInput = z.infer<typeof programInputSchema>;
