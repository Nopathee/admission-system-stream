import { EDITABLE_STATUSES, type ApplicationInput, type ApplicationStatus } from '@adm/shared';
import { ApiError, type Application, type CreatedPayment, type DocumentKind, type LatestPayment, type Program, type Round } from './api-types';

/**
 * Typed client for the api Worker, reached same-origin through the web Worker's /api/* proxy.
 * Request bodies use the shared Zod-derived types; response shapes mirror apps/api/src/routes/*.ts
 * (those views are not exported from @adm/shared).
 */

export { ApiError } from './api-types';
export type { Application, CreatedPayment, DocumentKind, LatestPayment, PaymentStatus, Program, Round } from './api-types';

async function request<T>(method: string, path: string, body?: unknown, raw?: { body: Blob; type: string }): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let payload: BodyInit | undefined;
  if (raw) {
    headers['content-type'] = raw.type || 'application/octet-stream';
    payload = raw.body;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res: Response;
  try {
    res = await fetch(`/api${path}`, { method, headers, body: payload, credentials: 'same-origin', cache: 'no-store' });
  } catch {
    throw new ApiError(0, 'NETWORK');
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    const code = (data as { error?: { code?: unknown } } | null)?.error?.code;
    throw new ApiError(res.status, typeof code === 'string' ? code : 'HTTP_ERROR');
  }
  return data as T;
}

export const api = {
  me: () => request<{ email: string }>('GET', '/me'),
  requestOtp: (email: string, turnstileToken: string) => request<{ ok: true }>('POST', '/auth/otp', { email, turnstileToken }),
  verifyOtp: (email: string, code: string) => request<{ ok: true }>('POST', '/auth/verify', { email, code }),
  logout: () => request<{ ok: true }>('POST', '/auth/logout'),

  programs: () => request<Program[]>('GET', '/programs'),
  currentRound: () => request<Round | null>('GET', '/rounds/current'),

  myApplication: () => request<Application | null>('GET', '/applications/mine'),
  createApplication: (input: ApplicationInput) => request<Application>('POST', '/applications', input),
  updateApplication: (id: string, patch: Partial<ApplicationInput>) => request<Application>('PATCH', `/applications/${encodeURIComponent(id)}`, patch),
  uploadDocument: (id: string, kind: DocumentKind, file: File) =>
    request<{ kind: DocumentKind; mime: string; size: number }>('PUT', `/applications/${encodeURIComponent(id)}/documents/${kind}`, undefined, {
      body: file,
      type: file.type,
    }),
  submit: (id: string) => request<Application>('POST', `/applications/${encodeURIComponent(id)}/submit`),
  confirm: (id: string) => request<Application>('POST', `/applications/${encodeURIComponent(id)}/confirm`),
  forfeit: (id: string) => request<Application>('POST', `/applications/${encodeURIComponent(id)}/forfeit`),

  createPayment: (id: string) => request<CreatedPayment>('POST', `/applications/${encodeURIComponent(id)}/payments`),
  latestPayment: (id: string) => request<LatestPayment>('GET', `/applications/${encodeURIComponent(id)}/payments/latest`),
};

export const isEditable = (s: ApplicationStatus) => EDITABLE_STATUSES.includes(s);
