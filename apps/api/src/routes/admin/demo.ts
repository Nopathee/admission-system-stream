import { Hono } from 'hono';
import type { AppEnv } from '../../env';
import { writeAudit } from '../../lib/audit';
import { getRound } from '../../services/rounds';
import { demoOnly, staffActorOf } from './common';

/** Demo controls (DEMO_MODE === 'true' only). Mounted under /api/admin behind staffAuth('admin'). */
export const adminDemoRoutes = new Hono<AppEnv>();

export const DEMO_ROUND_NAME = 'รอบทดสอบ (Demo)';
const MINUTE = 60_000;
/** R2 list returns ≤ 1000 keys and delete takes ≤ 1000 keys: 2 subrequests per page. */
const R2_PAGE = 1000;
/**
 * Free plan: 50 subrequests per request. Reset uses ~4 for D1/audit; 10 pages = 20 R2 calls = up to
 * 10,000 files per click. Anything left is reported (`filesRemaining`) and removed by clicking again.
 */
const R2_MAX_PAGES = 10;

const WIPE = [
  'documents', 'payments', 'webhook_events', 'reviews', 'applications', 'applicants',
  'otp_challenges', 'sessions', 'dev_inbox', 'alerts', 'dead_letters', 'rate_counters',
];

adminDemoRoutes.post('/demo/reset', demoOnly, async (c) => {
  const db = c.env.DB;
  const now = Date.now();
  const id = crypto.randomUUID();
  const round = {
    name: DEMO_ROUND_NAME,
    opensAt: new Date(now).toISOString(),
    closesAt: new Date(now + 60 * MINUTE).toISOString(),
    announceAt: new Date(now + 60 * MINUTE).toISOString(),
    confirmDeadline: new Date(now + 24 * 60 * MINUTE).toISOString(),
  };
  // One atomic batch: wipe applicant data, retire any active round (one active round at a time), open the demo round.
  await db.batch([
    ...WIPE.map((t) => db.prepare(`DELETE FROM ${t}`)),
    db.prepare(`UPDATE rounds SET phase = 'CLOSED' WHERE phase != 'CLOSED'`),
    db.prepare(
      `INSERT INTO rounds (id, name, opens_at, closes_at, announce_at, confirm_deadline, phase) VALUES (?, ?, ?, ?, ?, ?, 'OPEN')`,
    ).bind(id, round.name, round.opensAt, round.closesAt, round.announceAt, round.confirmDeadline),
  ]);

  // Uploaded files live under applications/{applicationId}/…; the rows pointing to them are gone now.
  let filesDeleted = 0;
  let filesRemaining = false;
  for (let i = 0; i < R2_MAX_PAGES; i++) {
    const list = await c.env.FILES.list({ prefix: 'applications/', limit: R2_PAGE });
    if (list.objects.length > 0) {
      await c.env.FILES.delete(list.objects.map((o) => o.key));
      filesDeleted += list.objects.length;
    }
    filesRemaining = list.truncated;
    if (!list.truncated) break;
  }

  await writeAudit(db, { actor: staffActorOf(c), action: 'DEMO_RESET', entity: 'round', entityId: id, after: { ...round, filesDeleted, filesRemaining } });
  return c.json({ round: await getRound(c.env, id), filesDeleted, filesRemaining });
});
