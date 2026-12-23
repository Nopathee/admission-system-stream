// Seeds the api D1: 6 demo programs, staff rows, and one OPEN demo round. Idempotent (safe to re-run).
// Runs on Node >= 22.18 / 23.6 as-is (type stripping); on older Node 22 use `pnpm seed` (adds the flag).
//
//   pnpm seed --local --admin you@example.com --dry-run
//   pnpm seed --local --admin you@example.com
//   pnpm seed --env staging --remote --admin a@x.com --reviewer b@x.com
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DATABASE_NAME, SeedArgsError, USAGE, buildSeedSql, parseArgs } from './seed-sql.ts';

const root = path.resolve(import.meta.dirname, '..');
const apiDir = path.join(root, 'apps', 'api');

function main(): number {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (e instanceof SeedArgsError) {
      console.error(`seed: ${e.message}\n\n${USAGE}`);
      return 2;
    }
    throw e;
  }

  const programsSql = readFileSync(path.join(apiDir, 'seed', 'programs.sql'), 'utf8');
  const sql = buildSeedSql({ programsSql, admins: args.admins, reviewers: args.reviewers, now: Date.now(), roundId: randomUUID() });
  if (args.dryRun) {
    process.stdout.write(sql);
    return 0;
  }
  if (args.admins.length === 0) console.warn('seed: no --admin given; nobody will be able to use the admin pages.');

  const t = args.target;
  const db = DATABASE_NAME[t.kind === 'local' ? 'local' : t.env];
  const dir = mkdtempSync(path.join(tmpdir(), 'admission-seed-'));
  const file = path.join(dir, 'seed.sql');
  try {
    writeFileSync(file, sql, { mode: 0o600 });
    // Argument array, no shell: nothing in the args is interpreted. cwd = apps/api so wrangler picks up its
    // wrangler.jsonc and, for --local, the same .wrangler/state that `wrangler dev` in apps/api uses.
    const wranglerArgs = ['exec', 'wrangler', 'd1', 'execute', db, '--file', file, '--yes'];
    if (t.kind === 'local') {
      wranglerArgs.push('--local');
      if (t.persistTo) wranglerArgs.push('--persist-to', path.resolve(t.persistTo));
    } else {
      wranglerArgs.push('--remote', '--env', t.env);
    }
    console.log(`seed: ${db} (${t.kind === 'local' ? 'local' : `remote, env ${t.env}`}) — ${args.admins.length} admin(s), ${args.reviewers.length} reviewer(s)`);
    const r = spawnSync(process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm', wranglerArgs, { cwd: apiDir, stdio: 'inherit' });
    if (r.error) throw r.error;
    if (r.status !== 0) return r.status ?? 1;
    console.log('seed: done. The public program list is cached in KV for up to 60 s.');
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

process.exitCode = main();
