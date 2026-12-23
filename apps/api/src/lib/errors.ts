import type { ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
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

/** Generic codes for framework-raised HTTPExceptions (their messages are not surfaced). */
const HTTP_CODES: Partial<Record<number, string>> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  429: 'RATE_LIMITED',
  500: 'INTERNAL',
};

export const onError: ErrorHandler<AppEnv> = (err, c) => {
  const requestId = c.get('requestId');
  if (err instanceof ApiError) {
    return c.json(
      { error: { code: err.code, message: err.message }, requestId },
      err.status as 400,
    );
  }
  if (err instanceof HTTPException) {
    const status = err.status as ContentfulStatusCode;
    if (status >= 500) {
      console.error(JSON.stringify({ requestId, level: 'error', errorName: err.name, status }));
      metric(c.env, 'error', { route: c.req.routePath, status });
    }
    const code = HTTP_CODES[status] ?? 'HTTP_ERROR';
    return c.json({ error: { code, message: code }, requestId }, status);
  }
  // Never log err.message/stack content that may carry PII; log only the error name.
  console.error(JSON.stringify({ requestId, level: 'error', errorName: err.name }));
  metric(c.env, 'error', { route: c.req.routePath, status: 500 });
  return c.json({ error: { code: 'INTERNAL', message: 'Internal Server Error' }, requestId }, 500);
};

export const onNotFound: NotFoundHandler<AppEnv> = (c) =>
  c.json({ error: { code: 'NOT_FOUND', message: 'Not Found' }, requestId: c.get('requestId') }, 404);
