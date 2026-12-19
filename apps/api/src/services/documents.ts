import { drizzle } from 'drizzle-orm/d1';
import { and, eq } from 'drizzle-orm';
import type { Env } from '../env';
import { documents } from '../db/schema';
import { ApiError } from '../lib/errors';

export type DocumentKind = 'PHOTO' | 'TRANSCRIPT';

const EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'application/pdf': 'pdf' };

/** Path segment → document kind; anything else is 404 NOT_FOUND. */
export function parseKind(raw: string): DocumentKind {
  if (raw === 'PHOTO' || raw === 'TRANSCRIPT') return raw;
  throw new ApiError(404, 'NOT_FOUND');
}

/**
 * Streams an application's stored document from R2 as an attachment (never buffered).
 * Callers must have authorized access to `applicationId` already. 404 if no such document/object.
 * `beforeOpen` (e.g. an audit write) runs once the document row is found, before R2 is touched.
 */
export async function documentDownload(
  env: Pick<Env, 'DB' | 'FILES'>,
  applicationId: string,
  kind: DocumentKind,
  beforeOpen?: () => Promise<void>,
): Promise<Response> {
  const [doc] = await drizzle(env.DB)
    .select()
    .from(documents)
    .where(and(eq(documents.applicationId, applicationId), eq(documents.kind, kind)))
    .limit(1);
  if (!doc) throw new ApiError(404, 'NOT_FOUND');
  if (beforeOpen) await beforeOpen();
  const obj = await env.FILES.get(doc.r2Key);
  if (!obj) throw new ApiError(404, 'NOT_FOUND');
  return new Response(obj.body, {
    headers: {
      'content-type': doc.mime,
      'content-length': String(doc.size),
      'content-disposition': `attachment; filename="${kind.toLowerCase()}.${EXT[doc.mime] ?? 'bin'}"`,
      'cache-control': 'private, no-store',
    },
  });
}
