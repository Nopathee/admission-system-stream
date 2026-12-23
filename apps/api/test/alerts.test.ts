import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { env } from 'cloudflare:test';
import './helpers';
import type { Env } from '../src/env';
import {
  ALERTS_CRON_CALL_BUDGET, CRON_CALL_LIMIT, PAYMENT_CRON_CALL_BUDGET, ROUNDS_CRON_CALL_BUDGET, checkAlerts, jobs,
} from '../src/cron/index';
import type { AlertDeps } from '../src/cron/index';
import { queryErrorRate } from '../src/lib/analytics';
import { counting } from './counting';
import { all } from './staff-helpers';

const base = env as unknown as Env;
const T0 = new Date('2026-12-20T10:00:00.000Z');
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

const rate = (errors: number, requests: number): AlertDeps['errorRate'] => async () => ({ errors, requests });
const healthy: AlertDeps['health'] = async () => ({ ok: true, checks: { d1: true, kv: true, r2: true } });
const unhealthy: AlertDeps['health'] = async () => ({ ok: false, checks: { d1: true, kv: false, r2: false } });
const quiet: AlertDeps = { errorRate: rate(0, 40), health: healthy };

const alerts = () => all<{ kind: string; message: string; created_at: string; resolved_at: string | null }>(
  `SELECT kind, message, created_at, resolved_at FROM alerts ORDER BY created_at, kind`,
);
const inbox = () => all<{ to_email: string; subject: string; body: string }>(`SELECT to_email, subject, body FROM dev_inbox ORDER BY created_at`);

async function deadLetter(at: Date): Promise<void> {
  await env.DB.prepare(`INSERT INTO dead_letters (id, queue, payload, created_at) VALUES (?, 'notifications-dlq-dev', '{}', ?)`)
    .bind(crypto.randomUUID(), at.toISOString())
    .run();
}

describe('checkAlerts', () => {
  beforeEach(async () => {
    for (const t of ['alerts', 'dev_inbox', 'dead_letters']) await env.DB.prepare(`DELETE FROM ${t}`).run();
  });
  afterEach(() => vi.restoreAllMocks());

  it('error rate: 2/40 (= 5 %, not above) → no alert; 19/19 (< 20 requests) → no alert', async () => {
    await checkAlerts(base, min(0), { ...quiet, errorRate: rate(2, 40) });
    await checkAlerts(base, min(5), { ...quiet, errorRate: rate(19, 19) });
    expect(await alerts()).toEqual([]);
    expect(await inbox()).toEqual([]);
  });

  it('error rate 5/40 → ERROR_RATE alert + email to ALERT_EMAIL; a second run within 15 min → no duplicate', async () => {
    const r = await checkAlerts(base, min(0), { ...quiet, errorRate: rate(5, 40) });
    expect(r.opened).toEqual(['ERROR_RATE']);
    const [a] = await alerts();
    expect(a).toMatchObject({ kind: 'ERROR_RATE', created_at: min(0).toISOString(), resolved_at: null });
    expect(a!.message).toContain('errors=5');
    expect(a!.message).toContain('requests=40');
    const mail = await inbox();
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to_email).toBe(base.ALERT_EMAIL);
    expect(mail[0]!.subject).toBe('[ALERT] ERROR_RATE');
    expect(mail[0]!.body).toContain('kind: ERROR_RATE');
    expect(mail[0]!.body).toContain('errors=5');
    expect(mail[0]!.body).toContain(min(0).toISOString());

    const again = await checkAlerts(base, min(10), { ...quiet, errorRate: rate(6, 40) });
    expect(again.opened).toEqual([]);
    expect(again.deduped).toEqual(['ERROR_RATE']);
    expect(await alerts()).toHaveLength(1);
    expect(await inbox()).toHaveLength(1);
  });

  it('still firing 15 min after the open alert → re-alerts once and resolves the older open row (one open per kind); clears → resolved', async () => {
    await checkAlerts(base, min(0), { ...quiet, errorRate: rate(5, 40) });
    const later = await checkAlerts(base, min(15), { ...quiet, errorRate: rate(5, 40) });
    expect(later.opened).toEqual(['ERROR_RATE']);
    expect(await inbox()).toHaveLength(2);
    let rows = await alerts();
    expect(rows.map((r) => [r.created_at, r.resolved_at])).toEqual([
      [min(0).toISOString(), min(15).toISOString()],
      [min(15).toISOString(), null],
    ]);

    // Persisting for an hour: never more than one open ERROR_RATE row; one email per 15 minutes.
    for (let m = 20; m <= 60; m += 5) await checkAlerts(base, min(m), { ...quiet, errorRate: rate(5, 40) });
    rows = await alerts();
    expect(rows.filter((r) => r.resolved_at === null)).toHaveLength(1);
    expect(await inbox()).toHaveLength(5); // 0, 15, 30, 45, 60

    const cleared = await checkAlerts(base, min(65), quiet);
    expect(cleared.resolved).toEqual(['ERROR_RATE']);
    expect((await alerts()).filter((r) => r.resolved_at === null)).toHaveLength(0);
    expect(await inbox()).toHaveLength(5); // no email on resolve
  });

  it('a dead letter written just after the scheduled time counts once: one DEAD_LETTERS alert and one email in total', async () => {
    await deadLetter(new Date(min(0).getTime() + 2000));
    for (const m of [0, 5, 10, 15, 20]) await checkAlerts(base, min(m), quiet);
    expect((await alerts()).filter((a) => a.kind === 'DEAD_LETTERS')).toHaveLength(1);
    expect(await inbox()).toHaveLength(1);
  });

  it('trend query unavailable (null) → error-rate check skipped: nothing opened, open ERROR_RATE left as is', async () => {
    await checkAlerts(base, min(0), { ...quiet, errorRate: rate(5, 40) });
    const r = await checkAlerts(base, min(20), { ...quiet, errorRate: async () => null });
    expect(r.errorRateAvailable).toBe(false);
    expect(r.resolved).toEqual([]);
    expect((await alerts())[0]!.resolved_at).toBeNull();
  });

  it('health check failing → HEALTH_CHECK alert naming the failing checks; healthy again → resolved', async () => {
    const r = await checkAlerts(base, min(0), { ...quiet, health: unhealthy });
    expect(r.opened).toEqual(['HEALTH_CHECK']);
    const [a] = await alerts();
    expect(a!.message).toContain('failing=kv,r2');
    expect((await inbox())[0]!.subject).toBe('[ALERT] HEALTH_CHECK');
    const ok = await checkAlerts(base, min(5), quiet);
    expect(ok.resolved).toEqual(['HEALTH_CHECK']);
    expect((await alerts())[0]!.resolved_at).toBe(min(5).toISOString());
  });

  it('new dead letters since the last alert → DEAD_LETTERS alert; none new → resolved; more later → alert again', async () => {
    await deadLetter(min(-3));
    await deadLetter(min(-2));
    const r = await checkAlerts(base, min(0), quiet);
    expect(r.opened).toEqual(['DEAD_LETTERS']);
    expect((await alerts())[0]!.message).toContain('new=2');

    const none = await checkAlerts(base, min(5), quiet);
    expect(none.opened).toEqual([]);
    expect(none.resolved).toEqual(['DEAD_LETTERS']);

    await deadLetter(min(7));
    const more = await checkAlerts(base, min(10), quiet);
    expect(more.opened).toEqual(['DEAD_LETTERS']);
    const rows = await alerts();
    expect(rows).toHaveLength(2);
    expect(rows[1]!.message).toContain('new=1');
    expect(await inbox()).toHaveLength(2);
  });

  it('alert rows and emails carry no PII (only kind, numbers, check names, time)', async () => {
    await deadLetter(min(-1));
    await checkAlerts(base, min(0), { errorRate: rate(5, 40), health: unhealthy });
    for (const m of await inbox()) {
      expect(m.subject).toMatch(/^\[ALERT\] [A-Z_]+$/);
      expect(m.body).not.toMatch(/@/);
    }
    for (const a of await alerts()) expect(a.message).not.toMatch(/@/);
  });

  it('worst case (every condition firing at once) stays within ALERTS_CRON_CALL_BUDGET, counting every binding call', async () => {
    await deadLetter(min(-1));
    const c = counting(base);
    // Real health probes through counted bindings, KV made to fail; the AE fetch counted by the stub.
    const failingKv = new Proxy(c.env.CACHE, {
      get(t, p) {
        if (p === 'get') return async (...a: unknown[]) => {
          await (t.get as (...x: unknown[]) => Promise<unknown>)(...a);
          throw new Error('kv down');
        };
        const v = Reflect.get(t, p, t);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const e: Env = { ...c.env, CACHE: failingKv };
    const r = await checkAlerts(e, min(0), {
      errorRate: async () => {
        c.bump();
        return { errors: 40, requests: 40 };
      },
    });
    expect(r.opened.sort()).toEqual(['DEAD_LETTERS', 'ERROR_RATE', 'HEALTH_CHECK']);
    expect(await inbox()).toHaveLength(3);
    expect(c.calls()).toBeLessThanOrEqual(ALERTS_CRON_CALL_BUDGET);
    expect(ALERTS_CRON_CALL_BUDGET).toBeLessThanOrEqual(9);
    expect(PAYMENT_CRON_CALL_BUDGET + ROUNDS_CRON_CALL_BUDGET + ALERTS_CRON_CALL_BUDGET).toBeLessThanOrEqual(CRON_CALL_LIMIT);
  });

  it('default trend query with CF_ACCOUNT_ID / CF_AE_TOKEN unset → null, no fetch, no throw', async () => {
    const f = vi.spyOn(globalThis, 'fetch');
    expect(await queryErrorRate({ ...base, CF_ACCOUNT_ID: '', CF_AE_TOKEN: undefined })).toBeNull();
    expect(f).not.toHaveBeenCalled();
    // …and checkAlerts with the default query then just skips the error-rate check.
    const r = await checkAlerts({ ...base, CF_ACCOUNT_ID: '', CF_AE_TOKEN: undefined }, min(0), { health: healthy });
    expect(r.errorRateAvailable).toBe(false);
  });

  it('default trend query: last-5-min request/5xx counts from the AE SQL API; AE failure → null', async () => {
    const aeEnv: Env = { ...base, CF_ACCOUNT_ID: 'acct-test', CF_AE_TOKEN: 'test-ae-token', AE_DATASET: 'admission_metrics_test' };
    let sql = '';
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async (input, init) => {
      sql = await new Request(input as RequestInfo, init).text();
      return Response.json({ meta: [], data: [{ requests: '40', errors: '5' }], rows: 1 });
    });
    expect(await queryErrorRate(aeEnv)).toEqual({ requests: 40, errors: 5 });
    expect(sql).toContain("INTERVAL '5' MINUTE");
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('network'));
    expect(await queryErrorRate(aeEnv)).toBeNull();
  });

  it('cron job runs checkAlerts only when the minute is a multiple of 5', async () => {
    const job = jobs.find((j) => j.name === 'checkAlerts');
    expect(job).toBeDefined();
    await deadLetter(min(-1));
    const e: Env = { ...base, CF_ACCOUNT_ID: '' };
    await job!.run(e, min(3));
    expect(await alerts()).toEqual([]);
    await job!.run(e, min(5));
    expect((await alerts()).map((a) => a.kind)).toEqual(['DEAD_LETTERS']);
  });
});
