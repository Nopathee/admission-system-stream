import { describe, expect, it } from 'vitest';
import {
  applicationInputSchema, otpRequestSchema, otpVerifySchema, resultSchema, reviewSchema,
} from '../src/schemas';

describe('schemas', () => {
  it('review requires comment on RETURN', () => {
    expect(reviewSchema.safeParse({ action: 'RETURN' }).success).toBe(false);
    expect(reviewSchema.safeParse({ action: 'RETURN', comment: 'x' }).success).toBe(true);
    expect(reviewSchema.safeParse({ action: 'VERIFY' }).success).toBe(true);
    expect(reviewSchema.safeParse({ action: 'VERIFY', comment: 'x'.repeat(1001) }).success).toBe(false);
  });
  it('application input', () => {
    const ok = { firstName: 'a', lastName: 'b', nationalId: '1101700230708', phone: '0812345678', programId: 'p1' };
    expect(applicationInputSchema.safeParse(ok).success).toBe(true);
    expect(applicationInputSchema.safeParse({ ...ok, nationalId: '1101700230705' }).success).toBe(false);
    expect(applicationInputSchema.safeParse({ ...ok, phone: '812345678' }).success).toBe(false);
    expect(applicationInputSchema.safeParse({ ...ok, firstName: '' }).success).toBe(false);
  });
  it('otp + result', () => {
    expect(otpRequestSchema.safeParse({ email: 'a@b.co', turnstileToken: 't' }).success).toBe(true);
    expect(otpRequestSchema.safeParse({ email: 'nope', turnstileToken: 't' }).success).toBe(false);
    expect(otpVerifySchema.safeParse({ email: 'a@b.co', code: '123456' }).success).toBe(true);
    expect(otpVerifySchema.safeParse({ email: 'a@b.co', code: '12345' }).success).toBe(false);
    expect(resultSchema.safeParse({ result: 'ADMIT' }).success).toBe(true);
    expect(resultSchema.safeParse({ result: 'X' }).success).toBe(false);
  });
});
