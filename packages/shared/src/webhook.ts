import { z } from 'zod';

export const webhookEventSchema = z.object({
  eventId: z.string().min(1).max(100),
  type: z.enum(['charge.succeeded', 'charge.failed']),
  providerRef: z.string().min(1).max(100),
  paymentRef: z.string().min(1).max(100),
  amountSatang: z.number().int().nonnegative(),
  occurredAt: z.string().min(1).max(64),
});

export type WebhookEvent = z.infer<typeof webhookEventSchema>;

const MAX_SKEW_SEC = 300;
const enc = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function signWebhook(secret: string, timestamp: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(`${timestamp}.${body}`)));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function verifyWebhookSignature(
  secret: string,
  timestamp: number,
  body: string,
  signature: string,
  nowSec: number,
): Promise<'OK' | 'BAD_SIGNATURE' | 'STALE'> {
  const expected = await signWebhook(secret, timestamp, body);
  if (!constantTimeEqual(expected, signature.toLowerCase())) return 'BAD_SIGNATURE';
  if (!Number.isFinite(timestamp) || Math.abs(nowSec - timestamp) > MAX_SKEW_SEC) return 'STALE';
  return 'OK';
}
