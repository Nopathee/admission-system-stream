import { EDITABLE_STATUSES, type ApplicationStatus } from '@adm/shared';
import { ApiError, type Application, type Round } from './api-types';

/** Pure page logic (no React), unit-tested in test/logic.test.ts. */

/** The program (and so the fee) is fixed once an application leaves DRAFT (api: 409 PROGRAM_LOCKED). */
export function programLocked(app: Application | null): boolean {
  return app !== null && app.status !== 'DRAFT';
}

/**
 * The application the Apply page works on. /applications/mine falls back to an earlier round's
 * application. That one must not stop the applicant from starting a new one in an OPEN round, and an
 * old DRAFT/RETURNED is never editable outside its own round (with no round or a round not OPEN, Apply
 * then shows "not open"). An old final application (CONFIRMED, REJECTED, …) is kept: Apply redirects it to /status.
 */
export function editableApplication(mine: Application | null, round: Round | null): Application | null {
  if (mine && mine.roundId !== round?.id && (round?.phase === 'OPEN' || EDITABLE_STATUSES.includes(mine.status))) return null;
  return mine;
}

export const TIMELINE_STEPS = 5;
export type StepClass = 'done' | 'current' | 'problem' | 'todo';

/** Where each status sits on the status timeline; `problem` marks a step that ended badly or needs the applicant. */
const POSITION: Record<ApplicationStatus, { step: number; state: 'current' | 'problem' | 'done' }> = {
  DRAFT: { step: 0, state: 'current' },
  PENDING_PAYMENT: { step: 1, state: 'current' },
  PAID: { step: 2, state: 'current' },
  UNDER_REVIEW: { step: 2, state: 'current' },
  RETURNED: { step: 2, state: 'problem' },
  VERIFIED: { step: 3, state: 'current' },
  ADMITTED: { step: 4, state: 'current' },
  REJECTED: { step: 3, state: 'problem' },
  CONFIRMED: { step: 4, state: 'done' },
  FORFEITED: { step: 4, state: 'problem' },
};

/** Step index on the timeline where the application currently is. */
export const timelineStep = (status: ApplicationStatus): number => POSITION[status].step;

/**
 * Class of each timeline step. A REJECTED application may never have been paid (announce rejects
 * PENDING_PAYMENT too): unless the server says it was paid, its payment and review steps are 'todo'.
 */
export function timelineClasses(app: Application): StepClass[] {
  const pos = POSITION[app.status];
  return Array.from({ length: TIMELINE_STEPS }, (_, i): StepClass => {
    if (app.status === 'REJECTED' && !app.paid && (i === 1 || i === 2)) return 'todo';
    return i < pos.step ? 'done' : i === pos.step ? pos.state : 'todo';
  });
}

/** Statuses only reachable after paying. REJECTED is not one: announce also rejects unpaid applications. */
const PAID_OR_BEYOND: readonly ApplicationStatus[] = ['PAID', 'UNDER_REVIEW', 'RETURNED', 'VERIFIED', 'ADMITTED', 'CONFIRMED', 'FORFEITED'];

export function isPaidOrBeyond(status: ApplicationStatus): boolean {
  return PAID_OR_BEYOND.includes(status);
}

export type SettledPayView =
  | { kind: 'paid'; app: Application }
  | { kind: 'expired'; app: Application; reason: 'expired' | 'failed' }
  | { kind: 'not-payable'; app: Application | null };

/**
 * The /pay view after re-fetching the application: paid if its status is only reachable after paying; otherwise the
 * expired/failed notice (only while still PENDING_PAYMENT and a reason is given); else not payable.
 */
export function settledPayView(fresh: Application | null, reason: 'expired' | 'failed' | null): SettledPayView {
  if (!fresh) return { kind: 'not-payable', app: null };
  if (isPaidOrBeyond(fresh.status)) return { kind: 'paid', app: fresh };
  if (fresh.status === 'PENDING_PAYMENT' && reason) return { kind: 'expired', app: fresh, reason };
  return { kind: 'not-payable', app: fresh };
}

export function isUnauthenticated(e: unknown): boolean {
  return e instanceof ApiError && e.status === 401;
}
