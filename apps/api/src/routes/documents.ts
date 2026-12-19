import { Hono } from 'hono';
import { drizzle } from 'drizzle-orm/d1';
import { and, eq } from 'drizzle-orm';
import { EDITABLE_STATUSES } from '@adm/shared';
import type { ApplicationStatus } from '@adm/shared';
import type { AppEnv } from '../env';
import { documents } from '../db/schema';
import { ApiError } from '../lib/errors';
import { writeAudit } from '../lib/audit';
import { applicantAuth } from '../middleware/applicant-auth';
import { ownedApplication } from '../services/applications';

export const documentRoutes = new Hono<AppEnv>();
documentRoutes.use('/applications/:id/documents/*', applicantAuth);

const MAX_BYTES = 5_242_880;
const SNIFF_BYTES = 8;
type Kind = 'PHOTO' | 'TRANSCRIPT';
const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' };

function parseKind(raw: string): Kind {
  if (raw === 'PHOTO' || raw === 'TRANSCRIPT') return raw;
  throw new ApiError(404, 'NOT_FOUND');
}

function sniff(b: Uint8Array): string | null {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'application/pdf';
  return null;
}

documentRoutes.put('/applications/:id/documents/:kind', async (c) => {
  const applicant = c.get('applicant');
  const row = await ownedApplication(c.env, c.req.param('id'), applicant.id);
  const kind = parseKind(c.req.param('kind'));
  if (!EDITABLE_STATUSES.includes(row.status as ApplicationStatus)) throw new ApiError(409, 'NOT_EDITABLE');

  // Declared length is mandatory and bounded before a single body byte is read.
  const lenHeader = c.req.header('content-length');
  const length = lenHeader !== undefined && /^\d+$/.test(lenHeader) ? Number(lenHeader) : NaN;
  if (!Number.isFinite(length) || length > MAX_BYTES) throw new ApiError(413, 'FILE_TOO_LARGE');
  const body = c.req.raw.body;
  if (!body || length === 0) throw new ApiError(415, 'UNSUPPORTED_TYPE');

  // Read just enough to sniff magic bytes; nothing is written to R2 until the type is accepted.
  const reader = body.getReader();
  const head: Uint8Array[] = [];
  let headLen = 0;
  try {
    while (headLen < SNIFF_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      head.push(value);
      headLen += value.length;
    }
  } catch {
    throw new ApiError(400, 'UPLOAD_FAILED');
  }
  const first = new Uint8Array(headLen);
  let off = 0;
  for (const h of head) {
    first.set(h, off);
    off += h.length;
  }
  const mime = sniff(first);
  if (!mime || (kind === 'PHOTO' && mime === 'application/pdf')) {
    await reader.cancel().catch(() => {});
    throw new ApiError(415, 'UNSUPPORTED_TYPE');
  }

  // FixedLengthStream makes R2 accept a stream of known size, and errors if the bytes don't match the declared length.
  const fixed = new FixedLengthStream(length);
  const pump = (async () => {
    const w = fixed.writable.getWriter();
    w.closed.catch(() => {}); // the failure is reported via `pump`; avoid an unhandled rejection
    let sent = 0;
    try {
      const forward = async (chunk: Uint8Array) => {
        sent += chunk.length;
        // Never hand R2 more bytes than declared: fail here instead of inside the runtime's stream plumbing.
        if (sent > length) throw new Error('body longer than Content-Length');
        await w.write(chunk);
      };
      for (const h of head) await forward(h);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await forward(value);
      }
      if (sent !== length) throw new Error('body shorter than Content-Length');
      await w.close();
    } catch (e) {
      await w.abort(e).catch(() => {});
      await reader.cancel().catch(() => {});
      throw e;
    }
  })();
  const key = `applications/${row.id}/${crypto.randomUUID()}`;
  const [put, pumped] = await Promise.allSettled([
    c.env.FILES.put(key, fixed.readable, { httpMetadata: { contentType: mime } }),
    pump,
  ]);
  if (put.status === 'rejected' || pumped.status === 'rejected') {
    await reader.cancel().catch(() => {});
    await c.env.FILES.delete(key).catch(() => {});
    throw new ApiError(400, 'UPLOAD_FAILED');
  }

  // The status guard lives in the statement itself (a submit may have landed while the body streamed), and the
  // previous key is read in the same atomic batch so concurrent replacements can't lose track of an object.
  let oldKey: string | undefined;
  try {
    const [prev, up] = await c.env.DB.batch<{ r2_key: string }>([
      c.env.DB.prepare('SELECT r2_key FROM documents WHERE application_id = ? AND kind = ?').bind(row.id, kind),
      c.env.DB.prepare(
        `INSERT INTO documents (id, application_id, kind, r2_key, mime, size, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM applications WHERE id = ? AND status IN ('DRAFT', 'RETURNED'))
         ON CONFLICT (application_id, kind) DO UPDATE SET r2_key = excluded.r2_key, mime = excluded.mime, size = excluded.size, created_at = excluded.created_at`,
      ).bind(crypto.randomUUID(), row.id, kind, key, mime, length, new Date().toISOString(), row.id),
    ]);
    if (!up || up.meta.changes === 0) {
      await c.env.FILES.delete(key).catch(() => {});
      throw new ApiError(409, 'NOT_EDITABLE');
    }
    oldKey = prev?.results[0]?.r2_key;
  } catch (e) {
    if (!(e instanceof ApiError)) await c.env.FILES.delete(key).catch(() => {});
    throw e;
  }
  if (oldKey) await c.env.FILES.delete(oldKey).catch(() => {});
  await writeAudit(c.env.DB, {
    actor: { kind: 'applicant', applicantId: applicant.id },
    action: 'DOCUMENT_UPLOADED',
    entity: 'application',
    entityId: row.id,
    after: { kind, mime, size: length },
  });
  return c.json({ kind, mime, size: length });
});

documentRoutes.get('/applications/:id/documents/:kind', async (c) => {
  const row = await ownedApplication(c.env, c.req.param('id'), c.get('applicant').id);
  const kind = parseKind(c.req.param('kind'));
  const [doc] = await drizzle(c.env.DB)
    .select()
    .from(documents)
    .where(and(eq(documents.applicationId, row.id), eq(documents.kind, kind)))
    .limit(1);
  if (!doc) throw new ApiError(404, 'NOT_FOUND');
  const obj = await c.env.FILES.get(doc.r2Key);
  if (!obj) throw new ApiError(404, 'NOT_FOUND');
  return new Response(obj.body, {
    headers: {
      'content-type': doc.mime,
      'content-length': String(doc.size),
      'content-disposition': `attachment; filename="${kind.toLowerCase()}.${EXT[doc.mime] ?? 'bin'}"`,
      'cache-control': 'private, no-store',
    },
  });
});
