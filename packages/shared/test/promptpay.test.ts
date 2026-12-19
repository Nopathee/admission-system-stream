import { describe, expect, it } from 'vitest';
import { buildBillPaymentPayload, crc16, parseBillPaymentPayload } from '../src/promptpay';

const input = { billerId: '010556999999901', ref1: 'APP7K2Q9XMA', ref2: 'P8H3NQ2ZT4WR', amountSatang: 35000 };

describe('promptpay', () => {
  it('crc16 CCITT-FALSE', () => {
    expect(crc16('123456789')).toBe('29B1');
  });
  it('round-trips', () => {
    const p = buildBillPaymentPayload(input);
    expect(p).toContain('5406350.00');
    expect(p).toMatch(/6304[0-9A-F]{4}$/);
    expect(parseBillPaymentPayload(p)).toEqual(input);
  });
  it('rejects tampered payload', () => {
    const p = buildBillPaymentPayload(input);
    const i = p.indexOf('5406');
    const bad = p.slice(0, i + 4) + (p[i + 4] === '3' ? '4' : '3') + p.slice(i + 5);
    expect(parseBillPaymentPayload(bad)).toBeNull();
  });
  it('never throws on garbage', () => {
    expect(parseBillPaymentPayload('')).toBeNull();
    expect(parseBillPaymentPayload('00')).toBeNull();
    expect(parseBillPaymentPayload('0002019999')).toBeNull();
  });
});
