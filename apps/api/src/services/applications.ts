import { drizzle } from 'drizzle-orm/d1';
import { and, desc, eq, ne } from 'drizzle-orm';
import { transition, TransitionError, maskNationalId } from '@adm/shared';
import type { Actor, ApplicationEvent, ApplicationStatus } from '@adm/shared';
import type { Env } from '../env';
import { applications, documents, payments, programs, reviews, rounds } from '../db/schema';
import { ApiError } from '../lib/errors';
import { actorLabel } from '../lib/audit';
import { decryptPII, hmacHex } from '../lib/crypto';

export type ApplicationRow = typeof applications.$inferSelect;
export type RoundRow = typeof rounds.$inferSelect;

/** The single round whose phase is not CLOSED (most recent by opens_at), or null. */
export async function currentRound(env: Pick<Env, 'DB'>): Promise<RoundRow | null> {
  const [r] = await drizzle(env.DB).select().from(rounds).where(ne(rounds.phase, 'CLOSED')).orderBy(desc(rounds.opensAt)).limit(1);
  return r ?? null;
}

/** Loads the application only if it belongs to the applicant; else 404 NOT_FOUND (never 403). */
export async function ownedApplication(env: Pick<Env, 'DB'>, id: string, applicantId: string): Promise<ApplicationRow> {
  const [row] = await drizzle(env.DB)
    .select()
    .from(applications)
    .where(and(eq(applications.id, id), eq(applications.applicantId, applicantId)))
    .limit(1);
  if (!row) throw new ApiError(404, 'NOT_FOUND');
  return row;
}

/**
 * transition() + optimistic persist (WHERE status = from) + audit.
 * `extra` statements join the same atomic batch, after the audit insert. They receive the audit row id
 * and must guard themselves with `WHERE EXISTS (SELECT 1 FROM audit_logs WHERE id = ?)` so they only
 * take effect when the transition did.
 */
export async function applyTransition(
  env: Pick<Env, 'DB'>,
  appId: string,
  event: ApplicationEvent,
  actor: Actor,
  patch: Partial<ApplicationRow> = {},
  extra: (auditId: string) => D1PreparedStatement[] = () => [],
): Promise<ApplicationRow> {
  const db = drizzle(env.DB);
  const [row] = await db.select().from(applications).where(eq(applications.id, appId)).limit(1);
  if (!row) throw new ApiError(404, 'NOT_FOUND');
  let to: ApplicationStatus;
  try {
    to = transition(row.status as ApplicationStatus, event, actor);
  } catch (e) {
    if (e instanceof TransitionError) throw new ApiError(409, e.code);
    throw e;
  }
  const safePatch = { ...patch };
  delete safePatch.id;
  delete safePatch.status;
  const now = new Date().toISOString();
  const q = db
    .update(applications)
    .set({ ...safePatch, status: to, updatedAt: now })
    .where(and(eq(applications.id, appId), eq(applications.status, row.status)))
    .returning({ id: applications.id })
    .toSQL();
  // One atomic batch: the audit row is inserted only if the guarded UPDATE changed a row (changes() > 0),
  // so a transition is never persisted without its audit row (nor audited without being persisted).
  const auditId = crypto.randomUUID();
  const [upd] = await env.DB.batch([
    env.DB.prepare(q.sql).bind(...q.params),
    env.DB.prepare(
      `INSERT INTO audit_logs (id, actor, action, entity, entity_id, before, after, created_at)
       SELECT ?, ?, ?, 'application', ?, ?, ?, ? WHERE changes() > 0`,
    ).bind(
      auditId, actorLabel(actor), event, appId,
      JSON.stringify({ status: row.status }), JSON.stringify({ status: to }), now,
    ),
    ...extra(auditId),
  ]);
  if (!upd || upd.results.length === 0) throw new ApiError(409, 'CONFLICT');
  const [updated] = await db.select().from(applications).where(eq(applications.id, appId)).limit(1);
  return updated!;
}

export function nationalIdHash(env: Pick<Env, 'HASH_PEPPER'>, nationalId: string): Promise<string> {
  return hmacHex(env.HASH_PEPPER, nationalId);
}

/** 409 DUPLICATE_NATIONAL_ID if another application in the round has the same national-id hash. */
export async function assertNationalIdFree(env: Pick<Env, 'DB'>, roundId: string, hash: string, exceptAppId?: string): Promise<void> {
  const rows = await drizzle(env.DB)
    .select({ id: applications.id })
    .from(applications)
    .where(and(eq(applications.roundId, roundId), eq(applications.nationalIdHash, hash)));
  if (rows.some((r) => r.id !== exceptAppId)) throw new ApiError(409, 'DUPLICATE_NATIONAL_ID');
}

export async function applicationView(env: Pick<Env, 'DB' | 'PII_KEY'>, row: ApplicationRow) {
  const db = drizzle(env.DB);
  const [program] = await db.select().from(programs).where(eq(programs.id, row.programId)).limit(1);
  const [round] = await db.select().from(rounds).where(eq(rounds.id, row.roundId)).limit(1);
  const docs = await db
    .select({ kind: documents.kind, mime: documents.mime, size: documents.size })
    .from(documents)
    .where(eq(documents.applicationId, row.id));
  const [pay] = await db.select().from(payments).where(eq(payments.applicationId, row.id)).orderBy(desc(payments.createdAt)).limit(1);
  // Was the application ever paid? (Its latest payment may be a later DUPLICATE/EXPIRED one.)
  const paidRow = await env.DB.prepare(`SELECT EXISTS(SELECT 1 FROM payments WHERE application_id = ? AND status = 'PAID') AS paid`)
    .bind(row.id)
    .first<{ paid: number }>();
  let returnComment: string | undefined;
  if (row.status === 'RETURNED') {
    const [rv] = await db
      .select({ comment: reviews.comment })
      .from(reviews)
      .where(and(eq(reviews.applicationId, row.id), eq(reviews.action, 'RETURN')))
      .orderBy(desc(reviews.createdAt))
      .limit(1);
    returnComment = rv?.comment ?? undefined;
  }
  const announced = round?.phase === 'ANNOUNCED' || round?.phase === 'CLOSED';
  return {
    id: row.id,
    code: row.code,
    roundId: row.roundId,
    status: row.status,
    program: program ? { id: program.id, faculty: program.faculty, name: program.name } : null,
    fee: program?.feeSatang ?? 0,
    firstName: row.firstName,
    lastName: row.lastName,
    nationalIdMasked: row.nationalIdEnc ? maskNationalId(await decryptPII(env, row.nationalIdEnc)) : null,
    phone: row.phone,
    documents: docs,
    paid: (paidRow?.paid ?? 0) === 1,
    ...(announced && row.result ? { result: row.result } : {}),
    ...(returnComment !== undefined ? { returnComment } : {}),
    ...(pay
      ? {
          latestPayment: {
            ref: pay.ref,
            status: pay.status,
            amountSatang: pay.amountSatang,
            expiresAt: pay.expiresAt,
            paidAt: pay.paidAt,
          },
        }
      : {}),
  };
}
