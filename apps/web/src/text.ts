import type { ApplicationStatus } from '@adm/shared';
import { ApiError, type PaymentStatus } from './api-types';

/** Thai labels for application statuses. */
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

export const PAYMENT_STATUS_LABEL: Record<PaymentStatus, string> = {
  PENDING: 'รอชำระ',
  PAID: 'ชำระแล้ว',
  EXPIRED: 'หมดอายุ',
  FAILED: 'ไม่สำเร็จ',
  DUPLICATE: 'ชำระซ้ำ',
};

const ERROR_TEXT: Record<string, string> = {
  NETWORK: 'เชื่อมต่อเซิร์ฟเวอร์ไม่ได้ กรุณาลองใหม่',
  TURNSTILE_FAILED: 'การยืนยันว่าไม่ใช่บอทไม่ผ่าน กรุณาลองใหม่',
  RATE_LIMITED: 'ขอรหัสบ่อยเกินไป กรุณารอสักครู่แล้วลองใหม่',
  INVALID_CODE: 'รหัสไม่ถูกต้องหรือหมดอายุแล้ว',
  TOO_MANY_ATTEMPTS: 'กรอกรหัสผิดเกินจำนวนครั้งที่กำหนด กรุณาขอรหัสใหม่',
  UNAUTHENTICATED: 'กรุณาเข้าสู่ระบบ',
  VALIDATION_FAILED: 'ข้อมูลไม่ถูกต้อง กรุณาตรวจสอบอีกครั้ง',
  BAD_REQUEST: 'คำขอไม่ถูกต้อง',
  BAD_ORIGIN: 'คำขอไม่ได้มาจากหน้าเว็บนี้',
  NOT_FOUND: 'ไม่พบข้อมูล',
  ROUND_CLOSED: 'รอบนี้ปิดรับสมัครแล้ว',
  ALREADY_APPLIED: 'คุณมีใบสมัครในรอบนี้แล้ว',
  DUPLICATE_NATIONAL_ID: 'เลขบัตรประชาชนนี้ถูกใช้สมัครในรอบนี้แล้ว',
  INVALID_PROGRAM: 'สาขาที่เลือกไม่เปิดรับสมัคร',
  NOT_EDITABLE: 'ใบสมัครนี้แก้ไขไม่ได้แล้ว',
  MISSING_DOCUMENTS: 'กรุณาแนบเอกสารให้ครบ',
  FILE_TOO_LARGE: 'ไฟล์ใหญ่เกิน 5 MB',
  UNSUPPORTED_TYPE: 'ชนิดไฟล์ไม่รองรับ',
  UPLOAD_FAILED: 'อัปโหลดไม่สำเร็จ กรุณาลองใหม่',
  NOT_PAYABLE: 'ใบสมัครนี้ไม่อยู่ในขั้นชำระเงิน',
  DEADLINE_PASSED: 'เลยกำหนดยืนยันสิทธิ์แล้ว',
  INVALID_TRANSITION: 'ทำรายการนี้กับใบสมัครในสถานะปัจจุบันไม่ได้',
  PROGRAM_LOCKED: 'เปลี่ยนสาขาไม่ได้หลังส่งใบสมัครแล้ว',
};

export function errorText(e: unknown): string {
  // Own keys only: a code such as "toString" must not resolve to an Object.prototype member.
  if (e instanceof ApiError && Object.hasOwn(ERROR_TEXT, e.code)) return ERROR_TEXT[e.code]!;
  return 'เกิดข้อผิดพลาด กรุณาลองใหม่อีกครั้ง';
}

/** Date/time in Thai, Bangkok time. */
export function formatDateTime(iso: string): string {
  return new Date(iso).toLocaleString('th-TH', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Bangkok' });
}
