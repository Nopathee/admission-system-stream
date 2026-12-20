import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import './helpers';
import { buildSeedSql, parseArgs, splitStatements, sqlString, SeedArgsError } from '../../../scripts/seed-sql.ts';
import { DEMO_ROUND_NAME } from '../src/services/demo-round';

const NOW = Date.parse('2026-12-20T03:00:00.000Z');
const MIN = 60_000;

async function runSeed(opts: { admins?: string[]; reviewers?: string[]; now?: number; roundId?: string } = {}) {
  const sql = buildSeedSql({
    programsSql: env.TEST_SEED_PROGRAMS_SQL,
    admins: opts.admins ?? [],
    reviewers: opts.reviewers ?? [],
    now: opts.now ?? NOW,
    roundId: opts.roundId ?? crypto.randomUUID(),
  });
  await env.DB.batch(splitStatements(sql).map((s) => env.DB.prepare(s)));
}
const rows = async <T>(sql: string) => (await env.DB.prepare(sql).all<T>()).results;

describe('seed: arguments', () => {
  it('accepts --local and --env <env> --remote, lowercases and de-duplicates emails, splits commas', () => {
    expect(parseArgs(['--local'])).toEqual({ target: { kind: 'local' }, admins: [], reviewers: [], dryRun: false });
    expect(parseArgs(['--local', '--persist-to', '.state', '--dry-run'])).toMatchObject({ target: { kind: 'local', persistTo: '.state' }, dryRun: true });
    expect(
      parseArgs(['--env', 'staging', '--remote', '--admin', ' A@Example.COM ', '--admin', 'a@example.com,b@example.com', '--reviewer', 'R@example.org']),
    ).toEqual({ target: { kind: 'remote', env: 'staging' }, admins: ['a@example.com', 'b@example.com'], reviewers: ['r@example.org'], dryRun: false });
    expect(parseArgs(['--remote', '--env', 'production', '--admin', 'x@example.com']).target).toEqual({ kind: 'remote', env: 'production' });
  });

  it.each([
    [[], /choose --local/],
    [['--env', 'staging'], /choose --local/],
    [['--remote', '--admin', 'a@example.com'], /choose --local/],
    [['--env', 'dev', '--remote', '--admin', 'a@example.com'], /staging or production/],
    [['--env', 'staging', '--remote'], /at least one --admin/],
    [['--local', '--remote'], /cannot be combined/],
    [['--local', '--env', 'staging'], /cannot be combined/],
    [['--env', 'staging', '--remote', '--admin', 'a@example.com', '--persist-to', 'x'], /only for --local/],
    [['--local', '--admin'], /needs a value/],
    [['--local', '--admin', '--dry-run'], /needs a value/],
    [['--local', '--admin', 'not-an-email'], /invalid email/],
    [['--local', '--admin', "o'brien@example.com"], /invalid email/],
    [['--local', '--admin', 'a@example.com;DROP TABLE staff'], /invalid email/],
    [['--local', '--admin', 'a@example.com', '--reviewer', 'A@example.com'], /same email/],
    [['--local', '--bogus'], /unknown argument/],
  ])('rejects %j', (argv, msg) => {
    expect(() => parseArgs(argv)).toThrow(SeedArgsError);
    expect(() => parseArgs(argv)).toThrow(msg);
  });

  it('quotes SQL strings and refuses control characters', () => {
    expect(sqlString("o'brien")).toBe("'o''brien'");
    expect(() => sqlString('a\nb')).toThrow();
    expect(() => sqlString('a\u0000b')).toThrow();
  });
});

describe('seed: generated SQL against D1', () => {
  beforeEach(async () => {
    await env.DB.batch(['DELETE FROM programs', 'DELETE FROM staff', 'DELETE FROM rounds'].map((s) => env.DB.prepare(s)));
  });

  it('inserts the 6 user-confirmed programs, staff rows and one OPEN demo round', async () => {
    const roundId = crypto.randomUUID();
    await runSeed({ admins: ['admin@example.com'], reviewers: ['rev1@example.com', 'rev2@example.com'], roundId });

    expect(await rows('SELECT faculty, name, fee_satang, seats, active FROM programs ORDER BY fee_satang')).toEqual([
      { faculty: 'นิเทศศาสตร์', name: 'สื่อดิจิทัล', fee_satang: 30000, seats: 4, active: 1 },
      { faculty: 'บริหารธุรกิจ', name: 'การตลาดดิจิทัล', fee_satang: 35000, seats: 4, active: 1 },
      { faculty: 'วิทยาศาสตร์', name: 'วิทยาการคอมพิวเตอร์', fee_satang: 40000, seats: 5, active: 1 },
      { faculty: 'วิศวกรรมศาสตร์', name: 'วิศวกรรมคอมพิวเตอร์', fee_satang: 50000, seats: 5, active: 1 },
      { faculty: 'สถาปัตยกรรมศาสตร์', name: 'สถาปัตยกรรม', fee_satang: 60000, seats: 3, active: 1 },
      { faculty: 'แพทยศาสตร์', name: 'แพทยศาสตร์', fee_satang: 80000, seats: 3, active: 1 },
    ]);
    expect(await rows('SELECT email, role FROM staff ORDER BY email')).toEqual([
      { email: 'admin@example.com', role: 'admin' },
      { email: 'rev1@example.com', role: 'reviewer' },
      { email: 'rev2@example.com', role: 'reviewer' },
    ]);
    expect(await rows('SELECT * FROM rounds')).toEqual([
      {
        id: roundId,
        name: DEMO_ROUND_NAME,
        opens_at: new Date(NOW).toISOString(),
        closes_at: new Date(NOW + 60 * MIN).toISOString(),
        announce_at: new Date(NOW + 60 * MIN).toISOString(),
        confirm_deadline: new Date(NOW + 24 * 60 * MIN).toISOString(),
        phase: 'OPEN',
      },
    ]);
  });

  it('is idempotent: re-running adds nothing, keeps admin edits to programs, and updates staff roles', async () => {
    await runSeed({ admins: ['a@example.com'], reviewers: ['b@example.com'] });
    await env.DB.prepare("UPDATE programs SET seats = 0 WHERE id = 'prog-medicine'").run();

    await runSeed({ admins: ['a@example.com', 'b@example.com'], now: NOW + 5 * MIN });

    expect((await rows<{ n: number }>('SELECT COUNT(*) AS n FROM programs'))[0]!.n).toBe(6);
    expect((await rows<{ seats: number }>("SELECT seats FROM programs WHERE id = 'prog-medicine'"))[0]!.seats).toBe(0);
    expect(await rows('SELECT email, role FROM staff ORDER BY email')).toEqual([
      { email: 'a@example.com', role: 'admin' },
      { email: 'b@example.com', role: 'admin' },
    ]);
    const rounds = await rows<{ opens_at: string }>('SELECT opens_at FROM rounds');
    expect(rounds).toHaveLength(1);
    expect(rounds[0]!.opens_at).toBe(new Date(NOW).toISOString());
  });

  it('opens a new demo round only when every existing round is CLOSED', async () => {
    await env.DB.prepare(
      "INSERT INTO rounds (id, name, opens_at, closes_at, announce_at, confirm_deadline, phase) VALUES ('old', 'old', 'x', 'x', 'x', 'x', 'REVIEW')",
    ).run();
    await runSeed();
    expect(await rows('SELECT id FROM rounds')).toEqual([{ id: 'old' }]);

    await env.DB.prepare("UPDATE rounds SET phase = 'CLOSED' WHERE id = 'old'").run();
    await runSeed();
    expect(await rows('SELECT phase FROM rounds ORDER BY phase')).toEqual([{ phase: 'CLOSED' }, { phase: 'OPEN' }]);
  });

  it('stores quoted values literally (no SQL injection through the generator)', async () => {
    await runSeed({ admins: ["o'brien@example.com"] });
    expect(await rows('SELECT email FROM staff')).toEqual([{ email: "o'brien@example.com" }]);
  });
});
