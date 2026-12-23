import { Hono } from 'hono';
import { reviewSchema, resultSchema } from '@adm/shared';
import type { Actor } from '@adm/shared';
import type { AppEnv } from '../../env';
import { ApiError } from '../../lib/errors';
import { readJson } from '../../lib/body';
import { writeAudit, actorLabel } from '../../lib/audit';
import { decryptPII } from '../../lib/crypto';
import { enqueueEmail } from '../../lib/notify';
import { pageParams } from '../../lib/paging';
import { applicationView, applyTransition } from '../../services/applications';
import type { ApplicationRow } from '../../services/applications';
import { documentDownload, parseKind } from '../../services/documents';

/** Reviewer routes (admins inherit them). Mounted under /api/admin behind staffAuth('reviewer'). */
export const adminApplicationRoutes = new Hono<AppEnv>();

const staffActor = (s: { email: string; role: 'reviewer' | 'admin' }): Actor => ({ kind: 'staff', email: s.email, role: s.role });

async function loadApplication(db: D1Database, id: string): Promise<ApplicationRow> {
  const row = await db.prepare(
    `SELECT id, code, round_id AS roundId, applicant_id AS applicantId, program_id AS programId, status,
            first_name AS firstName, last_name AS lastName, national_id_enc AS nationalIdEnc,
            national_id_hash AS nationalIdHash, phone, result, submitted_at AS submittedAt, updated_at AS updatedAt
     FROM applications WHERE id = ?`,
  ).bind(id).first<ApplicationRow>();
  if (!row) throw new ApiError(404, 'NOT_FOUND');
  return row;
}

// List: never includes the national id (not even masked) — PII is only on the audited detail view.
adminApplicationRoutes.get('/applications', async (c) => {
  const { page, limit, offset } = pageParams(c);
  const where: string[] = [];
  const binds: string[] = [];
  for (const [param, col] of [['status', 'status'], ['programId', 'program_id'], ['roundId', 'round_id']] as const) {
    const v = c.req.query(param);
    if (v) {
      where.push(`${col} = ?`);
      binds.push(v);
    }
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const [count, rows] = await c.env.DB.batch<Record<string, unknown>>([
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM applications ${w}`).bind(...binds),
    c.env.DB.prepare(
      `SELECT id, code, round_id AS roundId, program_id AS programId, status, first_name AS firstName,
              last_name AS lastName, result, submitted_at AS submittedAt, updated_at AS updatedAt
       FROM applications ${w} ORDER BY submitted_at IS NULL, submitted_at ASC, id LIMIT ? OFFSET ?`,
    ).bind(...binds, limit, offset),
  ]);
  return c.json({ items: rows!.results, page, pageSize: limit, total: Number(count!.results[0]?.n ?? 0) });
});

// Detail: decrypts the national id → audited as VIEW_PII.
adminApplicationRoutes.get('/applications/:id', async (c) => {
  const staff = c.get('staff');
  const row = await loadApplication(c.env.DB, c.req.param('id'));
  const view = await applicationView(c.env, row);
  const [applicant, reviewRows] = await c.env.DB.batch<Record<string, unknown>>([
    c.env.DB.prepare('SELECT email FROM applicants WHERE id = ?').bind(row.applicantId),
    c.env.DB.prepare(
      `SELECT action, comment, reviewer_email AS reviewerEmail, created_at AS createdAt FROM reviews
       WHERE application_id = ? ORDER BY created_at ASC`,
    ).bind(row.id),
  ]);
  const nationalId = row.nationalIdEnc ? await decryptPII(c.env, row.nationalIdEnc) : null;
  await writeAudit(c.env.DB, { actor: staffActor(staff), action: 'VIEW_PII', entity: 'application', entityId: row.id });
  return c.json({
    ...view,
    roundId: row.roundId,
    result: row.result,
    submittedAt: row.submittedAt,
    updatedAt: row.updatedAt,
    email: (applicant!.results[0]?.email as string | undefined) ?? null,
    nationalId,
    reviews: reviewRows!.results,
  });
});

adminApplicationRoutes.get('/applications/:id/documents/:kind', async (c) => {
  const row = await loadApplication(c.env.DB, c.req.param('id'));
  const kind = parseKind(c.req.param('kind'));
  // Audited before the R2 object is opened.
  return documentDownload(c.env, row.id, kind, () =>
    writeAudit(c.env.DB, { actor: staffActor(c.get('staff')), action: 'VIEW_DOCUMENT', entity: 'application', entityId: row.id, after: { kind } }),
  );
});

adminApplicationRoutes.post('/applications/:id/review', async (c) => {
  const staff = c.get('staff');
  const input = await readJson(c, reviewSchema);
  const comment = input.comment?.trim() || null;
  const appId = c.req.param('id');
  // The reviews row is written in the transition's own batch, only if the transition happened.
  const updated = await applyTransition(c.env, appId, input.action, staffActor(staff), {}, (auditId) => [
    c.env.DB.prepare(
      `INSERT INTO reviews (id, application_id, reviewer_email, action, comment, created_at)
       SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM audit_logs WHERE id = ?)`,
    ).bind(crypto.randomUUID(), appId, staff.email, input.action, comment, new Date().toISOString(), auditId),
  ]);
  if (input.action === 'RETURN') {
    const a = await c.env.DB.prepare('SELECT email FROM applicants WHERE id = ?').bind(updated.applicantId).first<{ email: string }>();
    // The return is already committed: a queue hiccup is logged, not turned into a 500.
    if (a) {
      await enqueueEmail(c.env, {
        to: a.email,
        subject: `ใบสมัคร ${updated.code} ต้องแก้ไข`,
        text:
          `ใบสมัคร ${updated.code} ของคุณถูกส่งกลับให้แก้ไข\n` +
          `ความเห็นจากเจ้าหน้าที่: ${comment}\n` +
          `กรุณาเข้าสู่ระบบเพื่อแก้ไขใบสมัครแล้วส่งใหม่อีกครั้ง`,
      }).catch((err: Error) => {
        console.error(JSON.stringify({ level: 'error', msg: 'return_email_enqueue_failed', requestId: c.get('requestId'), errorName: err.name }));
      });
    }
  }
  return c.json({ id: updated.id, code: updated.code, status: updated.status });
});

// Result: only VERIFIED applications while the round is in REVIEW. Over-capacity is a warning, never a block.
adminApplicationRoutes.put('/applications/:id/result', async (c) => {
  const staff = c.get('staff');
  const { result } = await readJson(c, resultSchema);
  const row = await loadApplication(c.env.DB, c.req.param('id'));
  if (row.status !== 'VERIFIED') throw new ApiError(409, 'NOT_VERIFIED');
  const round = await c.env.DB.prepare('SELECT phase FROM rounds WHERE id = ?').bind(row.roundId).first<{ phase: string }>();
  if (round?.phase !== 'REVIEW') throw new ApiError(409, 'ROUND_NOT_IN_REVIEW');

  const now = new Date().toISOString();
  const db = c.env.DB;
  // Guarded write + audit + fresh count in one atomic batch.
  const [upd, , count] = await db.batch<Record<string, unknown>>([
    db.prepare(
      `UPDATE applications SET result = ?, updated_at = ?
       WHERE id = ? AND status = 'VERIFIED' AND (SELECT phase FROM rounds WHERE id = applications.round_id) = 'REVIEW'`,
    ).bind(result, now, row.id),
    db.prepare(
      `INSERT INTO audit_logs (id, actor, action, entity, entity_id, before, after, created_at)
       SELECT ?, ?, 'SET_RESULT', 'application', ?, ?, ?, ? WHERE changes() > 0`,
    ).bind(crypto.randomUUID(), actorLabel(staffActor(staff)), row.id, JSON.stringify({ result: row.result }), JSON.stringify({ result }), now),
    db.prepare(
      `SELECT (SELECT COUNT(*) FROM applications WHERE round_id = ? AND program_id = ? AND result = 'ADMIT') AS admitted,
              (SELECT seats FROM programs WHERE id = ?) AS seats`,
    ).bind(row.roundId, row.programId, row.programId),
  ]);
  if ((upd!.meta.changes ?? 0) === 0) throw new ApiError(409, 'CONFLICT');
  const admittedCount = Number(count!.results[0]?.admitted ?? 0);
  const seats = Number(count!.results[0]?.seats ?? 0);
  return c.json({ id: row.id, result, admittedCount, seats, overCapacity: admittedCount > seats });
});
