import { EDITABLE_STATUSES, type ApplicationInput, type ApplicationStatus, type RoundPhase } from '@adm/shared';

/**
 * Typed client for the api Worker, reached same-origin through the web Worker's /api/* proxy.
 * Request bodies use the shared Zod-derived types; response shapes mirror apps/api/src/routes/*.ts
 * (those views are not exported from @adm/shared).
 */

export type Program = { id: string; faculty: string; name: string; feeSatang: number; seats: number };

export type Round = {
  id: string;
  name: string;
  phase: RoundPhase;
  opensAt: string;
  closesAt: string;
  announceAt: string;
  confirmDeadline: string;
};

export type DocumentKind = 'PHOTO' | 'TRANSCRIPT';
export type PaymentStatus = 'PENDING' | 'PAID' | 'EXPIRED' | 'FAILED' | 'DUPLICATE';

/** GET /api/applications/mine, POST/PATCH /api/applications… (applicationView in the api). */
export type Application = {
  id: string;
  code: string;
  status: ApplicationStatus;
  program: { id: string; faculty: string; name: string } | null;
  fee: number;
  firstName: string;
  lastName: string;
  nationalIdMasked: string | null;
  phone: string;
  documents: { kind: DocumentKind; mime: string; size: number }[];
  result?: 'ADMIT' | 'REJECT';
  returnComment?: string;
  latestPayment?: { ref: string; status: PaymentStatus; amountSatang: number; expiresAt: string; paidAt: string | null };
};

/** POST /api/applications/:id/payments */
export type CreatedPayment = { paymentId: string; qrPayload: string; amountSatang: number; expiresAt: string; status: PaymentStatus };
/** GET /api/applications/:id/payments/latest */
export type LatestPayment = { status: PaymentStatus; expiresAt: string; amountSatang: number };

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(code);
    this.name = 'ApiError';
  }
}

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
