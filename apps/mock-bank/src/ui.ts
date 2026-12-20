import { formatBaht } from '@adm/shared';
import type { ChargeRow } from './env';

export function esc(v: unknown): string {
  return String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const STATUS_TH: Record<ChargeRow['status'], string> = { PENDING: 'รอชำระ', SUCCEEDED: 'จ่ายสำเร็จแล้ว', FAILED: 'จ่ายไม่สำเร็จ', CANCELLED: 'ยกเลิกแล้ว' };

/** The UI's only stylesheet, inlined; the CSP allows exactly this text by its SHA-256 hash (security-headers.ts). */
export const STYLE = `body{font-family:system-ui,sans-serif;margin:0;background:#f4f6f8;color:#1a2330}header{background:#0b3d91;color:#fff;padding:12px 20px}
header a{color:#fff;margin-right:16px}main{padding:20px;max-width:1100px;margin:auto}table{width:100%;border-collapse:collapse;background:#fff}
th,td{padding:8px;border-bottom:1px solid #dde3ea;text-align:left;font-size:14px}.btn{padding:4px 10px;border:0;border-radius:4px;color:#fff;cursor:pointer;margin:2px 0}
.ok{background:#1b8a3a}.no{background:#c0392b}.alt{background:#555}.exp{color:#c0392b;font-weight:600}textarea{width:100%;height:100px}form{display:inline}.muted{color:#667}`;

function layout(title: string, body: string): string {
  return `<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLE}</style></head>
<body><header><strong>ธนาคารจำลอง (Mock Bank)</strong> &nbsp; <a href="/">รายการเรียกเก็บเงิน</a><a href="/pay">สแกน/วาง QR</a></header><main>${body}</main></body></html>`;
}

function actionForm(providerRef: string, action: 'pay' | 'replay', field: 'outcome' | 'mode', value: string, label: string, cls: string): string {
  return `<form method="post" action="/charges/${esc(encodeURIComponent(providerRef))}/${action}"><input type="hidden" name="${field}" value="${esc(value)}"><button class="btn ${cls}" type="submit">${esc(label)}</button></form>`;
}

export function chargeActions(c: ChargeRow): string {
  if (c.status === 'PENDING') {
    return actionForm(c.provider_ref, 'pay', 'outcome', 'success', 'จ่ายสำเร็จ', 'ok') + ' ' + actionForm(c.provider_ref, 'pay', 'outcome', 'fail', 'จ่ายไม่สำเร็จ', 'no');
  }
  if (c.status === 'CANCELLED') return '<span class="muted">ยกเลิกแล้ว — ชำระไม่ได้</span>';
  return actionForm(c.provider_ref, 'replay', 'mode', 'same', 'ส่ง webhook ซ้ำ', 'alt') + ' ' + actionForm(c.provider_ref, 'replay', 'mode', 'bad-signature', 'ส่ง webhook ลายเซ็นผิด', 'alt');
}

function expiry(c: ChargeRow, now: number): string {
  const expired = Date.parse(c.expires_at) < now;
  return `${esc(c.expires_at)}${expired ? ' <span class="exp">หมดอายุ</span>' : ''}`;
}

export function renderIndex(charges: ChargeRow[], now: number): string {
  const rows = charges
    .map(
      (c) => `<tr><td>${esc(c.provider_ref)}</td><td>${esc(c.application_code)}</td><td>${esc(c.payment_ref)}</td>
<td>฿${esc(formatBaht(c.amount_satang))}</td><td>${esc(STATUS_TH[c.status])}</td><td>${expiry(c, now)}</td><td>${chargeActions(c)}</td></tr>`,
    )
    .join('');
  return layout(
    'Mock Bank',
    `<h2>รายการเรียกเก็บเงิน</h2><table><thead><tr><th>รหัสอ้างอิงธนาคาร</th><th>เลขใบสมัคร</th><th>Payment Ref</th><th>ยอดเงิน</th><th>สถานะ</th><th>หมดอายุ</th><th>การทำงาน</th></tr></thead><tbody>${
      rows || '<tr><td colspan="7" class="muted">ยังไม่มีรายการ</td></tr>'
    }</tbody></table>`,
  );
}

export function renderPay(payload: string, result: { kind: 'none' } | { kind: 'invalid' } | { kind: 'notfound' } | { kind: 'found'; charge: ChargeRow }, now: number): string {
  let out = `<h2>สแกน/วาง QR</h2><form method="get" action="/pay"><p>วางข้อมูล QR PromptPay (payload):</p><textarea name="payload">${esc(payload)}</textarea><p><button class="btn alt" type="submit">ตรวจสอบ</button></p></form>`;
  if (result.kind === 'invalid') out += '<p class="exp">QR ไม่ถูกต้อง</p>';
  if (result.kind === 'notfound') out += '<p class="exp">ไม่พบรายการเรียกเก็บเงินที่ตรงกับ QR นี้</p>';
  if (result.kind === 'found') {
    const c = result.charge;
    out += `<h3>พบรายการ</h3><p>${esc(c.provider_ref)} · ใบสมัคร ${esc(c.application_code)} · ฿${esc(formatBaht(c.amount_satang))} · ${esc(STATUS_TH[c.status])} · หมดอายุ ${expiry(c, now)}</p><p>${chargeActions(c)}</p>`;
  }
  return layout('สแกน QR', out);
}
