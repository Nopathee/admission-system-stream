export interface BillPaymentInput {
  billerId: string;
  ref1: string;
  ref2: string;
  amountSatang: number;
}

const AID = 'A000000677010112';

/** CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF. Returns 4 uppercase hex chars. */
export function crc16(input: string): string {
  let crc = 0xffff;
  for (let i = 0; i < input.length; i++) {
    crc ^= (input.charCodeAt(i) & 0xff) << 8;
    for (let b = 0; b < 8; b++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function tlv(id: string, value: string): string {
  if (value.length > 99) throw new Error('TLV value too long');
  return `${id}${value.length.toString().padStart(2, '0')}${value}`;
}

export function buildBillPaymentPayload(i: BillPaymentInput): string {
  if (!/^\d{15}$/.test(i.billerId)) throw new Error('billerId must be 15 digits');
  if (!/^[A-Z0-9]{1,20}$/.test(i.ref1) || !/^[A-Z0-9]{1,20}$/.test(i.ref2)) {
    throw new Error('ref1/ref2 must be uppercase alphanumeric, max 20');
  }
  if (!Number.isInteger(i.amountSatang) || i.amountSatang <= 0) throw new Error('invalid amount');
  const amount = `${Math.floor(i.amountSatang / 100)}.${(i.amountSatang % 100).toString().padStart(2, '0')}`;
  const merchant = tlv('00', AID) + tlv('01', i.billerId) + tlv('02', i.ref1) + tlv('03', i.ref2);
  const body =
    tlv('00', '01') + tlv('01', '12') + tlv('30', merchant) + tlv('53', '764') + tlv('54', amount) + tlv('58', 'TH') + '6304';
  return body + crc16(body);
}

function parseTlv(s: string): Map<string, string> | null {
  const out = new Map<string, string>();
  let pos = 0;
  while (pos < s.length) {
    if (pos + 4 > s.length) return null;
    const id = s.slice(pos, pos + 2);
    const lenStr = s.slice(pos + 2, pos + 4);
    if (!/^\d{2}$/.test(id) || !/^\d{2}$/.test(lenStr)) return null;
    const len = Number(lenStr);
    if (pos + 4 + len > s.length) return null;
    out.set(id, s.slice(pos + 4, pos + 4 + len));
    pos += 4 + len;
  }
  return out;
}

export function parseBillPaymentPayload(payload: string): BillPaymentInput | null {
  try {
    if (payload.length < 8 || payload.slice(-8, -4) !== '6304') return null;
    const body = payload.slice(0, -4);
    if (crc16(body) !== payload.slice(-4)) return null;
    const top = parseTlv(payload.slice(0, -8));
    if (!top) return null;
    const merchant = top.get('30');
    const amount = top.get('54');
    if (!merchant || !amount || !/^\d+\.\d{2}$/.test(amount)) return null;
    const m = parseTlv(merchant);
    if (!m || m.get('00') !== AID) return null;
    const billerId = m.get('01');
    const ref1 = m.get('02');
    const ref2 = m.get('03');
    if (!billerId || !ref1 || !ref2) return null;
    const [b, s] = amount.split('.') as [string, string];
    return { billerId, ref1, ref2, amountSatang: Number(b) * 100 + Number(s) };
  } catch {
    return null;
  }
}
