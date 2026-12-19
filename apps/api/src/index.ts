import { Hono } from 'hono';
import type { AppEnv, Env, EmailMessage } from './env';
import { requestId } from './middleware/request-id';
import { securityHeaders } from './middleware/security-headers';
import { onError, onNotFound } from './lib/errors';
import { health } from './routes/health';
import { auth } from './routes/auth';
import { publicRoutes } from './routes/public';
import { applicationRoutes } from './routes/applications';
import { documentRoutes } from './routes/documents';
import { paymentRoutes } from './routes/payments';
import { originCheck } from './middleware/origin-check';
import { handleDeadLetterBatch, handleNotifyBatch } from './lib/notify';

export const app = new Hono<AppEnv>();

app.use('*', securityHeaders);
app.use('*', requestId);
app.onError(onError);
app.notFound(onNotFound);
app.use('/api/*', originCheck);

app.route('/api', health);
app.route('/api', auth);
app.route('/api', publicRoutes);
app.route('/api', applicationRoutes);
app.route('/api', documentRoutes);
app.route('/api', paymentRoutes);

export default {
  fetch: app.fetch,
  // Filled in by a later task (cron: Task 9).
  async scheduled(): Promise<void> {},
  async queue(batch, env): Promise<void> {
    // DLQ names start with "notifications-dlq", so test that prefix first.
    if (batch.queue.startsWith('notifications-dlq')) return handleDeadLetterBatch(batch, env);
    if (batch.queue.startsWith('notifications')) return handleNotifyBatch(batch, env);
    console.error(JSON.stringify({ level: 'error', msg: 'unknown queue', queue: batch.queue }));
    batch.retryAll();
  },
} satisfies ExportedHandler<Env, EmailMessage>;
