import { describe, it, expect } from 'vitest';
import { call } from './helpers';

describe('security headers', () => {
  for (const path of ['/api/health', '/api/nope']) {
    it(`present on ${path}`, async () => {
      const res = await call(path);
      expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('strict-transport-security')).toBeTruthy();
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('x-request-id')).toBeTruthy();
    });
  }
});
