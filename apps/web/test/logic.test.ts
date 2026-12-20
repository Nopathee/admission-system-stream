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
  it('REJECTED without a PAID payment: payment step is not drawn as done', () => {
    expect(timelineClasses(app({ status: 'REJECTED' }))[1]).toBe('todo');
    expect(timelineClasses(app({ status: 'REJECTED', latestPayment: pay('EXPIRED') }))[1]).toBe('todo');
  });
  it('REJECTED after paying: payment step done, announce step marked problem', () => {
    expect(timelineClasses(app({ status: 'REJECTED', latestPayment: pay('PAID') }))).toEqual(['done', 'done', 'done', 'problem', 'todo']);
  });
  it('other statuses keep their position', () => {
    expect(timelineClasses(app({ status: 'PENDING_PAYMENT' }))).toEqual(['done', 'current', 'todo', 'todo', 'todo']);
    expect(timelineClasses(app({ status: 'CONFIRMED' }))).toEqual(['done', 'done', 'done', 'done', 'done']);
  });
});

describe('pay page state', () => {
  it('isPaidOrBeyond: anything but DRAFT / PENDING_PAYMENT counts as paid', () => {
    expect(isPaidOrBeyond('DRAFT')).toBe(false);
    expect(isPaidOrBeyond('PENDING_PAYMENT')).toBe(false);
    for (const s of ['PAID', 'UNDER_REVIEW', 'RETURNED', 'VERIFIED', 'ADMITTED', 'CONFIRMED'] as const) expect(isPaidOrBeyond(s)).toBe(true);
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
  });
  it('isUnauthenticated: only an ApiError with status 401', () => {
    expect(isUnauthenticated(new ApiError(401, 'UNAUTHENTICATED'))).toBe(true);
    expect(isUnauthenticated(new ApiError(500, 'INTERNAL'))).toBe(false);
    expect(isUnauthenticated(new Error('x'))).toBe(false);
  });
});

describe('editableApplication', () => {
  const round = (id: string, phase: 'OPEN' | 'CLOSED') => ({ id, name: 'r', phase, opensAt: '', closesAt: '', announceAt: '', confirmDeadline: '' });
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
});
