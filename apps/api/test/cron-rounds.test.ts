import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import './helpers';
import { captureEnv } from './auth-helpers';
import type { Env } from '../src/env';
import {
  autoAdvanceRounds, CRON_CALL_LIMIT, jobs, PAYMENT_CRON_CALL_BUDGET, ROUNDS_CRON_CALL_BUDGET,
} from '../src/cron/index';
import { forfeitExpired } from '../src/services/rounds';
import { all, q, resetStaffData, seedApplication } from './staff-helpers';
import { counting } from './counting';

const phase = async (id = 'r1') => (await q<{ phase: string }>('SELECT phase FROM rounds WHERE id = ?', id))?.phase;
const status = async (id: string) => (await q<{ status: string }>('SELECT status FROM applications WHERE id = ?', id))!.status;

/** Round r1 dates from resetStaffData. */
const CLOSES_AT = new Date('2026-02-01T00:00:00Z');
const CONFIRM_DEADLINE = new Date('2026-04-01T00:00:00Z');
const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);

/** n ADMITTED applications in r1 with one set-based insert per table (fast to seed in bulk). */
async function seedAdmitted(n: number, prefix: string): Promise<void> {
  const now = new Date().toISOString();
  const cte = `WITH RECURSIVE s(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM s WHERE i < ?)`;
  await env.DB.batch([
    env.DB.prepare(`${cte} INSERT INTO applicants (id, email, created_at) SELECT '${prefix}-ap-' || i, '${prefix}' || i || '@example.com', ? FROM s`).bind(n, now),
    env.DB.prepare(
      `${cte} INSERT INTO applications (id, code, round_id, applicant_id, program_id, status, first_name, last_name, national_id_hash, phone, result, updated_at)
       SELECT '${prefix}-app-' || i, '${prefix.toUpperCase()}' || printf('%06d', i), 'r1', '${prefix}-ap-' || i, 'prog-cs', 'ADMITTED', 'ก', 'ข', '${prefix}-h-' || i, '0812345678', 'ADMIT', ? FROM s`,
    ).bind(n, now),
  ]);
}

describe('round cron (autoAdvanceRounds)', () => {
  beforeEach(() => resetStaffData({ phase: 'OPEN' }));

  it('is a cron job after the payment jobs; payment + rounds budgets fit the per-invocation limit (≤ 45)', () => {
    expect(jobs.map((j) => j.name)).toEqual(['expirePayments', 'reconcilePayments', 'autoAdvanceRounds', 'checkAlerts']);
    expect(CRON_CALL_LIMIT).toBeLessThanOrEqual(45);
    expect(PAYMENT_CRON_CALL_BUDGET + ROUNDS_CRON_CALL_BUDGET).toBeLessThanOrEqual(CRON_CALL_LIMIT);
  });

  it('OPEN: before closes_at nothing happens; at/after closes_at → REVIEW, audited as system', async () => {
    const { env: e } = captureEnv();
    await autoAdvanceRounds(e, plus(CLOSES_AT, -1000));
    expect(await phase()).toBe('OPEN');
    await autoAdvanceRounds(e, CLOSES_AT);
    expect(await phase()).toBe('REVIEW');
    expect(await all(`SELECT actor, action, before, after FROM audit_logs WHERE entity = 'round'`)).toEqual([
      { actor: 'system', action: 'ROUND_ADVANCED', before: JSON.stringify({ phase: 'OPEN' }), after: JSON.stringify({ phase: 'REVIEW' }) },
    ]);
  });

  it('never moves REVIEW → ANNOUNCED, however late', async () => {
    await env.DB.prepare(`UPDATE rounds SET phase = 'REVIEW'`).run();
    const a = await seedApplication('VERIFIED', { result: 'ADMIT' });
    const { env: e, sent } = captureEnv();
    await autoAdvanceRounds(e, plus(CONFIRM_DEADLINE, 365 * 24 * 60 * 60_000));
    expect(await phase()).toBe('REVIEW');
    expect(await status(a.appId)).toBe('VERIFIED');
    expect(sent).toHaveLength(0);
    expect(await all(`SELECT 1 FROM audit_logs`)).toHaveLength(0);
  });

  it('forfeit emails that fail to enqueue are surfaced as an email_enqueue_failed metric (count, no PII)', async () => {
    await env.DB.prepare(`UPDATE rounds SET phase = 'ANNOUNCED'`).run();
    const a = await seedApplication('ADMITTED');
    const b = await seedApplication('ADMITTED');
    const points: AnalyticsEngineDataPoint[] = [];
    const e: Env = {
      ...captureEnv().env,
      NOTIFY_QUEUE: { sendBatch: async () => { throw new Error('queue down'); } } as unknown as Env['NOTIFY_QUEUE'],
      METRICS: { writeDataPoint: (p?: AnalyticsEngineDataPoint) => void points.push(p ?? {}) },
    };
    const r = await autoAdvanceRounds(e, plus(CONFIRM_DEADLINE, 60_000));
    expect(r.forfeited).toBe(2);
    const failed = points.filter((p) => p.indexes?.[0] === 'email_enqueue_failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.blobs?.[2]).toBe('autoAdvanceRounds');
    expect(failed[0]!.doubles?.[2]).toBe(2);
    for (const pii of [a.email, b.email, a.code, b.code]) expect(JSON.stringify(failed)).not.toContain(pii);
  });

  it('no failed emails → no email_enqueue_failed metric', async () => {
    await env.DB.prepare(`UPDATE rounds SET phase = 'ANNOUNCED'`).run();
    await seedApplication('ADMITTED');
    const points: AnalyticsEngineDataPoint[] = [];
    const e: Env = { ...captureEnv().env, METRICS: { writeDataPoint: (p?: AnalyticsEngineDataPoint) => void points.push(p ?? {}) } };
    await autoAdvanceRounds(e, plus(CONFIRM_DEADLINE, 60_000));
    expect(points.filter((p) => p.indexes?.[0] === 'email_enqueue_failed')).toHaveLength(0);
  });

  it('ANNOUNCED: before confirm_deadline nothing; after → every ADMITTED FORFEITED (system, emailed), round CLOSED', async () => {
    await env.DB.prepare(`UPDATE rounds SET phase = 'ANNOUNCED'`).run();
    const a = await seedApplication('ADMITTED');
    const b = await seedApplication('ADMITTED');
    const confirmed = await seedApplication('CONFIRMED');
    const rejected = await seedApplication('REJECTED');
    const { env: e, sent } = captureEnv();

    await autoAdvanceRounds(e, plus(CONFIRM_DEADLINE, -1000));
    expect(await phase()).toBe('ANNOUNCED');
    expect(await status(a.appId)).toBe('ADMITTED');
    expect(sent).toHaveLength(0);

    await autoAdvanceRounds(e, plus(CONFIRM_DEADLINE, 60_000));
    expect(await phase()).toBe('CLOSED');
    expect(await status(a.appId)).toBe('FORFEITED');
    expect(await status(b.appId)).toBe('FORFEITED');
    expect(await status(confirmed.appId)).toBe('CONFIRMED');
    expect(await status(rejected.appId)).toBe('REJECTED');
    const audits = await all(`SELECT actor, entity_id, before, after FROM audit_logs WHERE action = 'FORFEIT' ORDER BY entity_id`);
    expect(audits).toEqual(
      [a.appId, b.appId].sort().map((id) => ({
        actor: 'system', entity_id: id, before: JSON.stringify({ status: 'ADMITTED' }), after: JSON.stringify({ status: 'FORFEITED' }),
      })),
    );
    expect(await q(`SELECT actor, before, after FROM audit_logs WHERE action = 'ROUND_ADVANCED'`)).toEqual({
      actor: 'system', before: JSON.stringify({ phase: 'ANNOUNCED' }), after: JSON.stringify({ phase: 'CLOSED' }),
    });
    expect(sent.map((m) => [m.to, m.subject]).sort()).toEqual(
      [[a.email, `สละสิทธิ์อัตโนมัติ - ${a.code}`], [b.email, `สละสิทธิ์อัตโนมัติ - ${b.code}`]].sort(),
    );

    // Idempotent: a later run finds nothing to do.
    sent.length = 0;
    await autoAdvanceRounds(e, plus(CONFIRM_DEADLINE, 120_000));
    expect(sent).toHaveLength(0);
    expect(await all(`SELECT 1 FROM audit_logs WHERE action = 'ROUND_ADVANCED'`)).toHaveLength(1);
  });

  it('CLOSED rounds and rounds with nothing due cost one call', async () => {
    await env.DB.prepare(`UPDATE rounds SET phase = 'CLOSED'`).run();
    const c = counting(captureEnv().env);
    await autoAdvanceRounds(c.env, plus(CONFIRM_DEADLINE, 60_000));
    expect(c.calls()).toBe(1);
    expect(await phase()).toBe('CLOSED');
  });

  it('stays within ROUNDS_CRON_CALL_BUDGET with many ADMITTED; large rounds finish over several runs, then CLOSE', async () => {
    await env.DB.prepare(`UPDATE rounds SET phase = 'ANNOUNCED'`).run();
    await seedAdmitted(1234, 'bulk');
    const { env: base, sent } = captureEnv();
    const now = plus(CONFIRM_DEADLINE, 60_000);
    let runs = 0;
    while ((await phase()) !== 'CLOSED') {
      const c = counting(base);
      await autoAdvanceRounds(c.env, now);
      expect(c.calls()).toBeLessThanOrEqual(ROUNDS_CRON_CALL_BUDGET);
      runs++;
      expect(runs).toBeLessThan(10);
    }
    expect(runs).toBeGreaterThan(1);
    expect((await q<{ n: number }>(`SELECT COUNT(*) AS n FROM applications WHERE status = 'FORFEITED'`))!.n).toBe(1234);
    expect((await q<{ n: number }>(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'FORFEIT' AND actor = 'system'`))!.n).toBe(1234);
    expect(new Set(sent.map((m) => m.to)).size).toBe(1234);
    expect(sent).toHaveLength(1234);
  });
});

describe('forfeitExpired (set-based)', () => {
  beforeEach(async () => {
    await resetStaffData({ phase: 'OPEN' });
    await env.DB.prepare(`UPDATE rounds SET phase = 'ANNOUNCED'`).run();
  });

  it('constant D1 calls whatever the number of ADMITTED; emails in sendBatch chunks of ≤ 100', async () => {
    const countD1 = async (n: number, prefix: string) => {
      await env.DB.prepare(`DELETE FROM applications`).run();
      await seedAdmitted(n, prefix);
      const { env: base, sent } = captureEnv();
      let batches = 0;
      const queue = {
        async send() {
          throw new Error('send not expected');
        },
        async sendBatch(msgs: Iterable<{ body: unknown }>) {
          const arr = [...msgs];
          expect(arr.length).toBeLessThanOrEqual(100);
          batches++;
          await base.NOTIFY_QUEUE.sendBatch(arr as never);
        },
      } as unknown as Env['NOTIFY_QUEUE'];
      const c = counting({ ...base, NOTIFY_QUEUE: queue });
      const forfeited = await forfeitExpired(c.env, 'r1', { kind: 'system' });
      expect(forfeited).toBe(n);
      expect(sent).toHaveLength(n);
      return { d1: c.calls() - batches, batches };
    };
    const small = await countD1(3, 'small');
    const big = await countD1(250, 'big');
    expect(big.d1).toBe(small.d1);
    expect(small.batches).toBe(1);
    expect(big.batches).toBe(3);
  });

  it('rejects an actor the state machine does not allow to FORFEIT (staff) before writing anything', async () => {
    const a = await seedApplication('ADMITTED');
    const { env: e } = captureEnv();
    await expect(forfeitExpired(e, 'r1', { kind: 'staff', email: 'x@uni.test', role: 'admin' })).rejects.toThrow();
    expect(await status(a.appId)).toBe('ADMITTED');
  });
});
