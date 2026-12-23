import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { encryptPII, decryptPII, hmacHex, sha256Hex, randomToken, randomCode, timingSafeEqual } from '../src/lib/crypto';

describe('crypto', () => {
  it('encrypt→decrypt round-trips (incl. Thai text)', async () => {
    for (const p of ['1101700230705', 'สมชาย ใจดี']) {
      expect(await decryptPII(env, await encryptPII(env, p))).toBe(p);
    }
  });
  it('two encryptions of the same text differ', async () => {
    expect(await encryptPII(env, 'x')).not.toBe(await encryptPII(env, 'x'));
  });
  it('tampered ciphertext fails', async () => {
    const e = await encryptPII(env, 'secret');
    const bad = e.slice(0, -4) + (e.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    await expect(decryptPII(env, bad)).rejects.toThrow();
  });
  it('hmacHex is stable and key-dependent', async () => {
    const a = await hmacHex('k', 'data');
    expect(a).toBe(await hmacHex('k', 'data'));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(await hmacHex('k2', 'data'));
  });
  it('sha256Hex known vector', async () => {
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it('randomToken is base64url and unique', () => {
    const t = randomToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomToken()).not.toBe(t);
  });
  it('randomCode uses prefix and safe alphabet', () => {
    const c = randomCode('ADM-', 10);
    expect(c).toMatch(/^ADM-[A-HJ-NP-Z2-9]{10}$/);
  });
  it('timingSafeEqual', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'ab')).toBe(false);
  });
});
