export type ApplicationStatus =
  | 'DRAFT' | 'PENDING_PAYMENT' | 'PAID' | 'UNDER_REVIEW' | 'RETURNED'
  | 'VERIFIED' | 'ADMITTED' | 'REJECTED' | 'CONFIRMED' | 'FORFEITED';

export type ApplicationEvent =
  | 'SUBMIT' | 'PAYMENT_CONFIRMED' | 'BEGIN_REVIEW' | 'RETURN' | 'RESUBMIT'
  | 'VERIFY' | 'ANNOUNCE_ADMIT' | 'ANNOUNCE_REJECT' | 'CONFIRM' | 'FORFEIT';

export type Actor =
  | { kind: 'applicant'; applicantId: string }
  | { kind: 'staff'; email: string; role: 'reviewer' | 'admin' }
  | { kind: 'system' };

export type ActorKind = Actor['kind'];

export class TransitionError extends Error {
  constructor(
    public readonly code: 'INVALID_TRANSITION' | 'FORBIDDEN_ACTOR',
    message: string,
  ) {
    super(message);
    this.name = 'TransitionError';
  }
}

interface Rule {
  from: readonly ApplicationStatus[];
  to: ApplicationStatus;
  actors: readonly ActorKind[];
}

const RULES: Record<ApplicationEvent, Rule> = {
  SUBMIT: { from: ['DRAFT'], to: 'PENDING_PAYMENT', actors: ['applicant'] },
  PAYMENT_CONFIRMED: { from: ['PENDING_PAYMENT'], to: 'PAID', actors: ['system'] },
  BEGIN_REVIEW: { from: ['PAID'], to: 'UNDER_REVIEW', actors: ['system'] },
  RETURN: { from: ['UNDER_REVIEW'], to: 'RETURNED', actors: ['staff'] },
  RESUBMIT: { from: ['RETURNED'], to: 'UNDER_REVIEW', actors: ['applicant'] },
  VERIFY: { from: ['UNDER_REVIEW'], to: 'VERIFIED', actors: ['staff'] },
  ANNOUNCE_ADMIT: { from: ['VERIFIED'], to: 'ADMITTED', actors: ['system'] },
  ANNOUNCE_REJECT: {
    from: ['PENDING_PAYMENT', 'PAID', 'UNDER_REVIEW', 'RETURNED', 'VERIFIED'],
    to: 'REJECTED',
    actors: ['system'],
  },
  CONFIRM: { from: ['ADMITTED'], to: 'CONFIRMED', actors: ['applicant'] },
  FORFEIT: { from: ['ADMITTED'], to: 'FORFEITED', actors: ['applicant', 'system'] },
};

export function transition(
  from: ApplicationStatus,
  event: ApplicationEvent,
  actor: Actor,
): ApplicationStatus {
  const rule = RULES[event];
  if (!rule.from.includes(from)) {
    throw new TransitionError('INVALID_TRANSITION', `${event} not allowed from ${from}`);
  }
  if (!rule.actors.includes(actor.kind)) {
    throw new TransitionError('FORBIDDEN_ACTOR', `${actor.kind} cannot perform ${event}`);
  }
  return rule.to;
}

export const EDITABLE_STATUSES: ApplicationStatus[] = ['DRAFT', 'RETURNED'];

export type RoundPhase = 'OPEN' | 'REVIEW' | 'ANNOUNCED' | 'CLOSED';

const NEXT_PHASE: Record<Exclude<RoundPhase, 'CLOSED'>, RoundPhase> = {
  OPEN: 'REVIEW',
  REVIEW: 'ANNOUNCED',
  ANNOUNCED: 'CLOSED',
};

export function nextPhase(p: RoundPhase): RoundPhase {
  if (p === 'CLOSED') throw new Error('Round is already CLOSED');
  return NEXT_PHASE[p];
}
