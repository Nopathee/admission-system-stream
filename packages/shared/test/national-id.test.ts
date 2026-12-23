import { describe, expect, it } from 'vitest';
import { isValidThaiNationalId, maskNationalId } from '../src/national-id';
import { formatBaht } from '../src/money';

describe('national id', () => {
  it('validates checksum', () => {
    expect(isValidThaiNationalId('1101700230708')).toBe(true);
    expect(isValidThaiNationalId('1101700230705')).toBe(false);
    expect(isValidThaiNationalId('123')).toBe(false);
    expect(isValidThaiNationalId('110170023070a')).toBe(false);
  });
  it('masks', () => {
    expect(maskNationalId('1101700230708')).toBe('1-xxxx-xxxxx-xx-8');
  });
});

describe('formatBaht', () => {
  it('formats satang', () => {
    expect(formatBaht(125000)).toBe('1,250.00');
    expect(formatBaht(5)).toBe('0.05');
    expect(formatBaht(35000)).toBe('350.00');
  });
});
