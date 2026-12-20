import type { ApplicationStatus, ProgramInput, RoundInput, RoundPhase } from '@adm/shared';

/**
 * Typed client for the staff API, reached same-origin through the admin Worker's /api/admin/* proxy.
 * Cloudflare Access sits in front of the whole Worker and adds the identity header itself, so requests
 * carry no credentials of their own. Response shapes mirror apps/api/src/routes/admin/*.ts.
 */

export type StaffRole = 'reviewer' | 'admin';
export type Me = { email: string; role: StaffRole; demoMode: boolean };

export type PaymentStatus = 'PENDING' | 'PAID' | 'EXPIRED' | 'FAILED' | 'DUPLICATE';
export type DocumentKind = 'PHOTO' | 'TRANSCRIPT';
export type Result = 'ADMIT' | 'REJECT';
export type Page<T> = { items: T[]; page: number; pageSize: number; total: number };

/** GET /api/admin/applications items (no national id at all). */
export type ApplicationRow = {
  id: string;
  code: string;
  roundId: string;
  programId: string;
  status: ApplicationStatus;
  firstName: string;
  lastName: string;
  result: Result | null;
  submittedAt: string | null;
  updatedAt: string;
};

export type Review = { action: 'VERIFY' | 'RETURN'; comment: string | null; reviewerEmail: string; createdAt: string };

/** GET /api/admin/applications/:id (audited VIEW_PII). */
export type ApplicationDetail = {
  id: string;
  code: string;
  status: ApplicationStatus;
  program: { id: string; faculty: string; name: string } | null;
  fee: number;
  firstName: string;
  lastName: string;
  nationalId: string | null;
  phone: string;
  email: string | null;
  documents: { kind: DocumentKind; mime: string; size: number }[];
  roundId: string;
  result: Result | null;
  returnComment?: string;
  submittedAt: string | null;
  updatedAt: string;
  reviews: Review[];
  latestPayment?: { ref: string; status: PaymentStatus; amountSatang: number; expiresAt: string; paidAt: string | null };
};

export type ResultOutcome = { id: string; result: Result; admittedCount: number; seats: number; overCapacity: boolean };

export type Round = { id: string; name: string; phase: RoundPhase; opensAt: string; closesAt: string; announceAt: string; confirmDeadline: string };
export type Program = { id: string; faculty: string; name: string; feeSatang: number; seats: number; active: boolean };
export type AnnounceOutcome = { admitted: number; rejected: number; verifiedWithoutResult: number; emailsFailed: number; round: Round };
export type ResetOutcome = { round: Round; filesDeleted: number; filesRemaining: boolean };

export type Alert = { id: string; kind: string; message: string; createdAt: string; resolvedAt: string | null };
export type Live = {
  byStatus: Record<ApplicationStatus, number>;
  revenueByProgram: { programId: string; name: string; satang: number }[];
  payments: Record<Lowercase<PaymentStatus>, number>;
  deadLetters: number;
  openAlerts: Alert[];
};
export type TrendBucket = { t: string; requests: number; errors: number; p95Ms: number };
export type Trends =
  | { available: true; minutes: number; buckets: TrendBucket[]; funnel: { otp_requested: number; application_submitted: number; payment_paid: number } }
  | { available: false };

export type InboxMessage = { id: string; to: string; subject: string; body: string; createdAt: string };
export type AuditEntry = {
  id: string;
  actor: string;
  action: string;
  entity: string;
  entityId: string;
  before: unknown;
  after: unknown;
  createdAt: string;
};

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(code);
    this.name = 'ApiError';
  }
}

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(`/api/admin${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
      cache: 'no-store',
      // An expired Access session answers with a redirect to the Access login page; following it
      // cross-origin would only surface as a network error.
      redirect: 'manual',
    });
  } catch {
    throw new ApiError(0, 'NETWORK');
  }
  if (res.type === 'opaqueredirect') throw new ApiError(401, 'UNAUTHENTICATED');
  if (!res.ok) {
    let code = 'HTTP_ERROR';
    try {
      const data = (await res.json()) as { error?: { code?: unknown } } | null;
      if (typeof data?.error?.code === 'string') code = data.error.code;
    } catch {
      // not JSON
    }
    throw new ApiError(res.status, code);
  }
  return res;
}

async function json<T>(method: string, path: string, body?: unknown): Promise<T> {
  return (await (await send(method, path, body)).json()) as T;
}

const id = encodeURIComponent;
const qs = (params: Record<string, string | number | undefined>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : '';
};

export const api = {
  me: () => json<Me>('GET', '/me'),

  live: () => json<Live>('GET', '/dashboard/live'),
  trends: (minutes = 60) => json<Trends>('GET', `/dashboard/trends${qs({ minutes })}`),

  applications: (f: { status?: string; programId?: string; roundId?: string; page?: number }) =>
    json<Page<ApplicationRow>>('GET', `/applications${qs(f)}`),
  application: (appId: string) => json<ApplicationDetail>('GET', `/applications/${id(appId)}`),
  /** The stored file as a Blob (typed by the api's content-type). Audited VIEW_DOCUMENT. */
  document: async (appId: string, kind: DocumentKind) => (await send('GET', `/applications/${id(appId)}/documents/${kind}`)).blob(),
  review: (appId: string, action: 'VERIFY' | 'RETURN', comment?: string) =>
    json<{ id: string; code: string; status: ApplicationStatus }>('POST', `/applications/${id(appId)}/review`, { action, comment }),
  setResult: (appId: string, result: Result) => json<ResultOutcome>('PUT', `/applications/${id(appId)}/result`, { result }),

  rounds: () => json<Round[]>('GET', '/rounds'),
  createRound: (input: RoundInput) => json<Round>('POST', '/rounds', input),
  updateRound: (roundId: string, input: Partial<RoundInput>) => json<Round>('PATCH', `/rounds/${id(roundId)}`, input),
  announce: (roundId: string) => json<AnnounceOutcome>('POST', `/rounds/${id(roundId)}/announce`),
  advance: (roundId: string) => json<Round>('POST', `/rounds/${id(roundId)}/advance`),
  demoReset: () => json<ResetOutcome>('POST', '/demo/reset'),

  programs: () => json<Program[]>('GET', '/programs'),
  createProgram: (input: ProgramInput) => json<Program>('POST', '/programs', input),
  updateProgram: (programId: string, input: Partial<ProgramInput>) => json<Program>('PATCH', `/programs/${id(programId)}`, input),

  inbox: (f: { to?: string; page?: number }) => json<Page<InboxMessage>>('GET', `/inbox${qs(f)}`),
  audit: (f: { entityId?: string; page?: number }) => json<Page<AuditEntry>>('GET', `/audit${qs(f)}`),
};
