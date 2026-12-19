import type { ErrorHandler, NotFoundHandler } from 'hono';
import type { AppEnv } from '../env';
import { metric } from './metrics';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'ApiError';
  }
}

export const onError: ErrorHandler<AppEnv> = (err, c) => {
  const requestId = c.get('requestId');
  if (err instanceof ApiError) {
    return c.json(
      { error: { code: err.code, message: err.message }, requestId },
      err.status as 400,
    );
  }
  // Never log err.message/stack content that may carry PII; log only the error name.
  console.error(JSON.stringify({ requestId, level: 'error', errorName: err.name }));
  metric(c.env, 'error', { route: c.req.routePath, status: 500 });
  return c.json({ error: { code: 'INTERNAL', message: 'Internal Server Error' }, requestId }, 500);
};

export const onNotFound: NotFoundHandler<AppEnv> = (c) =>
  c.json({ error: { code: 'NOT_FOUND', message: 'Not Found' }, requestId: c.get('requestId') }, 404);
