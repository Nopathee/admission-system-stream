import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { and, desc, eq } from 'drizzle-orm';
import { applicationInputSchema, EDITABLE_STATUSES } from '@adm/shared';
import type { ApplicationStatus } from '@adm/shared';
import type { AppEnv } from '../env';
import { applications, documents, programs, rounds } from '../db/schema';
import { metric } from '../lib/metrics';
import { ApiError } from '../lib/errors';
import { readJson } from '../lib/body';
import { encryptPII, randomCode } from '../lib/crypto';
import { uniqueViolationColumns } from '../lib/db-errors';
import { actorLabel } from '../lib/audit';
import { applicantAuth } from '../middleware/applicant-auth';
import {
  applicationView, applyTransition, assertNationalIdFree, currentRound, nationalIdHash, ownedApplication,
} from '../services/applications';

export const applicationRoutes = new Hono<AppEnv>();
applicationRoutes.use('/applications', applicantAuth);
applicationRoutes.use('/applications/*', applicantAuth);

const patchSchema = applicationInputSchema.partial();

async function assertProgramActive(db: D1Database, programId: string): Promise<void> {
  const [p] = await drizzle(db).select({ active: programs.active }).from(programs).where(eq(programs.id, programId)).limit(1);
  if (!p || !p.active) throw new ApiError(400, 'INVALID_PROGRAM');
}

applicationRoutes.post('/applications', async (c) => {
  const input = await readJson(c, applicationInputSchema);
  const applicant = c.get('applicant');
  const round = await currentRound(c.env);
  if (!round || round.phase !== 'OPEN') throw new ApiError(409, 'ROUND_CLOSED');
  await assertProgramActive(c.env.DB, input.programId);

  const db = drizzle(c.env.DB);
  const [mine] = await db
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.roundId, round.id), eq(applications.applicantId, applicant.id)))
    .limit(1);
  if (mine) throw new ApiError(409, 'ALREADY_APPLIED');
  const hash = await nationalIdHash(c.env, input.nationalId);
  await assertNationalIdFree(c.env, round.id, hash);

  const id = crypto.randomUUID();
  const nationalIdEnc = await encryptPII(c.env, input.nationalId);
  for (let attempt = 1; ; attempt++) {
    try {
      await db.insert(applications).values({
        id,
        code: randomCode('APP', 8),
        roundId: round.id,
        applicantId: applicant.id,
        programId: input.programId,
        status: 'DRAFT',
        firstName: input.firstName,
        lastName: input.lastName,
        nationalIdEnc,
        nationalIdHash: hash,
        phone: input.phone,
        updatedAt: new Date().toISOString(),
      });
      break;
    } catch (e) {
      // Lost a race against a unique index: map by the specific column set.
      const cols = uniqueViolationColumns(e);
      if (cols === null) throw e;
      if (cols.includes('national_id_hash')) throw new ApiError(409, 'DUPLICATE_NATIONAL_ID');
      if (cols.includes('applicant_id')) throw new ApiError(409, 'ALREADY_APPLIED');
      if (cols.includes('applications.code') && attempt < 3) continue; // code collision: retry with a fresh code
      throw e;
    }
  }
  const row = await ownedApplication(c.env, id, applicant.id);
  return c.json(await applicationView(c.env, row), 201);
});

/**
 * The applicant's application in the active round; with no active round, or none in it, their most recent
 * application (by round opens_at) so a CONFIRMED / REJECTED result stays visible after the round CLOSES.
 */
applicationRoutes.get('/applications/mine', async (c) => {
  const applicantId = c.get('applicant').id;
  const db = drizzle(c.env.DB);
  const round = await currentRound(c.env);
  let row: typeof applications.$inferSelect | undefined;
  if (round) {
    [row] = await db
      .select()
      .from(applications)
      .where(and(eq(applications.roundId, round.id), eq(applications.applicantId, applicantId)))
      .limit(1);
  }
  if (!row) {
    const [latest] = await db
      .select({ app: applications })
      .from(applications)
      .innerJoin(rounds, eq(rounds.id, applications.roundId))
      .where(eq(applications.applicantId, applicantId))
      .orderBy(desc(rounds.opensAt))
      .limit(1);
    row = latest?.app;
  }
  if (!row) return c.json(null);
  return c.json(await applicationView(c.env, row));
});

/**
 * Edits a DRAFT or RETURNED application. The program (and so the fee) is fixed once submitted:
 * changing programId outside DRAFT → 409 PROGRAM_LOCKED (sending the stored programId back is not a change).
 * Audited as APPLICATION_UPDATED with the changed field NAMES only, never values (PII).
 */
applicationRoutes.patch('/applications/:id', async (c) => {
  const applicant = c.get('applicant');
  const row = await ownedApplication(c.env, c.req.param('id'), applicant.id);
  if (!EDITABLE_STATUSES.includes(row.status as ApplicationStatus)) throw new ApiError(409, 'NOT_EDITABLE');
  const input = await readJson(c, patchSchema);

  const now = new Date().toISOString();
  const patch: Partial<typeof applications.$inferInsert> = { updatedAt: now };
  const changed: string[] = [];
  if (input.firstName !== undefined && input.firstName !== row.firstName) {
    patch.firstName = input.firstName;
    changed.push('firstName');
  }
  if (input.lastName !== undefined && input.lastName !== row.lastName) {
    patch.lastName = input.lastName;
    changed.push('lastName');
  }
  if (input.phone !== undefined && input.phone !== row.phone) {
    patch.phone = input.phone;
    changed.push('phone');
  }
  if (input.programId !== undefined && input.programId !== row.programId) {
    if (row.status !== 'DRAFT') throw new ApiError(409, 'PROGRAM_LOCKED');
    await assertProgramActive(c.env.DB, input.programId);
    patch.programId = input.programId;
    changed.push('programId');
  }
  if (input.nationalId !== undefined) {
    const hash = await nationalIdHash(c.env, input.nationalId);
    if (hash !== row.nationalIdHash) {
      await assertNationalIdFree(c.env, row.roundId, hash, row.id);
      patch.nationalIdHash = hash;
      patch.nationalIdEnc = await encryptPII(c.env, input.nationalId);
      changed.push('nationalId');
    }
  }
  // Status guard keeps a concurrent submit from being edited underneath.
  const q = drizzle(c.env.DB)
    .update(applications)
    .set(patch)
    .where(and(eq(applications.id, row.id), eq(applications.status, row.status)))
    .returning({ id: applications.id })
    .toSQL();
  const stmts = [c.env.DB.prepare(q.sql).bind(...q.params)];
  if (changed.length > 0) {
    // Same atomic batch: audited only if the guarded UPDATE changed the row.
    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO audit_logs (id, actor, action, entity, entity_id, before, after, created_at)
         SELECT ?, ?, 'APPLICATION_UPDATED', 'application', ?, NULL, ?, ? WHERE changes() > 0`,
      ).bind(crypto.randomUUID(), actorLabel({ kind: 'applicant', applicantId: applicant.id }), row.id, JSON.stringify({ fields: changed }), now),
    );
  }
  try {
    const [upd] = await c.env.DB.batch(stmts);
    if (!upd || upd.results.length === 0) throw new ApiError(409, 'NOT_EDITABLE');
  } catch (e) {
    if (uniqueViolationColumns(e)?.includes('national_id_hash')) throw new ApiError(409, 'DUPLICATE_NATIONAL_ID');
    throw e;
  }
  return c.json(await applicationView(c.env, await ownedApplication(c.env, row.id, applicant.id)));
});

applicationRoutes.post('/applications/:id/submit', async (c) => {
  const applicant = c.get('applicant');
  const row = await ownedApplication(c.env, c.req.param('id'), applicant.id);
  if (!EDITABLE_STATUSES.includes(row.status as ApplicationStatus)) throw new ApiError(409, 'NOT_EDITABLE');

  const docs = await drizzle(c.env.DB).select({ kind: documents.kind }).from(documents).where(eq(documents.applicationId, row.id));
  const kinds = new Set(docs.map((d) => d.kind));
  if (!kinds.has('PHOTO') || !kinds.has('TRANSCRIPT')) throw new ApiError(400, 'MISSING_DOCUMENTS');

  const [round] = await drizzle(c.env.DB).select().from(rounds).where(eq(rounds.id, row.roundId)).limit(1);
  const phase = round?.phase;
  const resubmit = row.status === 'RETURNED';
  if (!(phase === 'OPEN' || (resubmit && phase === 'REVIEW'))) throw new ApiError(409, 'ROUND_CLOSED');

  const updated = await applyTransition(
    c.env,
    row.id,
    resubmit ? 'RESUBMIT' : 'SUBMIT',
    { kind: 'applicant', applicantId: applicant.id },
    resubmit ? {} : { submittedAt: new Date().toISOString() },
  );
  // Funnel counts first submissions only (a resubmit after RETURNED is the same application again).
  if (!resubmit) metric(c.env, 'application_submitted', { route: '/applications/:id/submit' });
  return c.json(await applicationView(c.env, updated));
});

/**
 * Confirm / forfeit an admission: only while the round is ANNOUNCED and before confirm_deadline (else 409
 * DEADLINE_PASSED). The status change goes through applyTransition (state machine → 409 on a wrong
 * status, e.g. confirming twice; guarded UPDATE, so racing the deadline cron has exactly one winner),
 * audited as the applicant. No email is sent (none specified).
 */
for (const [action, event] of [['confirm', 'CONFIRM'], ['forfeit', 'FORFEIT']] as const) {
  applicationRoutes.post(`/applications/:id/${action}`, async (c) => {
    const applicant = c.get('applicant');
    const row = await ownedApplication(c.env, c.req.param('id'), applicant.id);
    const [round] = await drizzle(c.env.DB).select().from(rounds).where(eq(rounds.id, row.roundId)).limit(1);
    if (!round || round.phase !== 'ANNOUNCED' || !(Date.now() < Date.parse(round.confirmDeadline))) {
      throw new ApiError(409, 'DEADLINE_PASSED');
    }
    const updated = await applyTransition(c.env, row.id, event, { kind: 'applicant', applicantId: applicant.id });
    return c.json(await applicationView(c.env, updated));
  });
}
