import { describe, expect, it } from 'vitest';
import { signWebhook, verifyWebhookSignature } from '../src/webhook';

describe('webhook signing', () => {
  const body = '{"eventId":"e1"}';
  const now = 1_800_000_000;
  it('OK for valid', async () => {
    const sig = await signWebhook('s', now, body);
    expect(sig).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyWebhookSignature('s', now, body, sig, now)).toBe('OK');
  });
  it('BAD_SIGNATURE on tamper / wrong secret', async () => {
    const sig = await signWebhook('s', now, body);
    expect(await verifyWebhookSignature('s', now, body + ' ', sig, now)).toBe('BAD_SIGNATURE');
    expect(await verifyWebhookSignature('x', now, body, sig, now)).toBe('BAD_SIGNATURE');
    expect(await verifyWebhookSignature('s', now, body, 'abc', now)).toBe('BAD_SIGNATURE');
  });
  it('STALE beyond 300s', async () => {
    const sig = await signWebhook('s', now - 301, body);
    expect(await verifyWebhookSignature('s', now - 301, body, sig, now)).toBe('STALE');
    const ok = await signWebhook('s', now - 300, body);
    expect(await verifyWebhookSignature('s', now - 300, body, ok, now)).toBe('OK');
  });
});
