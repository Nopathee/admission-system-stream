import { Hono } from 'hono';
import type { AppEnv, Env, EmailMessage } from './env';
import { requestId } from './middleware/request-id';
import { securityHeaders } from './middleware/security-headers';
import { onError, onNotFound } from './lib/errors';
import { health } from './routes/health';

export const app = new Hono<AppEnv>();

app.use('*', securityHeaders);
app.use('*', requestId);
app.onError(onError);
app.notFound(onNotFound);

app.route('/api', health);

export default {
  fetch: app.fetch,
  // Filled in by later tasks (cron: Task 9; queue consumers: Task 10).
  async scheduled(): Promise<void> {},
  async queue(): Promise<void> {},
} satisfies ExportedHandler<Env, EmailMessage>;
