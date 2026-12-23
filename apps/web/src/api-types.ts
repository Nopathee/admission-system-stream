import type { ApplicationStatus, RoundPhase } from '@adm/shared';

/**
 * Response shapes of the api Worker and its error class, kept free of fetch/DOM so the pure page logic
 * (src/logic.ts, src/text.ts) can be unit-tested in the Workers test pool. Re-exported by ./api.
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
  /** The round this application belongs to (may be an earlier, CLOSED round). */
  roundId: string;
  status: ApplicationStatus;
  program: { id: string; faculty: string; name: string } | null;
  fee: number;
  firstName: string;
  lastName: string;
  nationalIdMasked: string | null;
  phone: string;
  documents: { kind: DocumentKind; mime: string; size: number }[];
  /** Server-side: some payment of this application is PAID (the latest one may not be). */
  paid: boolean;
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
