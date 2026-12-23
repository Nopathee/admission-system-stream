import { nextPhase, transition, TransitionError } from '@adm/shared';
import type { Actor, ApplicationEvent, ApplicationStatus, RoundPhase } from '@adm/shared';
import type { EmailMessage, Env } from '../env';
import { ApiError } from '../lib/errors';
import { actorLabel, writeAudit } from '../lib/audit';
import type { RoundRow } from './applications';

const SYSTEM: Actor = { kind: 'system' };
/** Queue.sendBatch accepts at most 100 messages per call. */
const SEND_BATCH_MAX = 100;

export const ANNOUNCE_EMAIL_SUBJECT = 'ประกาศผลการสมัคร';

function announceEmail(to: string, code: string): EmailMessage {
  // Deliberately no result in the email: the applicant logs in to see it.
  return {
    to,
    subject: ANNOUNCE_EMAIL_SUBJECT,
    text: `มหาวิทยาลัยได้ประกาศผลการสมัครของใบสมัคร ${code} แล้ว\nกรุณาเข้าสู่ระบบเพื่อดูผลการสมัครของคุณ`,
  };
}

function forfeitEmail(to: string, code: string): EmailMessage {
  return {
    to,
    subject: `สละสิทธิ์อัตโนมัติ - ${code}`,
    text: `ใบสมัคร ${code} ถูกสละสิทธิ์อัตโนมัติ เนื่องจากเลยกำหนดเวลายืนยันสิทธิ์แล้ว`,
  };
}

/**
 * Enqueues emails with Queue.sendBatch in chunks of ≤ 100. Runs after the state change is committed, so a
 * failed chunk is logged (no PII) and counted rather than thrown. Returns how many messages failed.
 */
export async function enqueueEmails(env: Pick<Env, 'NOTIFY_QUEUE'>, msgs: EmailMessage[]): Promise<number> {
  let failed = 0;
  for (let i = 0; i < msgs.length; i += SEND_BATCH_MAX) {
    const chunk = msgs.slice(i, i + SEND_BATCH_MAX);
    try {
      await env.NOTIFY_QUEUE.sendBatch(chunk.map((body) => ({ body })));
    } catch (err) {
      failed += chunk.length;
      console.error(JSON.stringify({ level: 'error', msg: 'email_batch_enqueue_failed', count: chunk.length, errorName: (err as Error).name }));
    }
  }
  return failed;
}

export async function getRound(env: Pick<Env, 'DB'>, roundId: string): Promise<RoundRow> {
  const r = await env.DB.prepare(
    `SELECT id, name, opens_at AS opensAt, closes_at AS closesAt, announce_at AS announceAt,
            confirm_deadline AS confirmDeadline, phase FROM rounds WHERE id = ?`,
  ).bind(roundId).first<RoundRow>();
  if (!r) throw new ApiError(404, 'NOT_FOUND');
  return r;
}

/** Statuses announce leaves alone: never submitted, or already final. */
const NOT_ANNOUNCED: ApplicationStatus[] = ['DRAFT', 'ADMITTED', 'REJECTED', 'CONFIRMED', 'FORFEITED'];

export type AnnounceResult = {
  admitted: number;
  rejected: number;
  /** VERIFIED applications that had no result set and were therefore rejected (admin should notice). */
  verifiedWithoutResult: number;
  emailsFailed: number;
};

/**
 * The state machine's ANNOUNCE_REJECT from-set, used statically in SQL so an application that changes
 * status between the pre-check and the batch (late webhook, cron) is still announced. VERIFIED + ADMIT
 * rows are moved to ADMITTED first in the same batch, so only non-admitted VERIFIED remain.
 */
const ANNOUNCE_REJECT_FROM: ApplicationStatus[] = ['PENDING_PAYMENT', 'PAID', 'UNDER_REVIEW', 'RETURNED', 'VERIFIED'];

/**
 * REVIEW → ANNOUNCED. VERIFIED + result ADMIT → ADMITTED (ANNOUNCE_ADMIT); every other submitted,
 * non-final application → REJECTED (ANNOUNCE_REJECT); DRAFT untouched. Each applicant gets
 * `ประกาศผลการสมัคร` (without the result).
 *
 * Runs as one atomic D1 batch of set-based statements (constant count, whatever the number of
 * applications), guarded by the round phase so a concurrent second announce changes nothing.
 * The transitions are checked with the shared state machine (system actor) before writing; audit rows
 * carry the initiating actor (the admin who pressed announce, or system).
 */
export async function announceRound(env: Pick<Env, 'DB' | 'NOTIFY_QUEUE'>, roundId: string, actor: Actor): Promise<AnnounceResult> {
  const round = await getRound(env, roundId);
  if (round.phase !== 'REVIEW') throw new ApiError(409, 'ROUND_NOT_IN_REVIEW');

  // State-machine check: every application announce will move must be a legal system transition.
  const { results: candidates } = await env.DB.prepare(
    `SELECT status, result FROM applications WHERE round_id = ? AND status NOT IN (${NOT_ANNOUNCED.map(() => '?').join(',')})`,
  ).bind(roundId, ...NOT_ANNOUNCED).all<{ status: ApplicationStatus; result: string | null }>();
  for (const c of candidates) {
    const event = c.status === 'VERIFIED' && c.result === 'ADMIT' ? 'ANNOUNCE_ADMIT' : 'ANNOUNCE_REJECT';
    transition(c.status, event, SYSTEM); // throws TransitionError on an illegal move
  }
  // The static set must stay legal for the state machine too (guards against a drifting copy).
  for (const st of ANNOUNCE_REJECT_FROM) transition(st, 'ANNOUNCE_REJECT', SYSTEM);
  const rejectFrom = ANNOUNCE_REJECT_FROM;

  const now = new Date().toISOString();
  const label = actorLabel(actor);
  const db = env.DB;
  const phaseIsAnnounced = `(SELECT phase FROM rounds WHERE id = ?) = 'ANNOUNCED'`;
  const auditSelect = (event: ApplicationEvent, to: ApplicationStatus, where: string) =>
    `INSERT INTO audit_logs (id, actor, action, entity, entity_id, before, after, created_at)
     SELECT lower(hex(randomblob(16))), ?, '${event}', 'application', id, json_object('status', status), json_object('status', '${to}'), ?
     FROM applications WHERE ${where}`;
  const admitWhere = `round_id = ? AND status = 'VERIFIED' AND result = 'ADMIT' AND ${phaseIsAnnounced}`;
  const rejectWhere = `round_id = ? AND status IN (${rejectFrom.map(() => '?').join(',')}) AND ${phaseIsAnnounced}`;

  const res = await db.batch([
    db.prepare(`UPDATE rounds SET phase = 'ANNOUNCED' WHERE id = ? AND phase = 'REVIEW'`).bind(roundId),
    db.prepare(
      `INSERT INTO audit_logs (id, actor, action, entity, entity_id, before, after, created_at)
       SELECT ?, ?, 'ROUND_ANNOUNCED', 'round', ?, ?, ?, ? WHERE changes() > 0`,
    ).bind(crypto.randomUUID(), label, roundId, JSON.stringify({ phase: 'REVIEW' }), JSON.stringify({ phase: 'ANNOUNCED' }), now),
    db.prepare(auditSelect('ANNOUNCE_ADMIT', 'ADMITTED', admitWhere)).bind(label, now, roundId, roundId),
    db.prepare(`UPDATE applications SET status = 'ADMITTED', updated_at = ? WHERE ${admitWhere}`).bind(now, roundId, roundId),
    db.prepare(
      `SELECT COUNT(*) AS n FROM applications WHERE round_id = ? AND status = 'VERIFIED' AND result IS NULL AND ${phaseIsAnnounced}`,
    ).bind(roundId, roundId),
    db.prepare(auditSelect('ANNOUNCE_REJECT', 'REJECTED', rejectWhere)).bind(label, now, roundId, ...rejectFrom, roundId),
    db.prepare(`UPDATE applications SET status = 'REJECTED', updated_at = ? WHERE ${rejectWhere}`).bind(now, roundId, ...rejectFrom, roundId),
  ]);
  if ((res[0]?.meta.changes ?? 0) === 0) throw new ApiError(409, 'ROUND_NOT_IN_REVIEW');

  // ADMITTED/REJECTED in this round can only come from this (single) announce.
  const { results: recipients } = await db.prepare(
    `SELECT ap.email AS email, a.code AS code FROM applications a JOIN applicants ap ON ap.id = a.applicant_id
     WHERE a.round_id = ? AND a.status IN ('ADMITTED', 'REJECTED')`,
  ).bind(roundId).all<{ email: string; code: string }>();
  const emailsFailed = await enqueueEmails(env, recipients.map((r) => announceEmail(r.email, r.code)));
  return {
    admitted: res[3]?.meta.changes ?? 0,
    rejected: res[6]?.meta.changes ?? 0,
    verifiedWithoutResult: Number((res[4]?.results[0] as { n?: number } | undefined)?.n ?? 0),
    emailsFailed,
  };
}

export type ForfeitOptions = {
  /** Forfeit at most this many (lowest id first); the rest stay ADMITTED for a later call. Default: all. */
  limit?: number;
  /**
   * Cron mode: forfeit only while the round is ANNOUNCED and `now` ≥ its confirm_deadline (re-checked
   * inside the batch), and in the same batch move the round ANNOUNCED → CLOSED (+ ROUND_ADVANCED audit)
   * once no ADMITTED application is left.
   */
  closeAt?: Date;
};

export type ForfeitResult = { forfeited: number; closed: boolean; emailsFailed: number };

/** D1 calls forfeitAdmitted makes, whatever the number of applications (one atomic batch). */
export const FORFEIT_D1_CALLS = 1;

/**
 * ADMITTED → FORFEITED for the round, set-based like announceRound: one atomic D1 batch of
 * `INSERT…SELECT` audit rows + a guarded `UPDATE … WHERE status = 'ADMITTED' RETURNING`, so a constant
 * number of D1 calls whatever the number of applications. The guarded UPDATE makes it race-safe against
 * an applicant's confirm (applyTransition's own guarded UPDATE): exactly one of them wins per application.
 * Only the rows this call changed are emailed `สละสิทธิ์อัตโนมัติ - {code}` (sendBatch chunks of ≤ 100).
 */
export async function forfeitAdmitted(
  env: Pick<Env, 'DB' | 'NOTIFY_QUEUE'>,
  roundId: string,
  actor: Actor,
  opts: ForfeitOptions = {},
): Promise<ForfeitResult> {
  // State-machine check before writing: every row moved is ADMITTED, so one check covers them all
  // (throws INVALID_TRANSITION / FORBIDDEN_ACTOR, e.g. for a staff actor).
  try {
    transition('ADMITTED', 'FORFEIT', actor);
  } catch (e) {
    if (e instanceof TransitionError) throw new ApiError(409, e.code);
    throw e;
  }
  const now = new Date().toISOString();
  const label = actorLabel(actor);
  const db = env.DB;
  const limit = opts.limit ?? -1; // SQLite: a negative LIMIT means no limit
  // Same selection for the audit INSERT and the UPDATE: inside one batch (a transaction), so they agree.
  const dueGuard = opts.closeAt
    ? `AND EXISTS (SELECT 1 FROM rounds WHERE id = ? AND phase = 'ANNOUNCED' AND julianday(confirm_deadline) <= julianday(?))`
    : '';
  const dueBinds = opts.closeAt ? [roundId, opts.closeAt.toISOString()] : [];
  const pick = `id IN (SELECT id FROM applications WHERE round_id = ? AND status = 'ADMITTED' ${dueGuard} ORDER BY id LIMIT ?)`;
  const pickBinds = [roundId, ...dueBinds, limit];

  const stmts: D1PreparedStatement[] = [
    db.prepare(
      `INSERT INTO audit_logs (id, actor, action, entity, entity_id, before, after, created_at)
       SELECT lower(hex(randomblob(16))), ?, 'FORFEIT', 'application', id, json_object('status', status), json_object('status', 'FORFEITED'), ?
       FROM applications WHERE ${pick}`,
    ).bind(label, now, ...pickBinds),
    db.prepare(
      `UPDATE applications SET status = 'FORFEITED', updated_at = ? WHERE ${pick} AND status = 'ADMITTED'
       RETURNING code, (SELECT email FROM applicants WHERE applicants.id = applications.applicant_id) AS email`,
    ).bind(now, ...pickBinds),
  ];
  if (opts.closeAt) {
    stmts.push(
      db.prepare(
        `UPDATE rounds SET phase = 'CLOSED' WHERE id = ? AND phase = 'ANNOUNCED' AND julianday(confirm_deadline) <= julianday(?)
           AND NOT EXISTS (SELECT 1 FROM applications WHERE round_id = ? AND status = 'ADMITTED')`,
      ).bind(roundId, opts.closeAt.toISOString(), roundId),
      db.prepare(
        `INSERT INTO audit_logs (id, actor, action, entity, entity_id, before, after, created_at)
         SELECT ?, ?, 'ROUND_ADVANCED', 'round', ?, ?, ?, ? WHERE changes() > 0`,
      ).bind(crypto.randomUUID(), label, roundId, JSON.stringify({ phase: 'ANNOUNCED' }), JSON.stringify({ phase: 'CLOSED' }), now),
    );
  }
  const res = await db.batch(stmts);
  const rows = (res[1]?.results ?? []) as { code: string; email: string }[];
  const emailsFailed = await enqueueEmails(env, rows.map((r) => forfeitEmail(r.email, r.code)));
  return { forfeited: rows.length, closed: opts.closeAt ? (res[2]?.meta.changes ?? 0) > 0 : false, emailsFailed };
}

/**
 * Every ADMITTED application of the round → FORFEITED (set-based, see forfeitAdmitted), each emailed
 * `สละสิทธิ์อัตโนมัติ - {code}`. `actor` must be allowed to FORFEIT (system). The caller decides when
 * (demo advance: immediately, ignoring the deadline). Returns how many were forfeited; applications an
 * applicant confirmed meanwhile are left alone.
 */
export async function forfeitExpired(env: Pick<Env, 'DB' | 'NOTIFY_QUEUE'>, roundId: string, actor: Actor): Promise<number> {
  return (await forfeitAdmitted(env, roundId, actor)).forfeited;
}

/**
 * Moves the round one phase on: OPEN → REVIEW; REVIEW → announceRound; ANNOUNCED → forfeitExpired
 * (ignoring the deadline) then CLOSED. CLOSED → 409.
 */
export async function advancePhase(env: Pick<Env, 'DB' | 'NOTIFY_QUEUE'>, roundId: string, actor: Actor): Promise<RoundRow> {
  const round = await getRound(env, roundId);
  const from = round.phase as RoundPhase;
  if (from === 'CLOSED') throw new ApiError(409, 'ROUND_CLOSED');
  const to = nextPhase(from);
  if (from === 'REVIEW') {
    await announceRound(env, roundId, actor);
  } else {
    // Forfeiting is a system transition (state machine); the staff initiator is recorded on ROUND_ADVANCED.
    if (from === 'ANNOUNCED') await forfeitExpired(env, roundId, SYSTEM);
    const r = await env.DB.prepare('UPDATE rounds SET phase = ? WHERE id = ? AND phase = ?').bind(to, roundId, from).run();
    if ((r.meta.changes ?? 0) === 0) throw new ApiError(409, 'CONFLICT');
  }
  await writeAudit(env.DB, { actor, action: 'ROUND_ADVANCED', entity: 'round', entityId: roundId, before: { phase: from }, after: { phase: to } });
  return getRound(env, roundId);
}
