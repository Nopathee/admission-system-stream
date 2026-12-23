import { describe, it, expect } from 'vitest';
import { env, createExecutionContext, createMessageBatch, getQueueResult } from 'cloudflare:test';
import './helpers';
import worker from '../src/index';
import { DevInboxMailer, enqueueEmail, handleDeadLetterBatch, handleNotifyBatch, maskEmail } from '../src/lib/notify';
import { captureEnv, codeFrom, freshEmail, requestOtp } from './auth-helpers';
import type { EmailMessage, Env } from '../src/env';

const E = env as unknown as Env;

function batch(queue: string, bodies: EmailMessage[]) {
  return createMessageBatch<EmailMessage>(
    queue,
    bodies.map((body, i) => ({ id: `m${i}-${crypto.randomUUID()}`, timestamp: new Date(), attempts: 1, body })),
  );
}

async function inboxFor(to: string) {
  const { results } = await env.DB.prepare('SELECT * FROM dev_inbox WHERE to_email = ?').bind(to).all<{
    subject: string; body: string;
  }>();
  return results;
}

describe('notifications', () => {
  it('OTP request → queued message → handleNotifyBatch writes dev_inbox with the code', async () => {
    const { env: e, sent } = captureEnv();
    const email = freshEmail();
    expect((await requestOtp(e, email)).status).toBe(202);
    expect(sent).toHaveLength(1);

    const b = batch('notifications-test', sent);
    const ctx = createExecutionContext();
    await handleNotifyBatch(b, E);
    const result = await getQueueResult(b, ctx);
    expect(result.explicitAcks).toHaveLength(1);
    expect(result.retryMessages).toHaveLength(0);

    const rows = await inboxFor(email);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.subject).toBe('รหัสเข้าสู่ระบบรับสมัคร');
    expect(rows[0]!.body).toMatch(/\b\d{6}\b/);
    expect(codeFrom({ to: email, subject: '', text: rows[0]!.body })).toBe(codeFrom(sent[0]!));
  });

  it('mailer failure → message retried, not acked', async () => {
    const to = freshEmail();
    const b = batch('notifications-test', [{ to, subject: 's', text: 't' }]);
    const ctx = createExecutionContext();
    const broken = { ...E, DB: { prepare: () => { throw new Error('down'); } } } as unknown as Env;
    await handleNotifyBatch(b, broken);
    const result = await getQueueResult(b, ctx);
    expect(result.retryMessages).toHaveLength(1);
    expect(result.explicitAcks).toHaveLength(0);
  });

  it('handleDeadLetterBatch stores only subject + masked recipient (no body/code/full address) and acks', async () => {
    const to = `alice${crypto.randomUUID().slice(0, 8)}@gmail.com`;
    const text = 'รหัสเข้าสู่ระบบของคุณคือ 482913\nรหัสนี้จะหมดอายุใน 5 นาที';
    const b = batch('notifications-dlq-test', [{ to, subject: 'รหัสเข้าสู่ระบบรับสมัคร', text }]);
    const ctx = createExecutionContext();
    await handleDeadLetterBatch(b, E);
    const result = await getQueueResult(b, ctx);
    expect(result.explicitAcks).toHaveLength(1);
    const { results } = await env.DB.prepare('SELECT * FROM dead_letters WHERE queue = ?').bind('notifications-dlq-test').all<
      Record<string, unknown>
    >();
    const row = results.find((r) => String(r.payload).includes('รหัสเข้าสู่ระบบรับสมัคร'))!;
    expect(row).toBeTruthy();
    expect(JSON.parse(String(row.payload))).toEqual({ subject: 'รหัสเข้าสู่ระบบรับสมัคร', to: 'a***@gmail.com' });
    expect(row.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const dump = JSON.stringify(row);
    expect(dump).not.toContain('482913');
    expect(dump).not.toContain(to);
    expect(dump).not.toContain('หมดอายุ');
  });

  it('maskEmail keeps first char of local part and the full domain', () => {
    expect(maskEmail('alice@gmail.com')).toBe('a***@gmail.com');
    expect(maskEmail('b@x.co.th')).toBe('b***@x.co.th');
    expect(maskEmail('no-at-sign')).toBe('***');
  });

  it('default export queue() dispatches by queue name', async () => {
    const to1 = freshEmail();
    const to2 = freshEmail();
    const b1 = batch('notifications-test', [{ to: to1, subject: 's', text: 't' }]);
    const b2 = batch('notifications-dlq-test', [{ to: to2, subject: 's', text: 't' }]);
    await worker.queue(b1, E);
    await worker.queue(b2, E);
    expect(await inboxFor(to1)).toHaveLength(1);
    expect(await inboxFor(to2)).toHaveLength(0);
    const dl = await env.DB.prepare('SELECT COUNT(*) AS n FROM dead_letters WHERE payload LIKE ?').bind(`%${maskEmail(to2)}%`).first<{ n: number }>();
    expect(dl!.n).toBe(1);
  });

  it('enqueueEmail sends to NOTIFY_QUEUE; DevInboxMailer inserts directly', async () => {
    const { env: e, sent } = captureEnv();
    const msg = { to: freshEmail(), subject: 'x', text: 'y' };
    await enqueueEmail(e, msg);
    expect(sent).toEqual([msg]);
    await new DevInboxMailer(env.DB).send(msg);
    expect(await inboxFor(msg.to)).toHaveLength(1);
  });
});
