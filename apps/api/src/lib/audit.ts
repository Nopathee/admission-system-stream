import { drizzle } from 'drizzle-orm/d1';
import type { Actor } from '@adm/shared';
import { auditLogs } from '../db/schema';

export function actorLabel(actor: Actor): string {
  switch (actor.kind) {
    case 'applicant':
      return `applicant:${actor.applicantId}`;
    case 'staff':
      return `staff:${actor.email}`;
    case 'system':
      return 'system';
  }
}

export async function writeAudit(
  db: D1Database,
  e: { actor: Actor; action: string; entity: string; entityId: string; before?: unknown; after?: unknown },
): Promise<void> {
  await drizzle(db).insert(auditLogs).values({
    id: crypto.randomUUID(),
    actor: actorLabel(e.actor),
    action: e.action,
    entity: e.entity,
    entityId: e.entityId,
    before: e.before === undefined ? null : JSON.stringify(e.before),
    after: e.after === undefined ? null : JSON.stringify(e.after),
    createdAt: new Date().toISOString(),
  });
}
