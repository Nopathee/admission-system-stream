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
