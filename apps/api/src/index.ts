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
import { webhookRoutes } from './routes/webhooks';
import { adminRoutes } from './routes/admin/index';
import { runScheduled } from './cron/index';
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
app.route('/api', webhookRoutes);
app.route('/api/admin', adminRoutes);

export default {
  fetch: app.fetch,
  async scheduled(controller, env, ctx): Promise<void> {
    ctx.waitUntil(runScheduled(controller, env));
  },
  async queue(batch, env): Promise<void> {
    // DLQ names start with "notifications-dlq", so test that prefix first.
    if (batch.queue.startsWith('notifications-dlq')) return handleDeadLetterBatch(batch, env);
    if (batch.queue.startsWith('notifications')) return handleNotifyBatch(batch, env);
    console.error(JSON.stringify({ level: 'error', msg: 'unknown queue', queue: batch.queue }));
    batch.retryAll();
  },
} satisfies ExportedHandler<Env, EmailMessage>;
