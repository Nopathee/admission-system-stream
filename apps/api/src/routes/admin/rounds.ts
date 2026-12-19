import { Hono } from 'hono';
import { roundDatesInOrder, roundFieldsSchema, roundInputSchema } from '@adm/shared';
import type { AppEnv } from '../../env';
import { ApiError } from '../../lib/errors';
import { readJson } from '../../lib/body';
import { writeAudit } from '../../lib/audit';
import { advancePhase, announceRound, getRound } from '../../services/rounds';
import { demoOnly, staffActorOf } from './common';

/** Admin round routes. Mounted under /api/admin behind staffAuth('admin'). */
export const adminRoundRoutes = new Hono<AppEnv>();

const iso = (s: string) => new Date(s).toISOString();
const patchSchema = roundFieldsSchema.partial();

adminRoundRoutes.get('/rounds', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT id, name, opens_at AS opensAt, closes_at AS closesAt, announce_at AS announceAt,
            confirm_deadline AS confirmDeadline, phase FROM rounds ORDER BY opens_at DESC`,
  ).all();
  return c.json(results);
});

// New rounds start OPEN, and only while no other round is open/in progress (one active round at a time).
adminRoundRoutes.post('/rounds', async (c) => {
  const input = await readJson(c, roundInputSchema);
  const id = crypto.randomUUID();
  const r = { name: input.name, opensAt: iso(input.opensAt), closesAt: iso(input.closesAt), announceAt: iso(input.announceAt), confirmDeadline: iso(input.confirmDeadline) };
  const res = await c.env.DB.prepare(
    `INSERT INTO rounds (id, name, opens_at, closes_at, announce_at, confirm_deadline, phase)
     SELECT ?, ?, ?, ?, ?, ?, 'OPEN' WHERE NOT EXISTS (SELECT 1 FROM rounds WHERE phase != 'CLOSED')`,
  ).bind(id, r.name, r.opensAt, r.closesAt, r.announceAt, r.confirmDeadline).run();
  if ((res.meta.changes ?? 0) === 0) throw new ApiError(409, 'ROUND_ALREADY_ACTIVE');
  await writeAudit(c.env.DB, { actor: staffActorOf(c), action: 'ROUND_CREATED', entity: 'round', entityId: id, after: r });
  return c.json(await getRound(c.env, id), 201);
});

// Name and dates only; the phase moves via announce/advance (and the cron), never by PATCH.
adminRoundRoutes.patch('/rounds/:id', async (c) => {
  const input = await readJson(c, patchSchema);
  const before = await getRound(c.env, c.req.param('id'));
  const after = {
    name: input.name ?? before.name,
    opensAt: input.opensAt ? iso(input.opensAt) : before.opensAt,
    closesAt: input.closesAt ? iso(input.closesAt) : before.closesAt,
    announceAt: input.announceAt ? iso(input.announceAt) : before.announceAt,
    confirmDeadline: input.confirmDeadline ? iso(input.confirmDeadline) : before.confirmDeadline,
  };
  if (!roundDatesInOrder(after)) throw new ApiError(400, 'VALIDATION_FAILED');
  await c.env.DB.prepare(
    'UPDATE rounds SET name = ?, opens_at = ?, closes_at = ?, announce_at = ?, confirm_deadline = ? WHERE id = ?',
  ).bind(after.name, after.opensAt, after.closesAt, after.announceAt, after.confirmDeadline, before.id).run();
  const beforeFields = { name: before.name, opensAt: before.opensAt, closesAt: before.closesAt, announceAt: before.announceAt, confirmDeadline: before.confirmDeadline };
  await writeAudit(c.env.DB, { actor: staffActorOf(c), action: 'ROUND_UPDATED', entity: 'round', entityId: before.id, before: beforeFields, after });
  return c.json(await getRound(c.env, before.id));
});

adminRoundRoutes.post('/rounds/:id/announce', async (c) => {
  const out = await announceRound(c.env, c.req.param('id'), staffActorOf(c));
  return c.json({ ...out, round: await getRound(c.env, c.req.param('id')) });
});

adminRoundRoutes.post('/rounds/:id/advance', demoOnly, async (c) => {
  return c.json(await advancePhase(c.env, c.req.param('id'), staffActorOf(c)));
});
