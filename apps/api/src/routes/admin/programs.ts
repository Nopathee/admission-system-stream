import { Hono } from 'hono';
import { programInputSchema } from '@adm/shared';
import type { AppEnv } from '../../env';
import { ApiError } from '../../lib/errors';
import { readJson } from '../../lib/body';
import { writeAudit } from '../../lib/audit';
import { PROGRAMS_KEY } from '../public';
import { staffActorOf } from './common';

/** Admin program routes. Mounted under /api/admin behind staffAuth('admin'). */
export const adminProgramRoutes = new Hono<AppEnv>();

type ProgramOut = { id: string; faculty: string; name: string; feeSatang: number; seats: number; active: boolean };
const SELECT = `SELECT id, faculty, name, fee_satang AS feeSatang, seats, active FROM programs`;
const out = (r: Omit<ProgramOut, 'active'> & { active: number }): ProgramOut => ({ ...r, active: r.active === 1 });

async function getProgram(db: D1Database, id: string): Promise<ProgramOut> {
  const r = await db.prepare(`${SELECT} WHERE id = ?`).bind(id).first<Omit<ProgramOut, 'active'> & { active: number }>();
  if (!r) throw new ApiError(404, 'NOT_FOUND');
  return out(r);
}

const patchSchema = programInputSchema.partial();

adminProgramRoutes.get('/programs', async (c) => {
  const { results } = await c.env.DB.prepare(`${SELECT} ORDER BY faculty, name`).all<Omit<ProgramOut, 'active'> & { active: number }>();
  return c.json(results.map(out));
});

adminProgramRoutes.post('/programs', async (c) => {
  const input = await readJson(c, programInputSchema);
  const id = crypto.randomUUID();
  const p: ProgramOut = { id, faculty: input.faculty, name: input.name, feeSatang: input.feeSatang, seats: input.seats, active: input.active ?? true };
  await c.env.DB.prepare('INSERT INTO programs (id, faculty, name, fee_satang, seats, active) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, p.faculty, p.name, p.feeSatang, p.seats, p.active ? 1 : 0)
    .run();
  await c.env.CACHE.delete(PROGRAMS_KEY);
  await writeAudit(c.env.DB, { actor: staffActorOf(c), action: 'PROGRAM_CREATED', entity: 'program', entityId: id, after: p });
  return c.json(p, 201);
});

adminProgramRoutes.patch('/programs/:id', async (c) => {
  const input = await readJson(c, patchSchema);
  const before = await getProgram(c.env.DB, c.req.param('id'));
  const after: ProgramOut = { ...before, ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)) };
  await c.env.DB.prepare('UPDATE programs SET faculty = ?, name = ?, fee_satang = ?, seats = ?, active = ? WHERE id = ?')
    .bind(after.faculty, after.name, after.feeSatang, after.seats, after.active ? 1 : 0, before.id)
    .run();
  await c.env.CACHE.delete(PROGRAMS_KEY);
  await writeAudit(c.env.DB, { actor: staffActorOf(c), action: 'PROGRAM_UPDATED', entity: 'program', entityId: before.id, before, after });
  return c.json(after);
});
