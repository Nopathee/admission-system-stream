# ระบบรับสมัครนักศึกษา (University Admission) — Design

วันที่: 2026-12-20 · ส่งงาน: 2026-12-24

## 1. เจตนาและเหตุผล

งานประกอบการสัมภาษณ์งาน: ระบบรับสมัครนักศึกษามหาวิทยาลัย ตั้งแต่สมัคร → จ่ายค่าสมัครด้วย QR → ตรวจใบสมัคร → ประกาศผล → ยืนยันสิทธิ์ deploy บน Cloudflare โดยใช้ ecosystem ของ Cloudflare ทั้งหมด และ monitor ได้

เจ้าของงานจะ **demo ด้วยการคลิกเองต่อหน้ากรรมการ** ทั้ง flow ต้องจบได้ในประมาณ 1 ชั่วโมง

จุดที่ต้องโชว์เป็นหลัก (ตามลำดับ): **ความปลอดภัย, การออกแบบระบบ, การ deploy, monitoring**

## 2. Goals / Non-goals / Anti-goals

**Goals**
- Flow ครบ: สมัคร → จ่ายเงิน → ตรวจ → ประกาศผล → ยืนยัน/สละสิทธิ์
- QR ชำระเงินแบบ PromptPay (EMVCo) ผ่าน payment gateway จำลอง
- Deploy อัตโนมัติ (CI/CD) แยก staging / production
- Monitoring: log, metrics dashboard, แจ้งเตือน
- Demo ครบ flow ใน ~1 ชม. โดยไม่ต้องรอเวลาจริง

**Non-goals**
- ไม่ต่อธนาคาร / gateway จริง (มีแค่ adapter interface รองรับในอนาคต)
- ไม่มี automated E2E test (Playwright) — demo ด้วยมือ
- ไม่มี realtime WebSocket — ใช้ polling
- ไม่ทำหลายภาษา — UI ภาษาไทย
- ไม่มีการจ่ายเงินรอบสอง (เช่นค่ามัดจำตอนยืนยันสิทธิ์)

**Anti-goals** (แม้ทำงานได้ก็ถือว่าล้มเหลว)
- Secret / key อยู่ในโค้ดหรือ repo
- Webhook ปลอมหรือส่งซ้ำแล้วทำให้ใบสมัครกลายเป็น "จ่ายแล้ว"
- ข้อมูลส่วนบุคคล (เลขบัตรประชาชน, ไฟล์เอกสาร) เข้าถึงได้โดยไม่มีสิทธิ์
- Demo ติดเพราะต้องรอเวลา หรือต้องเปิดอีเมลจริง

## 3. Constraints

- ใช้บริการ Cloudflare เท่านั้น: Workers, Workers Static Assets, D1, R2, KV, Queues, Cron Triggers, Turnstile, Access, Workers Logs/Observability, Analytics Engine, Notifications, Rate Limiting binding
- เวลาทำ 4 วัน (20–24 ธ.ค. 2026)
- **Workers Free plan** และ **ไม่มี custom domain** (ทุกอย่างบน `*.workers.dev`)
  - CPU 10 ms/request, 100k requests/วัน, 50 subrequests/request
  - Queues ใช้ได้บน Free (ตั้งแต่ ก.พ. 2026): 10k operations/วัน, retention 24 ชม.
  - ผลต่อ design: สร้างรูป QR **ฝั่ง browser** (server ส่งแค่ payload string), ไม่ hash/อ่านไฟล์ทั้งไฟล์ — ตรวจ magic bytes แค่ไม่กี่ byte แรกแล้ว stream ลง R2, ใช้ WebCrypto (native) สำหรับ AES-GCM/HMAC/SHA-256 ไม่ใช้ bcrypt/scrypt, cron schedule เดียวทำหลายงาน

## 4. Approaches

| แบบ | สรุป | ข้อแลกเปลี่ยน |
|---|---|---|
| **A. API Worker + SPA แยก (เลือก)** | React SPA, API Worker (Hono), Worker ธนาคารจำลองแยก, Queue consumer ส่งเมล | ขอบเขต API ชัด อธิบายความปลอดภัยง่าย, ธนาคารจำลองแยกจริง, ขนาดพอดี 4 วัน |
| B. Full-stack SSR ก้อนเดียว (React Router v7) | หน้าเว็บ + API อยู่ด้วยกัน | เร็วสุด แต่ API ปนกับ UI อธิบาย security boundary ยาก |
| C. Microservices หลาย Worker | auth / application / payment / notify แยกผ่าน service binding | ดูใหญ่ แต่ชิ้นเยอะ เสี่ยงไม่ทันเวลา |

เจ้าของงานเลือก **A**

## 5. สิ่งที่เจ้าของงานตัดสินใจแล้ว

- ใช้ **payment gateway จำลอง** แทน Omise/2C2P (ไม่จ่ายเงินจริง ไม่สมัครบัญชี) แต่ออกแบบ adapter ให้สลับของจริงได้
- ขอบเขตครบ lifecycle ถึง **ประกาศผลและยืนยันสิทธิ์**
- ผู้สมัครเข้าระบบด้วย **อีเมล + OTP**
- ข้อมูลใบสมัคร: ชื่อ-นามสกุล, เลขบัตรประชาชน, เบอร์โทร, อีเมล, เลือก 1 สาขาต่อใบ, แนบรูปถ่าย + transcript
- **ค่าสมัครต่างกันตามสาขา** (ข้อมูลจำลอง)
- Demo ด้วยมือ จบใน ~1 ชม.
- **ไม่มี custom domain**, ใช้ **Workers Free plan**
- เจ้าหน้าที่ล็อกอิน Cloudflare Access ด้วย **GitHub** (ตั้ง GitHub เป็น identity provider ใน Zero Trust, policy อนุญาตเฉพาะอีเมลใน allowlist)
- **ทุก env (รวม production) ส่งอีเมลเข้ากล่องจดหมายจำลอง** — mailer adapter มีตัวเดียวคือ `DevInboxMailer`; interface เปิดไว้ให้เสียบผู้ให้บริการจริงภายหลัง
- เน้นความปลอดภัย, การออกแบบ, deploy, monitoring

## 6. ภาพรวมระบบ

```
Browser ──► [web Worker: SPA static assets]
                 │  /api/*  (service binding → same origin)
                 ▼
            [api Worker (Hono)] ──► D1 (ข้อมูลหลัก, OTP, session)
                 │  │  │          ──► R2 (เอกสารแนบ)
                 │  │  │          ──► KV (cache config/สาขา)
                 │  │  └► Analytics Engine (metrics)
                 │  └► Queue "notifications" ──► [notify consumer] ──► mailer adapter
                 │                                                       └► dev inbox (D1)
                 ▲ webhook (HMAC)
            [mock-bank Worker] (หน้าเว็บกด "จ่าย" + ยิง webhook)

Cron Triggers (api Worker): หมดอายุ QR, สละสิทธิ์อัตโนมัติ, retry/reconcile
[admin Worker: SPA แอดมิน + dev inbox] ── ทั้ง Worker อยู่หลัง Cloudflare Access
                 │  /api/admin/*  (service binding)
                 ▼
            [api Worker]
```

**ไม่มี custom domain** → ทุก Worker อยู่บน `*.workers.dev` และ Access ล็อกได้ทั้ง Worker เท่านั้น (ล็อกราย path ไม่ได้) จึงแยกหน้าแอดมินเป็น **admin Worker ของตัวเอง** ที่อยู่หลัง Access ทั้งตัว:
- `web` (public): หน้าผู้สมัคร + ส่งต่อ `/api/*` (ยกเว้น `/api/admin/*` → 404)
- `admin` (Access ทั้งตัว): หน้าแอดมิน, dashboard, dev inbox, ปุ่ม demo; ส่งต่อ `/api/admin/*` ไป api Worker พร้อม Access JWT
- `mock-bank` (public): หน้าจำลองธนาคาร
- `api` (ไม่มี public route)

Repo เป็น monorepo (pnpm workspaces): `apps/web`, `apps/admin`, `apps/api`, `apps/mock-bank`, `packages/shared` (Zod schemas, types, สถานะ)

**Builder's call:** web Worker ส่งต่อ `/api/*` ไป api Worker ด้วย service binding เพื่อให้ทุกอย่างอยู่ origin เดียว (cookie `SameSite=Strict` ใช้ได้, ไม่ต้องตั้ง CORS)

**Builder's call:** api Worker **ไม่มี public route** (`workers_dev: false`, ไม่มี custom route) — ทุก request รวมถึง webhook จาก mock-bank เข้าผ่าน web Worker เท่านั้น ป้องกันการเลี่ยง Access

## 7. ผู้ใช้และสิทธิ์

| Role | เข้าระบบ | ทำอะไรได้ |
|---|---|---|
| ผู้สมัคร | อีเมล + OTP | สร้าง/แก้ใบสมัครของตัวเอง, จ่ายเงิน, ดูสถานะ, ยืนยัน/สละสิทธิ์ |
| เจ้าหน้าที่ (reviewer) | Cloudflare Access | ดูใบสมัคร + เอกสาร, ผ่าน / ตีกลับ, ใส่ผล |
| แอดมิน | Cloudflare Access | ทุกอย่างของ reviewer + จัดการรอบ/สาขา, ประกาศผล, dashboard, ปุ่ม demo |

Role ของ staff กำหนดจากอีเมลใน Access JWT เทียบกับตาราง `staff` ใน D1 — api Worker **ต้องตรวจ Access JWT เอง** (ตรวจ signature กับ certs ของ team, aud) ไม่เชื่อแค่ header

## 8. Lifecycle ใบสมัคร

```
DRAFT → PENDING_PAYMENT → PAID → UNDER_REVIEW ⇄ RETURNED
                                     ↓
                                  VERIFIED → (ประกาศผล) ADMITTED / REJECTED
                                                          ↓
                                               CONFIRMED / FORFEITED
```

- State machine อยู่ใน `packages/shared` เป็นที่เดียว ทุก transition ผ่านฟังก์ชันเดียวที่ตรวจ role + สถานะเดิม และเขียน audit log
- `PAID → UNDER_REVIEW`: อัตโนมัติทันทีที่จ่ายสำเร็จ
- `RETURNED`: ผู้สมัครแก้ข้อมูล/ไฟล์แล้วส่งใหม่ ไม่ต้องจ่ายซ้ำ
- ใส่ผล ADMITTED/REJECTED ได้เฉพาะใบที่ VERIFIED แต่ผู้สมัครเห็นผล **เมื่อแอดมินกด "ประกาศผล" ของรอบ** เท่านั้น
- ยืนยันสิทธิ์ = กดปุ่ม (ไม่มีค่าใช้จ่าย) ภายในกำหนด เลยกำหนด → FORFEITED โดย cron
- **Builder's call:** ใบที่ยังไม่ VERIFIED ตอนประกาศผล → REJECTED

## 9. รอบรับสมัครและ Demo mode

ตาราง `rounds`: ชื่อรอบ, `opens_at`, `closes_at`, `announce_at`, `confirm_deadline`, `phase` (`OPEN` → `REVIEW` → `ANNOUNCED` → `CLOSED`)

- **Builder's call:** cron เลื่อนเฟส `OPEN → REVIEW` ตาม `closes_at` อัตโนมัติ; การ **ประกาศผลเป็นการกดของแอดมินเสมอ** (`announce_at` แค่แสดงให้ผู้สมัครเห็นว่าประมาณเมื่อไร); `ANNOUNCED → CLOSED` อัตโนมัติหลัง `confirm_deadline` (พร้อมทำ FORFEITED); ใน demo mode ปุ่ม "ไปเฟสถัดไป" ทำ transition เดียวกันทันที
- **Builder's call:** `programs.seats` แสดงผล + เตือนแอดมินเมื่อใส่ผล ADMITTED เกินจำนวนที่นั่ง ไม่บล็อก และไม่มีระบบสำรอง (waitlist)
- เปิดได้ทีละรอบ, ผู้สมัคร 1 คน (ตามเลขบัตร) มีได้ 1 ใบต่อรอบ
- ทุกช่วงเวลาตั้งเป็นนาทีได้ (QR TTL, OTP TTL, confirm deadline)
- **Demo mode** (เปิดผ่าน env var `DEMO_MODE`; ปุ่มเลื่อนเฟส/รีเซ็ตเปิดได้ทั้ง staging และ production เพราะ demo บน production):
  - ปุ่มแอดมิน "ไปเฟสถัดไป" และ "รีเซ็ตข้อมูล demo"
  - หน้า **กล่องจดหมายจำลอง** ใน admin Worker แสดงทุกอีเมลที่ระบบส่ง (OTP, ใบเสร็จ, แจ้งผล) — อยู่หลัง Access
  - seed สาขาตัวอย่าง ~6 สาขาค่าสมัครต่างกัน และ staff 2 คน
- คู่มือ demo (`docs/demo-script.md`) ทีละขั้น ภายใน 1 ชม.

## 10. การชำระเงิน

**สร้าง QR**
- payload แบบ PromptPay Bill Payment (EMVCo tag 30): biller ID จำลอง, Ref1 = เลขใบสมัคร, Ref2 = payment id, ยอดเงินตามสาขา, CRC16
- ตาราง `payments`: id, application_id, amount, status (`PENDING`/`PAID`/`EXPIRED`/`FAILED`), expires_at, provider_ref
- ใบหนึ่งมี payment `PENDING` ที่ยังไม่หมดอายุได้ทีละอัน; QR หมดอายุ (default 15 นาที) กดสร้างใหม่ได้
- เงินเก็บเป็นหน่วยสตางค์ (integer)

**Gateway adapter**
```ts
interface PaymentGateway {
  createCharge(input): Promise<{ providerRef; qrPayload; expiresAt }>
  verifyWebhook(req): Promise<WebhookEvent>   // throw ถ้าลายเซ็นผิด
  getCharge(providerRef): Promise<ChargeStatus> // สำหรับ reconcile
}
```
ทำ `MockBankGateway` ตัวเดียว

**mock-bank Worker**
- API `POST /charges`, `GET /charges/:ref` (เรียกจาก api Worker, ต้องมี API key)
- หน้าเว็บ: วาง/สแกน QR หรือเลือก charge → กด "จ่ายสำเร็จ" / "จ่ายไม่สำเร็จ"
- ยิง webhook ไป api Worker พร้อม header `X-Signature` = HMAC-SHA256(secret, timestamp + "." + body), `X-Timestamp`, `X-Event-Id`
- **Builder's call:** retry ผ่าน Queue ของ mock-bank เอง (`delaySeconds` แบบ backoff, สูงสุด ~5 ครั้ง) ไม่ retry ภายใน request; mock-bank มี D1 ของตัวเองเก็บ charges
- หน้า mock-bank มีปุ่ม "ส่ง webhook ซ้ำ" และ "ส่ง webhook ลายเซ็นผิด" ไว้โชว์กรรมการว่าระบบปฏิเสธ/ไม่บันทึกซ้ำ

**ฝั่ง api รับ webhook**
- ตรวจลายเซ็นแบบ constant-time, timestamp ต่างไม่เกิน 5 นาที
- `event_id` unique ในตาราง `webhook_events` → ส่งซ้ำไม่มีผล (idempotent)
- ตรวจยอดเงิน + ref ตรงกับ payment; ไม่ตรง → บันทึก + metric + ไม่เปลี่ยนสถานะ
- Cron ทุก 1–5 นาที: ทำ payment หมดอายุเป็น EXPIRED; payment ที่ PENDING นานผิดปกติ → `getCharge` เพื่อกระทบยอด (กัน webhook หาย)
- หน้าผู้สมัคร poll สถานะทุก 3 วินาทีขณะแสดง QR
- ส่งอีเมลใบเสร็จผ่าน Queue

## 11. Authentication ผู้สมัคร

- ขอ OTP: ต้องผ่าน **Turnstile** + rate limit (ต่ออีเมล และต่อ IP)
- OTP 6 หลัก, เก็บเป็น hash ใน **D1** (ตาราง `otp_challenges`), TTL 5 นาที, ลองผิดได้ 5 ครั้ง — นับครั้งด้วย conditional `UPDATE ... WHERE attempts < 5` (atomic) **ไม่ใช้ KV** เพราะ KV ไม่มี atomic increment และ eventually consistent
- rate limit: Rate Limiting binding กัน burst ระยะสั้น (ต่อ IP, ช่วง 60 วิ) + ตัวนับใน D1 สำหรับช่วงยาว (เช่น ขอ OTP ได้ 5 ครั้ง/ชม. ต่ออีเมล)
- สำเร็จ → session id สุ่ม (เก็บ hash) ใน **D1** ตาราง `sessions` (หมดอายุ 24 ชม., logout ลบทันที), cookie `HttpOnly; Secure; SameSite=Strict`
- ทุก request ที่เปลี่ยนข้อมูลตรวจ `Origin` header (CSRF)
- ข้อความตอบกลับตอนขอ OTP เหมือนกันเสมอ (ไม่บอกว่าอีเมลมีในระบบหรือไม่)

## 12. ความปลอดภัย (สรุปจุดที่จะโชว์)

- **ข้อมูลส่วนบุคคล:** เลขบัตรประชาชนเข้ารหัส AES-GCM (key ใน Workers Secrets) + เก็บ HMAC hash แยกไว้ใช้ตรวจซ้ำ; แสดงผลแบบ mask
- **ไฟล์:** อัปโหลดผ่าน api Worker → R2 (bucket private), ตรวจ type ด้วย magic bytes (JPEG/PNG/PDF), จำกัดขนาด (เช่น 5 MB), ตั้งชื่อไฟล์ใหม่เป็น UUID; ดาวน์โหลดผ่าน api ที่ตรวจสิทธิ์เท่านั้น
- **Input:** Zod validate ทุก endpoint, ใช้ prepared statement (Drizzle) เสมอ
- **Authorization:** ผู้สมัครเข้าถึงได้เฉพาะใบของตัวเอง (ตรวจ owner ทุก query); staff ผ่าน Access JWT + role ใน D1
- **Headers:** CSP, HSTS, X-Content-Type-Options, Referrer-Policy, frame-ancestors none
- **Audit log:** ตาราง `audit_logs` (ใคร, ทำอะไร, กับอะไร, เมื่อไร, ก่อน/หลัง) ทุก transition และทุกการกระทำของ staff; ดูได้ในหน้าแอดมิน
- **Secrets:** ทั้งหมดใน Workers Secrets / GitHub Actions secrets ไม่มีใน repo; มี `.dev.vars.example`
- **Webhook:** ตามข้อ 10
- เอกสาร `docs/security.md` สรุป threat model สั้นๆ (STRIDE ระดับหัวข้อ) + มาตรการที่ตอบแต่ละข้อ

## 13. Monitoring

- **Workers Logs / Observability** เปิดทุก Worker; log เป็น JSON มี `requestId`, route, status, latency, userType (ไม่ log PII/OTP)
- **Analytics Engine** dataset เดียว เขียน event: `request`, `otp_requested`, `application_submitted`, `payment_created`, `payment_paid`, `payment_failed`, `webhook_rejected`, `error`
- **Dashboard ในหน้าแอดมิน:** ตัวเลขสด (ยอดตามสถานะ, รายได้, ขนาด DLQ/ webhook ล้ม) อ่านจาก **D1**; กราฟแนวโน้ม (error rate, latency, funnel ตามเวลา) อ่านจาก **Analytics Engine SQL API** ผ่าน api Worker ด้วย API token ใน secret (ข้อมูล AE ช้าไม่กี่นาทีและอาจถูก sample — ระบุบนหน้าจอ):
  - ผู้สมัครแยกตามสถานะ, รายได้ค่าสมัครแยกสาขา
  - funnel: OTP → ส่งใบ → จ่าย → ผ่านตรวจ
  - อัตราจ่ายสำเร็จ, webhook ที่ถูกปฏิเสธ
  - error rate, p95 latency
- **Health check** `GET /api/health` (ตรวจ D1, KV, R2)
- **แจ้งเตือน:** cron ทุก 5 นาทีตรวจ error rate จาก Analytics Engine + ผล health check + DLQ ถ้าเกินเกณฑ์ → บันทึกตาราง `alerts` (แสดงแถบแดงบน dashboard) และส่งออกผ่าน mailer adapter; เสริมด้วย Cloudflare Notifications ที่บัญชีรองรับ (ต้องตรวจบนบัญชีจริง — Health Checks ต้องมี zone Pro ขึ้นไป)
- Queue มี dead-letter queue; จำนวนใน DLQ แสดงใน dashboard

## 14. Deploy

- **wrangler.jsonc** แต่ละ app มี env `staging` และ `production` (D1/R2/KV/Queue แยกกันต่อ env)
- **GitHub Actions:**
  - PR: typecheck, lint, unit test
  - merge `main` → apply D1 migrations staging → deploy staging
  - tag / manual approve → migrations production → deploy production
- Secrets ตั้งด้วย `wrangler secret put` / GitHub environments
- Migration ด้วย Drizzle Kit → SQL ไฟล์ใน repo
- README: วิธีตั้งค่าจากศูนย์ (สร้าง resources, secrets, Access, Turnstile)

## 15. Tests

- Vitest + `@cloudflare/vitest-pool-workers` สำหรับ api
- ต้องมี: state machine transitions, PromptPay payload + CRC, webhook signature/timestamp/idempotency, authorization (ใบคนอื่น), OTP rate limit/attempts
- ไม่มี UI E2E อัตโนมัติ

## 16. Data model (ร่าง)

`programs`(id, faculty, name, fee_satang, seats) · `rounds` · `applicants`(id, email) · `applications`(id, round_id, applicant_id, program_id, status, first_name, last_name, national_id_enc, national_id_hash, phone, result, submitted_at, …) · `documents`(id, application_id, kind, r2_key, mime, size) · `payments` · `webhook_events` · `reviews`(application_id, reviewer, action, comment) · `staff`(email, role) · `otp_challenges` · `sessions` · `rate_counters` · `alerts` · `audit_logs` · `dev_inbox`(to, subject, body, created_at)

## 17. หน้าจอ

ผู้สมัคร: ล็อกอิน OTP · กรอกใบสมัคร (หลายขั้น + บันทึกร่าง) · อัปโหลดไฟล์ · จ่ายเงิน (QR + countdown) · สถานะใบสมัคร (timeline) · ผล + ยืนยัน/สละสิทธิ์

Staff/แอดมิน: รายการใบสมัคร (filter สถานะ/สาขา) · ตรวจใบ (ดูเอกสาร, ผ่าน/ตีกลับ+เหตุผล) · ใส่ผล · จัดการรอบ/สาขา · ประกาศผล · dashboard · audit log · ปุ่ม demo

ธนาคารจำลอง: รายการ charge · หน้าจ่าย

กล่องจดหมายจำลอง

## 18. ปล่อยให้ builder ตัดสิน

- UI kit / styling (แนะนำ Tailwind), routing library ฝั่ง SPA
- โครงสร้างโฟลเดอร์ภายในแต่ละ app
- รายละเอียด schema คอลัมน์ / index
- ค่าตัวเลขเริ่มต้นที่ไม่ได้ระบุ (polling interval, retry policy)
- การทำ export CSV (ถ้าเวลาเหลือ)

## 19. ลำดับงานคร่าวๆ

1. วัน 1: monorepo, D1 schema, auth OTP, ใบสมัคร + อัปโหลด, deploy staging ได้ตั้งแต่วันแรก
2. วัน 2: payment + mock-bank + webhook + cron, ตรวจใบสมัคร
3. วัน 3: ประกาศผล/ยืนยันสิทธิ์, monitoring dashboard, security headers, tests
4. วัน 4: CI/CD production, README, security.md, demo-script, ซ้อม demo
