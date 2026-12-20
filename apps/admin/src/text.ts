import type { ApplicationStatus, RoundPhase } from '@adm/shared';
import type { PaymentStatus } from './api';
import { ApiError } from './api';

/** Thai labels for application statuses (same wording as apps/web/src/text.ts). */
export const STATUS_LABEL: Record<ApplicationStatus, string> = {
  DRAFT: 'ร่าง',
  PENDING_PAYMENT: 'รอชำระเงิน',
  PAID: 'ชำระเงินแล้ว',
  UNDER_REVIEW: 'กำลังตรวจเอกสาร',
  RETURNED: 'ส่งกลับให้แก้ไข',
  VERIFIED: 'ตรวจเอกสารแล้ว',
  ADMITTED: 'ผ่านการคัดเลือก',
  REJECTED: 'ไม่ผ่านการคัดเลือก',
  CONFIRMED: 'ยืนยันสิทธิ์แล้ว',
  FORFEITED: 'สละสิทธิ์แล้ว',
};

/** Same wording as apps/web/src/text.ts. */
export const PAYMENT_STATUS_LABEL: Record<PaymentStatus, string> = {
  PENDING: 'รอชำระ',
  PAID: 'ชำระแล้ว',
  EXPIRED: 'หมดอายุ',
  FAILED: 'ไม่สำเร็จ',
  DUPLICATE: 'ชำระซ้ำ',
};

export const PHASE_LABEL: Record<RoundPhase, string> = {
  OPEN: 'เปิดรับสมัคร',
  REVIEW: 'ตรวจเอกสาร',
  ANNOUNCED: 'ประกาศผลแล้ว',
  CLOSED: 'ปิดรอบแล้ว',
};

export const RESULT_LABEL = { ADMIT: 'รับ', REJECT: 'ไม่รับ' } as const;
export const DOC_LABEL = { PHOTO: 'รูปถ่าย', TRANSCRIPT: 'ใบแสดงผลการเรียน' } as const;
export const ROLE_LABEL = { reviewer: 'ผู้ตรวจเอกสาร', admin: 'ผู้ดูแลระบบ' } as const;

export const ACCESS_REQUIRED = 'ต้องเข้าสู่ระบบผ่าน Cloudflare Access ก่อน กรุณาโหลดหน้านี้ใหม่เพื่อเข้าสู่ระบบ';
export const NO_STAFF_ACCESS = 'บัญชีนี้ไม่มีสิทธิ์เจ้าหน้าที่ กรุณาติดต่อผู้ดูแลระบบ';

const ERROR_TEXT: Record<string, string> = {
  NETWORK: 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ กรุณาลองใหม่',
  BAD_GATEWAY: 'เชื่อมต่อระบบหลังบ้านไม่ได้ กรุณาลองใหม่',
  UNAUTHENTICATED: ACCESS_REQUIRED,
  FORBIDDEN: 'คุณไม่มีสิทธิ์ทำรายการนี้',
  BAD_ORIGIN: 'คำขอไม่ได้มาจากหน้าเว็บนี้',
  BAD_REQUEST: 'คำขอไม่ถูกต้อง',
  VALIDATION_FAILED: 'ข้อมูลไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง',
  NOT_FOUND: 'ไม่พบข้อมูล',
  CONFLICT: 'ข้อมูลถูกเปลี่ยนไปแล้ว กรุณาโหลดใหม่แล้วลองอีกครั้ง',
  INVALID_TRANSITION: 'ทำรายการนี้กับใบสมัครในสถานะปัจจุบันไม่ได้',
  FORBIDDEN_ACTOR: 'ทำรายการนี้กับใบสมัครในสถานะปัจจุบันไม่ได้',
  NOT_VERIFIED: 'ใส่ผลได้เฉพาะใบสมัครที่ตรวจเอกสารแล้ว',
  ROUND_NOT_IN_REVIEW: 'รอบนี้ไม่ได้อยู่ในช่วงตรวจเอกสาร',
  ROUND_ALREADY_ACTIVE: 'มีรอบที่ยังไม่ปิดอยู่แล้ว เปิดได้ทีละรอบ',
  ROUND_CLOSED: 'รอบนี้ปิดแล้ว',
  INTERNAL: 'ระบบขัดข้อง กรุณาลองใหม่',
};

export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (ERROR_TEXT[e.code]) return ERROR_TEXT[e.code]!;
    if (e.status === 401) return ACCESS_REQUIRED;
    if (e.status === 403) return ERROR_TEXT.FORBIDDEN!;
  }
  return 'เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง';
}

const TZ = 'Asia/Bangkok';

/** Date/time in Thai, Bangkok time. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '–';
  return new Date(iso).toLocaleString('th-TH', { dateStyle: 'medium', timeStyle: 'short', timeZone: TZ });
}

export function formatTime(iso: string): string {
  return new Date(iso).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', timeZone: TZ });
}

export const formatNumber = (n: number) => n.toLocaleString('th-TH');

/** "1,250.5" / "1250.50" baht → satang integer, exactly (no floating point); null if not a valid amount. */
export function bahtToSatang(raw: string): number | null {
  const m = /^(\d{1,9})(?:\.(\d{1,2}))?$/.exec(raw.replace(/,/g, '').trim());
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}
