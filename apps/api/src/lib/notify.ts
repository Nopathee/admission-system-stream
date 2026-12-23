import type { EmailMessage, Env } from '../env';
import { metric } from './metrics';

export interface Mailer {
  send(msg: EmailMessage): Promise<void>;
}

/** The only mailer in every env: writes to the simulated inbox shown in the admin app. */
export class DevInboxMailer implements Mailer {
  constructor(private readonly db: D1Database) {}

  async send(msg: EmailMessage): Promise<void> {
    await this.db
      .prepare('INSERT INTO dev_inbox (id, to_email, subject, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), msg.to, msg.subject, msg.text, new Date().toISOString())
      .run();
  }
}

export async function enqueueEmail(env: Pick<Env, 'NOTIFY_QUEUE'>, msg: EmailMessage): Promise<void> {
  await env.NOTIFY_QUEUE.send(msg);
}

/** Notifications consumer: deliver each message; failures retry (then land in the DLQ). */
export async function handleNotifyBatch(batch: MessageBatch<EmailMessage>, env: Env): Promise<void> {
  const mailer: Mailer = new DevInboxMailer(env.DB);
  for (const m of batch.messages) {
    try {
      await mailer.send(m.body);
      m.ack();
    } catch (err) {
      // No PII: never log the message body or recipient.
      console.error(JSON.stringify({ level: 'error', queue: batch.queue, msgId: m.id, errorName: (err as Error).name }));
      m.retry();
    }
  }
}

/** `alice@gmail.com` → `a***@gmail.com` (first char of local part + full domain). */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***@${email.slice(at + 1)}`;
}

/**
 * DLQ consumer: persist each dead message so the dashboard can count/inspect them.
 * Stores only `{subject, to: masked}` + time — never the body (may hold an OTP) or the full address.
 */
export async function handleDeadLetterBatch(batch: MessageBatch<EmailMessage>, env: Env): Promise<void> {
  for (const m of batch.messages) {
    try {
      await env.DB.prepare('INSERT INTO dead_letters (id, queue, payload, created_at) VALUES (?, ?, ?, ?)')
        .bind(crypto.randomUUID(), batch.queue, JSON.stringify({ subject: m.body.subject, to: maskEmail(m.body.to) }), new Date().toISOString())
        .run();
      metric(env, 'queue_dead_letter', { label: batch.queue });
      m.ack();
    } catch (err) {
      console.error(JSON.stringify({ level: 'error', queue: batch.queue, msgId: m.id, errorName: (err as Error).name }));
      m.retry();
    }
  }
}
