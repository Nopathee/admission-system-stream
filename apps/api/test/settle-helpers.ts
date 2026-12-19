import { env, createExecutionContext, createMessageBatch, getQueueResult } from 'cloudflare:test';
import { signWebhook } from '@adm/shared';
import { handleNotifyBatch } from '../src/lib/notify';
import type { EmailMessage, Env } from '../src/env';
import { fetchApp } from './auth-helpers';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>;

export async function resetPaymentData(): Promise<void> {
  for (const t of ['documents', 'applications', 'applicants', 'audit_logs', 'rounds', 'programs', 'payments', 'webhook_events', 'alerts', 'dev_inbox']) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.prepare(`INSERT INTO programs (id, faculty, name, fee_satang, seats, active) VALUES ('prog-cs','f','n',123456,100,1)`).run();
  await setRound('OPEN');
}

export async function setRound(phase: string): Promise<void> {
  await env.DB.prepare('DELETE FROM rounds').run();
  await env.DB.prepare(
    `INSERT INTO rounds (id, name, opens_at, closes_at, announce_at, confirm_deadline, phase) VALUES ('r1','รอบ 1','2026-01-01T00:00:00Z','2026-02-01T00:00:00Z','2026-03-01T00:00:00Z','2026-04-01T00:00:00Z',?)`,
  ).bind(phase).run();
}

let seq = 0;
/** Fresh applicant + application in round r1. */
export async function seedApp(status = 'PENDING_PAYMENT'): Promise<{ appId: string; code: string; email: string }> {
  seq++;
  const applicantId = crypto.randomUUID();
  const email = `payer${seq}-${applicantId.slice(0, 6)}@example.com`;
  await env.DB.prepare('INSERT INTO applicants (id, email, created_at) VALUES (?,?,?)').bind(applicantId, email, new Date().toISOString()).run();
  const appId = crypto.randomUUID();
  const code = `APP${String(seq).padStart(4, '0')}${appId.slice(0, 4).toUpperCase().replace(/[^A-Z0-9]/g, 'X')}`;
  await env.DB.prepare(
    `INSERT INTO applications (id, code, round_id, applicant_id, program_id, status, updated_at) VALUES (?,?,?,?,?,?,?)`,
  ).bind(appId, code, 'r1', applicantId, 'prog-cs', status, new Date().toISOString()).run();
  return { appId, code, email };
}

export async function seedPayment(
  appId: string,
  o: { status?: string; amount?: number; expiresAt?: string; createdAt?: string; lastCheckedAt?: string; paidAt?: string; cancelledAt?: string } = {},
): Promise<{ id: string; ref: string; providerRef: string }> {
  const id = crypto.randomUUID();
  const ref = `P${id.replace(/-/g, '').slice(0, 11).toUpperCase()}`;
  const providerRef = `PR${id.replace(/-/g, '').slice(0, 10).toUpperCase()}`;
  await env.DB.prepare(
    `INSERT INTO payments (id, ref, application_id, amount_satang, status, provider_ref, qr_payload, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
  ).bind(
    id, ref, appId, o.amount ?? 123456, o.status ?? 'PENDING', providerRef, `QR-${ref}`,
    o.expiresAt ?? new Date(Date.now() + 15 * 60_000).toISOString(),
    o.createdAt ?? new Date().toISOString(),
  ).run();
  if (o.lastCheckedAt) await env.DB.prepare('UPDATE payments SET last_checked_at = ? WHERE id = ?').bind(o.lastCheckedAt, id).run();
  if (o.paidAt) await env.DB.prepare('UPDATE payments SET paid_at = ? WHERE id = ?').bind(o.paidAt, id).run();
  if (o.cancelledAt) await env.DB.prepare('UPDATE payments SET cancelled_at = ? WHERE id = ?').bind(o.cancelledAt, id).run();
  return { id, ref, providerRef };
}

export function event(
  p: { ref: string; providerRef: string },
  o: { type?: 'charge.succeeded' | 'charge.failed'; amount?: number; eventId?: string } = {},
) {
  return {
    eventId: o.eventId ?? `evt_${crypto.randomUUID()}`,
    type: o.type ?? 'charge.succeeded',
    providerRef: p.providerRef,
    paymentRef: p.ref,
    amountSatang: o.amount ?? 123456,
    occurredAt: new Date().toISOString(),
  };
}

export async function sendHook(
  e: Env,
  body: unknown,
  o: { ts?: number; sig?: string } = {},
): Promise<Response> {
  const text = JSON.stringify(body);
  const ts = o.ts ?? Math.floor(Date.now() / 1000);
  const sig = o.sig ?? (await signWebhook(env.WEBHOOK_SECRET, ts, text));
  return fetchApp(e, '/api/webhooks/mock-bank', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Timestamp': String(ts), 'X-Signature': sig },
    body: text,
  });
}

export async function q<T = Json>(sql: string, ...binds: unknown[]): Promise<T | null> {
  return env.DB.prepare(sql).bind(...binds).first<T>();
}

export async function all<T = Json>(sql: string, ...binds: unknown[]): Promise<T[]> {
  return (await env.DB.prepare(sql).bind(...binds).all<T>()).results;
}

/** Delivers captured queue messages through the real consumer into dev_inbox. */
export async function flushQueue(sent: EmailMessage[]): Promise<void> {
  const b = createMessageBatch<EmailMessage>(
    'notifications-test',
    sent.map((body, i) => ({ id: `m${i}-${crypto.randomUUID()}`, timestamp: new Date(), attempts: 1, body })),
  );
  const ctx = createExecutionContext();
  await handleNotifyBatch(b, env as unknown as Env);
  await getQueueResult(b, ctx);
}

export type BankCharge = { status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED'; amountSatang: number };
export type CancelAnswer = 'CANCELLED' | 'NOT_CANCELLABLE' | 'error' | 'throw';

/**
 * MOCK_BANK stub: GET /charges/:ref answers from `charges` (unknown → 500);
 * POST /charges/:ref/cancel answers from `cancels` (default 'CANCELLED'). Records every call.
 */
export function stubBank(charges: Record<string, BankCharge | 'throw'> = {}, cancels: Record<string, CancelAnswer> = {}) {
  const gets: string[] = [];
  const cancelled: string[] = [];
  const auth: (string | null)[] = [];
  const fetcher = {
    async fetch(req: Request): Promise<Response> {
      auth.push(req.headers.get('authorization'));
      const path = new URL(req.url).pathname;
      const m = /^\/charges\/([^/]+)\/cancel$/.exec(path);
      if (m && req.method === 'POST') {
        const ref = decodeURIComponent(m[1]!);
        cancelled.push(ref);
        const a = cancels[ref] ?? 'CANCELLED';
        if (a === 'throw') throw new Error('network');
        if (a === 'error') return new Response('down', { status: 503 });
        if (a === 'NOT_CANCELLABLE') return Response.json({ error: 'NOT_CANCELLABLE' }, { status: 409 });
        return Response.json({ providerRef: ref, status: 'CANCELLED' });
      }
      const ref = decodeURIComponent(path.replace('/charges/', ''));
      gets.push(ref);
      const c = charges[ref];
      if (c === 'throw') throw new Error('network');
      if (!c) return new Response('nope', { status: 500 });
      return Response.json({ providerRef: ref, ...c });
    },
  } as unknown as Fetcher;
  return { gets, cancelled, auth, fetcher };
}

export const cancelledAt = async (id: string) =>
  (await env.DB.prepare('SELECT cancelled_at FROM payments WHERE id = ?').bind(id).first<{ cancelled_at: string | null }>())!.cancelled_at;
