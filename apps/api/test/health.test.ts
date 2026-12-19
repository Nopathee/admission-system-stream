import { describe, it, expect } from 'vitest';
import { env } from 'cloudflare:test';
import { call } from './helpers';
import { runHealthChecks } from '../src/routes/health';

describe('health', () => {
  it('returns 200 with all checks true', async () => {
    const res = await call('/api/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, checks: { d1: true, kv: true, r2: true } });
  });

  it('runHealthChecks reports failing dependency', async () => {
    const broken = { ...env, DB: { prepare: () => { throw new Error('down'); } } } as unknown as typeof env;
    const r = await runHealthChecks(broken);
    expect(r).toEqual({ ok: false, checks: { d1: false, kv: true, r2: true } });
  });

  it('unknown route → 404 JSON with requestId', async () => {
    const res = await call('/api/nope', { headers: { 'cf-ray': 'abc123' } });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string }; requestId: string };
    expect(body.error.code).toBe('NOT_FOUND');
    expect(body.requestId).toBe('abc123');
  });

  it('migrations created all tables', async () => {
    const { results } = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table'").all<{ name: string }>();
    const names = results.map((r) => r.name);
    for (const t of ['programs', 'rounds', 'applicants', 'applications', 'documents', 'payments', 'webhook_events',
      'reviews', 'staff', 'otp_challenges', 'sessions', 'rate_counters', 'alerts', 'audit_logs', 'dev_inbox', 'dead_letters']) {
      expect(names).toContain(t);
    }
  });
});
