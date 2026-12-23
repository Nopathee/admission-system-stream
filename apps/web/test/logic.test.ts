import { describe, it, expect } from 'vitest';
import { ApiError, type Application } from '../src/api-types';
import { errorText } from '../src/text';
import { editableApplication, isPaidOrBeyond, isUnauthenticated, programLocked, settledPayView, timelineClasses } from '../src/logic';

const app = (over: Partial<Application> = {}): Application => ({
  id: 'a1',
  code: 'APP00000001',
  roundId: 'r1',
  status: 'DRAFT',
  program: { id: 'prog-cs', faculty: 'f', name: 'n' },
  fee: 50000,
  firstName: 'x',
  lastName: 'y',
  nationalIdMasked: null,
  phone: '0812345678',
  documents: [],
  paid: false,
  ...over,
});

describe('errorText', () => {
  it('maps PROGRAM_LOCKED to the fixed Thai text', () => {
    expect(errorText(new ApiError(409, 'PROGRAM_LOCKED'))).toBe('เปลี่ยนสาขาไม่ได้หลังส่งใบสมัครแล้ว');
  });
  it('ignores inherited Object.prototype keys (own keys only)', () => {
    const generic = 'เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง';
    for (const code of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
      expect(errorText(new ApiError(500, code))).toBe(generic);
    }
  });
});

describe('programLocked', () => {
  it('only a DRAFT (or a new application) may change program', () => {
    expect(programLocked(null)).toBe(false);
    expect(programLocked(app({ status: 'DRAFT' }))).toBe(false);
    expect(programLocked(app({ status: 'RETURNED' }))).toBe(true);
    expect(programLocked(app({ status: 'PENDING_PAYMENT' }))).toBe(true);
  });
});

describe('timelineClasses', () => {
  const pay = (status: 'PAID' | 'EXPIRED') => ({ ref: 'P1', status, amountSatang: 50000, expiresAt: 'x', paidAt: null });
  it('unpaid REJECTED (server paid=false): payment and review steps todo, announce step problem', () => {
    expect(timelineClasses(app({ status: 'REJECTED' }))).toEqual(['done', 'todo', 'todo', 'problem', 'todo']);
    // latestPayment no longer decides: the server-side flag does.
    expect(timelineClasses(app({ status: 'REJECTED', latestPayment: pay('PAID') }))).toEqual(['done', 'todo', 'todo', 'problem', 'todo']);
  });
  it('paid REJECTED keeps payment and review done, even if the latest payment is not PAID', () => {
    expect(timelineClasses(app({ status: 'REJECTED', paid: true }))).toEqual(['done', 'done', 'done', 'problem', 'todo']);
    expect(timelineClasses(app({ status: 'REJECTED', paid: true, latestPayment: pay('EXPIRED') }))).toEqual(['done', 'done', 'done', 'problem', 'todo']);
  });
  it('other statuses keep their position', () => {
    expect(timelineClasses(app({ status: 'PENDING_PAYMENT' }))).toEqual(['done', 'current', 'todo', 'todo', 'todo']);
    expect(timelineClasses(app({ status: 'CONFIRMED', paid: true }))).toEqual(['done', 'done', 'done', 'done', 'done']);
  });
});

describe('pay page state', () => {
  it('isPaidOrBeyond: whitelist of statuses only reachable after paying; REJECTED is not one', () => {
    for (const s of ['PAID', 'UNDER_REVIEW', 'RETURNED', 'VERIFIED', 'ADMITTED', 'CONFIRMED', 'FORFEITED'] as const) expect(isPaidOrBeyond(s)).toBe(true);
    for (const s of ['DRAFT', 'PENDING_PAYMENT', 'REJECTED'] as const) expect(isPaidOrBeyond(s)).toBe(false);
  });
  it('settledPayView after a re-fetch', () => {
    expect(settledPayView(null, 'expired')).toEqual({ kind: 'not-payable', app: null });
    const paid = app({ status: 'PAID' });
    expect(settledPayView(paid, 'expired')).toEqual({ kind: 'paid', app: paid });
    expect(settledPayView(paid, null)).toEqual({ kind: 'paid', app: paid });
    const pending = app({ status: 'PENDING_PAYMENT' });
    expect(settledPayView(pending, 'failed')).toEqual({ kind: 'expired', app: pending, reason: 'failed' });
    expect(settledPayView(pending, 'expired')).toEqual({ kind: 'expired', app: pending, reason: 'expired' });
    expect(settledPayView(pending, null)).toEqual({ kind: 'not-payable', app: pending });
    const draft = app({ status: 'DRAFT' });
    expect(settledPayView(draft, 'expired')).toEqual({ kind: 'not-payable', app: draft });
    // Rejected at announce while still unpaid: not "paid".
    const rejected = app({ status: 'REJECTED' });
    expect(settledPayView(rejected, 'expired')).toEqual({ kind: 'not-payable', app: rejected });
    expect(settledPayView(rejected, null)).toEqual({ kind: 'not-payable', app: rejected });
  });
  it('isUnauthenticated: only an ApiError with status 401', () => {
    expect(isUnauthenticated(new ApiError(401, 'UNAUTHENTICATED'))).toBe(true);
    expect(isUnauthenticated(new ApiError(500, 'INTERNAL'))).toBe(false);
    expect(isUnauthenticated(new Error('x'))).toBe(false);
  });
});

describe('editableApplication', () => {
  const round = (id: string, phase: 'OPEN' | 'REVIEW' | 'CLOSED') => ({ id, name: 'r', phase, opensAt: '', closesAt: '', announceAt: '', confirmDeadline: '' });
  it('an application from an earlier round does not block applying in a new OPEN round', () => {
    const old = app({ roundId: 'r1', status: 'CONFIRMED' });
    expect(editableApplication(old, round('r2', 'OPEN'))).toBeNull();
  });
  it('otherwise the application is kept (Apply then redirects a non-editable one to /status)', () => {
    const cur = app({ roundId: 'r2', status: 'RETURNED' });
    expect(editableApplication(cur, round('r2', 'OPEN'))).toBe(cur);
    const old = app({ roundId: 'r1', status: 'CONFIRMED' });
    expect(editableApplication(old, null)).toBe(old);
    expect(editableApplication(null, round('r2', 'OPEN'))).toBeNull();
  });
  it('an old-round DRAFT is never editable outside its round: no round, or a round not OPEN → null', () => {
    const oldDraft = app({ roundId: 'r1', status: 'DRAFT' });
    expect(editableApplication(oldDraft, null)).toBeNull();
    expect(editableApplication(oldDraft, round('r2', 'REVIEW'))).toBeNull();
    const oldReturned = app({ roundId: 'r1', status: 'RETURNED' });
    expect(editableApplication(oldReturned, null)).toBeNull();
    // Its own round still counts.
    expect(editableApplication(oldDraft, round('r1', 'REVIEW'))).toBe(oldDraft);
  });
});
