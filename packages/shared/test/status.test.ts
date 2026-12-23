import { describe, expect, it } from 'vitest';
import {
  EDITABLE_STATUSES,
  TransitionError,
  nextPhase,
  transition,
  type Actor,
  type ApplicationEvent,
  type ApplicationStatus,
} from '../src/index';

const applicant: Actor = { kind: 'applicant', applicantId: 'a1' };
const staff: Actor = { kind: 'staff', email: 's@x.test', role: 'reviewer' };
const admin: Actor = { kind: 'staff', email: 'a@x.test', role: 'admin' };
const system: Actor = { kind: 'system' };

const rows: [ApplicationEvent, ApplicationStatus, ApplicationStatus, Actor[]][] = [
  ['SUBMIT', 'DRAFT', 'PENDING_PAYMENT', [applicant]],
  ['PAYMENT_CONFIRMED', 'PENDING_PAYMENT', 'PAID', [system]],
  ['BEGIN_REVIEW', 'PAID', 'UNDER_REVIEW', [system]],
  ['RETURN', 'UNDER_REVIEW', 'RETURNED', [staff, admin]],
  ['RESUBMIT', 'RETURNED', 'UNDER_REVIEW', [applicant]],
  ['VERIFY', 'UNDER_REVIEW', 'VERIFIED', [staff, admin]],
  ['ANNOUNCE_ADMIT', 'VERIFIED', 'ADMITTED', [system]],
  ['CONFIRM', 'ADMITTED', 'CONFIRMED', [applicant]],
  ['FORFEIT', 'ADMITTED', 'FORFEITED', [applicant, system]],
  ...(['PENDING_PAYMENT', 'PAID', 'UNDER_REVIEW', 'RETURNED', 'VERIFIED'] as const).map(
    (f) => ['ANNOUNCE_REJECT', f, 'REJECTED', [system]] as [ApplicationEvent, ApplicationStatus, ApplicationStatus, Actor[]],
  ),
];

describe('transition', () => {
  it.each(rows)('%s: %s -> %s', (event, from, to, actors) => {
    for (const actor of actors) expect(transition(from, event, actor)).toBe(to);
  });

  it('rejects an event from the wrong status', () => {
    try {
      transition('DRAFT', 'VERIFY', staff);
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(TransitionError);
      expect((e as TransitionError).code).toBe('INVALID_TRANSITION');
    }
  });

  it('rejects the wrong actor kind', () => {
    try {
      transition('UNDER_REVIEW', 'VERIFY', applicant);
      expect.unreachable();
    } catch (e) {
      expect((e as TransitionError).code).toBe('FORBIDDEN_ACTOR');
    }
  });

  it('system may forfeit', () => {
    expect(transition('ADMITTED', 'FORFEIT', system)).toBe('FORFEITED');
  });

  it('applicant cannot announce or reject', () => {
    expect(() => transition('VERIFIED', 'ANNOUNCE_ADMIT', applicant)).toThrow(TransitionError);
    expect(() => transition('PAID', 'ANNOUNCE_REJECT', staff)).toThrow(TransitionError);
  });

  it('terminal statuses accept no events', () => {
    for (const s of ['REJECTED', 'CONFIRMED', 'FORFEITED'] as const)
      expect(() => transition(s, 'CONFIRM', applicant)).toThrow(TransitionError);
  });
});

describe('EDITABLE_STATUSES', () => {
  it('is DRAFT and RETURNED', () => {
    expect(EDITABLE_STATUSES).toEqual(['DRAFT', 'RETURNED']);
  });
});

describe('nextPhase', () => {
  it('advances', () => {
    expect(nextPhase('OPEN')).toBe('REVIEW');
    expect(nextPhase('REVIEW')).toBe('ANNOUNCED');
    expect(nextPhase('ANNOUNCED')).toBe('CLOSED');
  });
  it('throws on CLOSED', () => {
    expect(() => nextPhase('CLOSED')).toThrow();
  });
});
