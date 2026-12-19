# University Admission System Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** ระบบรับสมัครนักศึกษาครบ lifecycle (OTP → ใบสมัคร → จ่าย PromptPay QR ผ่าน gateway จำลอง → ตรวจ → ประกาศผล → ยืนยัน/สละสิทธิ์) บน Cloudflare Workers Free plan พร้อม monitoring และ CI/CD

**Architecture:** 4 Workers บน `*.workers.dev`: `web` (SPA ผู้สมัคร, public, proxy `/api/*`), `admin` (SPA staff, หลัง Cloudflare Access ทั้งตัว, proxy `/api/admin/*`), `api` (Hono, ไม่มี public route, รับผ่าน service binding เท่านั้น), `mock-bank` (gateway จำลอง, D1 + Queue ของตัวเอง) โค้ดร่วม (state machine, Zod, PromptPay, HMAC) อยู่ใน `packages/shared`

**Tech Stack:** TypeScript, pnpm workspaces, Hono, Drizzle ORM (D1/sqlite), Zod, jose, Vitest + `@cloudflare/vitest-pool-workers`, React 18 + Vite + React Router + TanStack Query + Tailwind, `qrcode` (browser), wrangler 4, GitHub Actions

**Spec:** `docs/specs/2026-12-20-admission-system-design.md` — อ่านคู่กับแผนนี้เสมอ

## Global Constraints

- Cloudflare เท่านั้น; Workers **Free plan**: CPU 10 ms/request, 50 subrequests/request, 100k req/วัน → ห้าม bcrypt/scrypt, ห้ามอ่าน/hash ไฟล์ทั้งไฟล์, รูป QR วาดฝั่ง browser
- ไม่มี custom domain: ทุก Worker บน `*.workers.dev`; Access ป้องกันทั้ง `admin` Worker
- `api` Worker: `workers_dev: false`, ไม่มี routes
- เงินเป็นสตางค์ (integer) ทุกที่; แสดงผลเป็นบาท 2 ตำแหน่ง
- UI ภาษาไทย
- ห้ามมี secret ใน repo; มี `.dev.vars.example` ทุก app ที่ใช้ secret
- ห้าม log PII (เลขบัตร, เบอร์, OTP, session id, ชื่อ)
- OTP: 6 หลัก, TTL 5 นาที, ผิดได้ 5 ครั้ง, ขอได้ 5 ครั้ง/ชม./อีเมล และ 20 ครั้ง/ชม./IP
- Session: 24 ชม., cookie `__Host-sid; HttpOnly; Secure; SameSite=Strict; Path=/`
- QR TTL default 15 นาที (`PAYMENT_TTL_MINUTES`), webhook timestamp skew ≤ 300 วินาที
- ไฟล์: JPEG/PNG/PDF เท่านั้น (magic bytes), ≤ 5 MB, ชื่อใน R2 = `applications/{applicationId}/{uuid}`
- ผู้สมัคร 1 คน (ตาม hash เลขบัตร) 1 ใบต่อรอบ; เปิดได้ทีละรอบ
- ทุก transition ของใบสมัครผ่าน `transition()` ใน shared และเขียน `audit_logs`
- Cron schedule เดียว `* * * * *` ใน api; งาน alert รันเมื่อ `minute % 5 === 0`

## Review Focus

- **เลขบัตรประชาชนผิด checksum / คนเดิมสมัครซ้ำด้วยอีเมลอื่นในรอบเดียวกัน** → 400 กับเลขผิด checksum, 409 `DUPLICATE_NATIONAL_ID` กับคนซ้ำ (Task 5)
- **Webhook "สำเร็จ" มาถึงหลัง QR หมดอายุแล้ว** → เงินจริงต้องไม่หาย: ถ้าใบยัง `PENDING_PAYMENT` ให้รับและเปลี่ยนเป็นจ่ายแล้ว; ถ้าใบจ่ายไปแล้วด้วย payment อื่น → payment นี้เป็น `DUPLICATE` และขึ้นใน dashboard ว่าต้องคืนเงิน (Task 8)
- **ผู้สมัครแก้ข้อมูลหรืออัปโหลดไฟล์หลังส่งใบแล้ว (ไม่ใช่ DRAFT/RETURNED)** → 409 `NOT_EDITABLE` (Task 5)
- **ไฟล์ปลอมนามสกุล (exe เปลี่ยนชื่อเป็น .pdf) หรือใหญ่เกิน 5 MB** → 415 / 413 และไม่มี object ใน R2 (Task 5)
- **รอบปิดขณะผู้สมัครค้าง `PENDING_PAYMENT`** → สร้าง QR ใหม่ไม่ได้ (409 `ROUND_CLOSED`) แต่ webhook ของ charge ที่ออกไปแล้วยังรับได้ (Task 8)

---

## File Structure

```
package.json, pnpm-workspace.yaml, tsconfig.base.json, .gitignore, eslint.config.js
.github/workflows/ci.yml, deploy.yml
docs/specs/…, docs/security.md, docs/demo-script.md, README.md
packages/shared/src/
  status.ts        state machine (ApplicationStatus, transition, RoundPhase, nextPhase)
  schemas.ts       Zod: applicationInput, otpRequest, otpVerify, review, result, round, program
  national-id.ts   isValidThaiNationalId, maskNationalId
  promptpay.ts     crc16, buildBillPaymentPayload, parseBillPaymentPayload
  webhook.ts       signWebhook, verifyWebhookSignature, WebhookEvent type
  money.ts         formatBaht
apps/api/
  wrangler.jsonc, vitest.config.ts, drizzle.config.ts, migrations/*.sql, seed/
  src/index.ts           Hono app + scheduled + queue handlers export
  src/env.ts             Env type
  src/db/schema.ts       Drizzle tables
  src/lib/crypto.ts      encryptPII, decryptPII, hmacHex, sha256Hex, randomToken, timingSafeEqual
  src/lib/errors.ts      ApiError, error handler
  src/lib/audit.ts       writeAudit
  src/lib/rate-limit.ts  hitCounter
  src/lib/metrics.ts     metric, requestMetrics middleware
  src/lib/notify.ts      enqueueEmail, Mailer, DevInboxMailer, handleNotifyBatch, handleDeadLetterBatch
  src/middleware/        security-headers.ts, request-id.ts, origin-check.ts, applicant-auth.ts, staff-auth.ts
  src/routes/            health.ts, auth.ts, public.ts, applications.ts, documents.ts, payments.ts, webhooks.ts,
                         admin/applications.ts, admin/rounds.ts, admin/dashboard.ts, admin/demo.ts, admin/inbox.ts, admin/audit.ts
  src/payments/gateway.ts      PaymentGateway interface
  src/payments/mock-bank.ts    MockBankGateway
  src/services/applications.ts applyTransition (transition + persist + audit)
  src/services/rounds.ts       advancePhase, announceRound
  src/cron/index.ts            runScheduled → expirePayments, reconcilePayments, autoAdvanceRounds, checkAlerts
  test/…                       one test file per route/service
apps/mock-bank/   wrangler.jsonc, migrations/, src/index.ts (API + HTML UI + queue consumer), test/
apps/web/         wrangler.jsonc, worker/index.ts (proxy), src/ (React SPA)
apps/admin/       wrangler.jsonc, worker/index.ts (proxy), src/ (React SPA)
```

---

### Task 1: Monorepo + shared state machine

**Files:**
- Create: root `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `.gitignore`, `eslint.config.js`
- Create: `packages/shared/package.json`, `packages/shared/src/status.ts`, `packages/shared/src/index.ts`
- Test: `packages/shared/test/status.test.ts`

**Interfaces:**
- Produces:
  - `type ApplicationStatus = 'DRAFT'|'PENDING_PAYMENT'|'PAID'|'UNDER_REVIEW'|'RETURNED'|'VERIFIED'|'ADMITTED'|'REJECTED'|'CONFIRMED'|'FORFEITED'`
  - `type ApplicationEvent = 'SUBMIT'|'PAYMENT_CONFIRMED'|'BEGIN_REVIEW'|'RETURN'|'RESUBMIT'|'VERIFY'|'ANNOUNCE_ADMIT'|'ANNOUNCE_REJECT'|'CONFIRM'|'FORFEIT'`
  - `type Actor = {kind:'applicant', applicantId:string} | {kind:'staff', email:string, role:'reviewer'|'admin'} | {kind:'system'}`
  - `transition(from: ApplicationStatus, event: ApplicationEvent, actor: Actor): ApplicationStatus` — throws `TransitionError` (`code: 'INVALID_TRANSITION'|'FORBIDDEN_ACTOR'`)
  - `EDITABLE_STATUSES: ApplicationStatus[] = ['DRAFT','RETURNED']`
  - `type RoundPhase = 'OPEN'|'REVIEW'|'ANNOUNCED'|'CLOSED'`; `nextPhase(p: RoundPhase): RoundPhase` (throws on CLOSED)

Transition table (event: from → to, allowed actor):

| event | from | to | actor |
|---|---|---|---|
| SUBMIT | DRAFT | PENDING_PAYMENT | applicant |
| PAYMENT_CONFIRMED | PENDING_PAYMENT | PAID | system |
| BEGIN_REVIEW | PAID | UNDER_REVIEW | system |
| RETURN | UNDER_REVIEW | RETURNED | staff |
| RESUBMIT | RETURNED | UNDER_REVIEW | applicant |
| VERIFY | UNDER_REVIEW | VERIFIED | staff |
| ANNOUNCE_ADMIT | VERIFIED | ADMITTED | system |
| ANNOUNCE_REJECT | PENDING_PAYMENT, PAID, UNDER_REVIEW, RETURNED, VERIFIED | REJECTED | system |
| CONFIRM | ADMITTED | CONFIRMED | applicant |
| FORFEIT | ADMITTED | FORFEITED | applicant or system |

- [ ] **Step 1:** `git init`, create root files: pnpm workspaces `apps/*`, `packages/*`; scripts `typecheck`, `lint`, `test` running recursively; Node 22; TypeScript strict
- [ ] **Step 2: Write failing tests** `status.test.ts`:
  - every row of the table returns the `to` status for the allowed actor
  - `transition('DRAFT','VERIFY',staff)` throws `INVALID_TRANSITION`
  - `transition('UNDER_REVIEW','VERIFY',applicant)` throws `FORBIDDEN_ACTOR`
  - `transition('ADMITTED','FORFEIT',system)` → `'FORFEITED'`
  - `nextPhase('OPEN')==='REVIEW'`, `nextPhase('ANNOUNCED')==='CLOSED'`, `nextPhase('CLOSED')` throws
- [ ] **Step 3:** Run `pnpm --filter @adm/shared test` → FAIL (module missing)
- [ ] **Step 4:** Implement `status.ts` as a lookup table keyed by event
- [ ] **Step 5:** Run tests → PASS
- [ ] **Step 6:** Commit `chore: monorepo + shared state machine`

---

### Task 2: Shared validators, PromptPay, webhook signing

**Files:**
- Create: `packages/shared/src/{national-id,schemas,promptpay,webhook,money}.ts`
- Test: `packages/shared/test/{national-id,promptpay,webhook,schemas}.test.ts`

**Interfaces:**
- Produces:
  - `isValidThaiNationalId(id: string): boolean` (13 digits, checksum: `(11 - (Σ d[i]*(13-i) for i=0..11) % 11) % 10 === d[12]`); `maskNationalId(id): string` → `"1-xxxx-xxxxx-xx-3"` (first + last digit only)
  - `applicationInputSchema` = `{ firstName: string 1–100, lastName: string 1–100, nationalId: valid Thai ID, phone: /^0\d{9}$/, programId: string }`
  - `otpRequestSchema = { email, turnstileToken }`, `otpVerifySchema = { email, code: /^\d{6}$/ }`
  - `reviewSchema = { action: 'VERIFY'|'RETURN', comment?: string ≤ 1000 }` (comment required when RETURN)
  - `resultSchema = { result: 'ADMIT'|'REJECT' }`
  - `crc16(input: string): string` — CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF), 4 uppercase hex
  - `buildBillPaymentPayload(i: {billerId: string; ref1: string; ref2: string; amountSatang: number}): string`
  - `parseBillPaymentPayload(payload: string): {billerId, ref1, ref2, amountSatang} | null` (null when CRC wrong)
  - `type WebhookEvent = { eventId: string; type: 'charge.succeeded'|'charge.failed'; providerRef: string; paymentRef: string; amountSatang: number; occurredAt: string }`
  - `signWebhook(secret: string, timestamp: number, body: string): Promise<string>` (hex HMAC-SHA256 of `${timestamp}.${body}`)
  - `verifyWebhookSignature(secret, timestamp, body, signature, nowSec): Promise<'OK'|'BAD_SIGNATURE'|'STALE'>` (constant-time compare; stale when |now − ts| > 300)
  - `formatBaht(satang: number): string` → `"1,250.00"`

Payload layout (TLV `id + len(2 digits) + value`): `000201` `010212` `30{ 0016A000000677010112 · 01 billerId · 02 ref1 · 03 ref2 }` `5303764` `54 amount("350.00")` `5802TH` then `6304` + crc16 of everything up to and including `6304`. ref1/ref2 uppercase alnum ≤ 20.

- [ ] **Step 1: Write failing tests**
  - `crc16('123456789') === '29B1'`
  - build → parse round-trips `{billerId:'010556999999901', ref1:'APP7K2Q9XMA', ref2:'P8H3NQ2ZT4WR', amountSatang:35000}`; payload contains `5406350.00`; ends with 4 hex chars; flipping one char makes `parse` return null
  - `isValidThaiNationalId('1101700230708') === true`, `'1101700230705' === false`, `'123' === false`
  - signature: sign then verify → `'OK'`; tampered body → `'BAD_SIGNATURE'`; ts 301 s old → `'STALE'`
  - `reviewSchema` rejects `{action:'RETURN'}` without comment
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement; WebCrypto only (`crypto.subtle`), no Node APIs
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Commit `feat(shared): validators, promptpay payload, webhook signing`

---

### Task 3: API skeleton — schema, middleware, health, crypto

**Files:**
- Create: `apps/api/{package.json,wrangler.jsonc,vitest.config.ts,drizzle.config.ts,.dev.vars.example}`
- Create: `apps/api/src/{index.ts,env.ts}`, `src/db/schema.ts`, `migrations/0000_init.sql` (generated)
- Create: `src/lib/{crypto,errors,audit,metrics}.ts`, `src/middleware/{security-headers,request-id}.ts`, `src/routes/health.ts`
- Test: `apps/api/test/{health,crypto,headers}.test.ts`, `test/helpers.ts`

**Interfaces:**
- Produces:
  - `type EmailMessage = { to: string; subject: string; text: string }` in `src/env.ts`
  - `Env` bindings: `DB: D1Database`, `FILES: R2Bucket`, `CACHE: KVNamespace`, `NOTIFY_QUEUE: Queue<EmailMessage>`, `METRICS: AnalyticsEngineDataset`, `OTP_RATE: RateLimit`, `MOCK_BANK: Fetcher`; vars `ENVIRONMENT ('test'|'staging'|'production')`, `WEB_ORIGIN`, `ADMIN_ORIGIN`, `DEMO_MODE ('true'|'false')`, `PROMPTPAY_BILLER_ID`, `PAYMENT_TTL_MINUTES`, `OTP_TTL_MINUTES`, `ALERT_EMAIL`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `CF_ACCOUNT_ID`; secrets `PII_KEY` (base64 32 bytes), `HASH_PEPPER`, `WEBHOOK_SECRET`, `MOCK_BANK_API_KEY`, `TURNSTILE_SECRET`, `CF_AE_TOKEN`
  - Tables (Drizzle, text UUID ids, ISO timestamps as text): `programs(id, faculty, name, fee_satang, seats, active)`, `rounds(id, name, opens_at, closes_at, announce_at, confirm_deadline, phase)`, `applicants(id, email unique, created_at)`, `applications(id, code unique, round_id, applicant_id, program_id, status, first_name, last_name, national_id_enc, national_id_hash, phone, result null|'ADMIT'|'REJECT', submitted_at, updated_at; unique(round_id, national_id_hash); unique(round_id, applicant_id))`, `documents(id, application_id, kind 'PHOTO'|'TRANSCRIPT', r2_key, mime, size, created_at; unique(application_id, kind))`, `payments(id, ref unique, application_id, amount_satang, status 'PENDING'|'PAID'|'EXPIRED'|'FAILED'|'DUPLICATE', provider_ref, qr_payload, expires_at, paid_at, created_at)`, `webhook_events(event_id pk, received_at, outcome)`, `reviews(id, application_id, reviewer_email, action, comment, created_at)`, `staff(email pk, role)`, `otp_challenges(id, email, code_hash, attempts, expires_at, consumed_at)`, `sessions(id_hash pk, applicant_id, expires_at)`, `rate_counters(key pk, window_start, count)`, `alerts(id, kind, message, created_at, resolved_at)`, `audit_logs(id, actor, action, entity, entity_id, before, after, created_at)`, `dev_inbox(id, to_email, subject, body, created_at)`, `dead_letters(id, queue, payload, created_at)`
  - `encryptPII(env, plain: string): Promise<string>` (AES-GCM, `base64(iv|ciphertext)`), `decryptPII(env, enc): Promise<string>`, `hmacHex(key: string, data: string): Promise<string>`, `sha256Hex(s): Promise<string>`, `randomToken(bytes=32): string` (base64url), `randomCode(prefix: string, len: number): string` (uppercase alnum, no 0/O/1/I)
  - `class ApiError(status: number, code: string, message?: string)`; error handler → `{ error: { code, message }, requestId }`; unknown errors → 500 `INTERNAL` and `metric('error')`
  - `writeAudit(db, {actor: Actor, action, entity, entityId, before?, after?})`
  - `metric(env, event: MetricEvent, fields?: {route?, status?, ms?, label?})` → `METRICS.writeDataPoint({ indexes:[event], blobs:[event, route, label, env.ENVIRONMENT], doubles:[ms, status] })`
  - `requestId` middleware sets `c.var.requestId` (from `cf-ray` or random) and logs one JSON line per request `{requestId, method, route, status, ms, actorKind}`
  - `GET /api/health` → 200 `{ok:true, checks:{d1,kv,r2}}` or 503 with failing check names
- [ ] **Step 1:** wrangler.jsonc: `workers_dev: false`, `observability.enabled: true`, `compatibility_flags: ["nodejs_compat"]`, `triggers.crons: ["* * * * *"]`, queues producer `notifications` + consumer (`max_retries: 3`, `dead_letter_queue: notifications-dlq`) + consumer for `notifications-dlq`; `ratelimits` OTP_RATE `{limit: 5, period: 60}`; `env.staging` / `env.production` with own resource ids
- [ ] **Step 2: Write failing tests** (vitest-pool-workers; `helpers.ts` applies D1 migrations in `beforeAll` via `applyD1Migrations` and exposes `call(path, init)` hitting `SELF`)
  - health returns 200 with all checks true
  - every response has `content-security-policy` containing `default-src 'none'`, `x-content-type-options: nosniff`, `strict-transport-security`, `referrer-policy: no-referrer`
  - unknown route → 404 JSON with `requestId`
  - encrypt→decrypt round-trip; two encryptions of same text differ; `hmacHex` stable
- [ ] **Step 3:** Run `pnpm --filter @adm/api test` → FAIL
- [ ] **Step 4:** Implement; generate migration with `drizzle-kit generate`
- [ ] **Step 5:** Run → PASS
- [ ] **Step 6:** Commit `feat(api): skeleton, schema, health, security headers`

---

### Task 4: Applicant auth (OTP + session) and notifications

**Files:**
- Create: `src/lib/{rate-limit,notify}.ts`, `src/middleware/{origin-check,applicant-auth}.ts`, `src/routes/auth.ts`
- Test: `test/auth.test.ts`, `test/notify.test.ts`

**Interfaces:**
- Consumes: Task 3 crypto, errors, metric, schema
- Produces:
  - `hitCounter(db, key: string, limit: number, windowSec: number): Promise<boolean>` (true = allowed; single upsert statement resetting when window passed)
  - `enqueueEmail(env, msg: EmailMessage)`; `interface Mailer { send(msg: EmailMessage): Promise<void> }`; `DevInboxMailer(db)`; `handleNotifyBatch(batch, env)`; `handleDeadLetterBatch(batch, env)` → inserts `dead_letters`
  - `originCheck` middleware: for POST/PUT/PATCH/DELETE, `Origin` must equal `WEB_ORIGIN` (applicant routes) or `ADMIN_ORIGIN` (`/api/admin/*`), else 403 `BAD_ORIGIN`
  - `applicantAuth` middleware → `c.var.applicant = { id, email }` or 401 `UNAUTHENTICATED`
  - `verifyTurnstile(env, token, ip): Promise<boolean>` (POST siteverify; in `ENVIRONMENT==='test'` accept token `'test-pass'` only)
  - Routes: `POST /api/auth/otp` → always 202 `{ok:true}` (after Turnstile; 400 `TURNSTILE_FAILED` if fails; 429 `RATE_LIMITED` when limits hit); `POST /api/auth/verify` → 200 + `Set-Cookie __Host-sid` or 400 `INVALID_CODE` / 429 `TOO_MANY_ATTEMPTS`; `POST /api/auth/logout` → deletes session row; `GET /api/me` → `{email}`
- Rate limits on `POST /api/auth/otp`: `OTP_RATE.limit({key: ip})` (5/60 s burst) → then `hitCounter('otp:email:'+email, 5, 3600)` and `hitCounter('otp:ip:'+ip, 20, 3600)`; IP from `CF-Connecting-IP`
- OTP storage: `code_hash = hmacHex(HASH_PEPPER, email + ':' + code)`; attempts increment with `UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ? AND attempts < 5 RETURNING attempts`; new OTP request invalidates older unconsumed challenges for that email. Email: subject `รหัสเข้าสู่ระบบรับสมัคร`, body contains the code and TTL.
- Session: `id_hash = sha256Hex(token)`; cookie holds raw token.

- [ ] **Step 1: Write failing tests**
  - request OTP → 202, `dev_inbox` row exists after `handleNotifyBatch` processes queued message (call handler directly with captured message), body contains a 6-digit code
  - verify with that code → 200 + cookie; `/api/me` with cookie → email
  - 5 wrong codes then right code → 429 `TOO_MANY_ATTEMPTS`
  - 5 parallel wrong attempts via `Promise.all` then right code → still 429 (atomic counter)
  - 6th OTP request in an hour for same email → 429
  - expired OTP (advance stored `expires_at` into past) → 400 `INVALID_CODE`
  - logout then `/api/me` → 401
  - POST without/with foreign `Origin` → 403 `BAD_ORIGIN`
  - OTP request for unknown and known email give identical response bodies
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Commit `feat(api): email OTP auth, sessions, notifications queue`

---

### Task 5: Programs, applications, documents

**Files:**
- Create: `src/routes/{public,applications,documents}.ts`, `src/services/applications.ts`
- Test: `test/applications.test.ts`, `test/documents.test.ts`

**Interfaces:**
- Consumes: Task 1 `transition`, Task 2 schemas, Task 4 `applicantAuth`
- Produces:
  - `applyTransition(env, appId: string, event: ApplicationEvent, actor: Actor, patch?: Partial<ApplicationRow>): Promise<ApplicationRow>` — loads row, calls `transition`, updates with `WHERE id=? AND status=?` (optimistic; 0 rows → 409 `CONFLICT`), writes audit
  - `GET /api/programs` (active, cached in KV 60 s), `GET /api/rounds/current` → open/active round or `null`
  - `POST /api/applications` (body `applicationInputSchema`) → 201 DRAFT in current OPEN round (409 `ROUND_CLOSED`, 409 `DUPLICATE_NATIONAL_ID`, 409 `ALREADY_APPLIED`)
  - `GET /api/applications/mine` → current-round application view `{id, code, status, program, fee, firstName, lastName, nationalIdMasked, phone, documents:[{kind,mime,size}], result (only when round phase ANNOUNCED/CLOSED), returnComment?, latestPayment?}`
  - `PATCH /api/applications/:id` → only in DRAFT/RETURNED else 409 `NOT_EDITABLE`
  - `POST /api/applications/:id/submit` → requires both documents (400 `MISSING_DOCUMENTS`); DRAFT → SUBMIT (round must be OPEN); RETURNED → RESUBMIT (allowed in OPEN or REVIEW)
  - `PUT /api/applications/:id/documents/:kind` (raw body, `Content-Type` + `Content-Length` header) → 413 `FILE_TOO_LARGE` (> 5 242 880 or missing length), 415 `UNSUPPORTED_TYPE` (first bytes: `FF D8 FF` JPEG, `89 50 4E 47` PNG, `25 50 44 46` PDF; PHOTO allows JPEG/PNG only); streams to R2 by teeing the first 8 bytes; replaces prior doc of same kind (delete old object)
  - `GET /api/applications/:id/documents/:kind` → streams from R2 with `Content-Disposition: attachment`, `Content-Type` from DB
  - Every `:id` route: application must belong to `c.var.applicant.id`, else 404 `NOT_FOUND` (not 403)
- [ ] **Step 1: Write failing tests**
  - create → 201 DRAFT; DB `national_id_enc` ≠ plaintext; response shows masked ID only
  - invalid checksum → 400; second applicant same national ID same round → 409 `DUPLICATE_NATIONAL_ID`
  - applicant B GET/PATCH/upload on A's application → 404
  - upload PDF ok; `MZ` header body named `.pdf` → 415 and `FILES.list()` empty; 6 MB → 413; PDF as PHOTO → 415
  - submit without docs → 400 `MISSING_DOCUMENTS`; with docs → `PENDING_PAYMENT`
  - PATCH after submit → 409 `NOT_EDITABLE`; upload after submit → 409 `NOT_EDITABLE`
  - create when round phase REVIEW → 409 `ROUND_CLOSED`
  - audit_logs has SUBMIT row with actor applicant
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Commit `feat(api): applications and document upload`

---

### Task 6: mock-bank Worker

**Files:**
- Create: `apps/mock-bank/{package.json,wrangler.jsonc,.dev.vars.example,migrations/0000_init.sql}`, `src/index.ts`, `src/ui.ts` (server-rendered HTML strings, no framework)
- Test: `apps/mock-bank/test/bank.test.ts`

**Interfaces:**
- Consumes: Task 2 `buildBillPaymentPayload`, `parseBillPaymentPayload`, `signWebhook`
- Produces (contract used by Task 7):
  - `POST /charges` (header `Authorization: Bearer ${API_KEY}`) body `{paymentRef, applicationCode, amountSatang, expiresAt}` → 201 `{providerRef, qrPayload}`; same `paymentRef` twice → returns existing charge (idempotent)
  - `GET /charges/:providerRef` (Bearer) → `{providerRef, status: 'PENDING'|'SUCCEEDED'|'FAILED', amountSatang}`
  - UI `GET /` list of charges (newest first) with "จ่ายสำเร็จ" / "จ่ายไม่สำเร็จ" buttons; `GET /pay?payload=…` form to paste a QR payload; buttons per charge "ส่ง webhook ซ้ำ" (same eventId) and "ส่ง webhook ลายเซ็นผิด"
  - `POST /charges/:providerRef/pay` `{outcome:'success'|'fail'}` → updates charge, enqueues webhook job; `POST /charges/:providerRef/replay` `{mode:'same'|'bad-signature'}`
  - Queue `webhook-jobs` consumer: POST `WEBHOOK_URL` with headers `X-Timestamp`, `X-Signature`, `X-Event-Id`, JSON `WebhookEvent`; non-2xx → `msg.retry({delaySeconds: 2 ** attempts * 5})`, `max_retries: 5`
  - Bindings: `DB`, `WEBHOOK_JOBS` queue; vars `BILLER_ID`, `WEBHOOK_URL` (= web Worker origin + `/api/webhooks/mock-bank`); secrets `API_KEY`, `WEBHOOK_SECRET`
  - UI is public but has no PII (only codes and amounts); `/charges*` API rejects missing/wrong bearer with 401
- [ ] **Step 1: Write failing tests**
  - POST /charges without bearer → 401; with → 201 and `parseBillPaymentPayload(qrPayload)` gives same ref2/amount
  - same paymentRef twice → same providerRef
  - pay success → queue message sent with `type:'charge.succeeded'`; consumer with fetchMock asserts signature verifies via `verifyWebhookSignature`
  - consumer receives 500 → `retry` called with delay
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Commit `feat(mock-bank): charges API, pay UI, signed webhooks`

---

### Task 7: Payment creation in api

**Files:**
- Create: `src/payments/{gateway,mock-bank}.ts`, `src/routes/payments.ts`
- Test: `test/payments.test.ts`

**Interfaces:**
- Consumes: Task 6 HTTP contract, Task 5 ownership checks
- Produces:
  - `interface PaymentGateway { createCharge(i: {paymentRef, applicationCode, amountSatang, expiresAt}): Promise<{providerRef, qrPayload}>; getCharge(providerRef): Promise<{status:'PENDING'|'SUCCEEDED'|'FAILED', amountSatang}>; verifyWebhook(req: Request): Promise<WebhookEvent> }` — `verifyWebhook` throws `ApiError(401,'BAD_SIGNATURE')` / `(401,'STALE_WEBHOOK')`
  - `MockBankGateway(env)` calls `env.MOCK_BANK` service binding
  - `getGateway(env): PaymentGateway`
  - `POST /api/applications/:id/payments` → status must be PENDING_PAYMENT, round OPEN (409 `ROUND_CLOSED`); if an unexpired PENDING payment exists return it; else create `ref = randomCode('P', 11)`, amount = program fee, `expires_at = now + PAYMENT_TTL_MINUTES`; returns `{paymentId, qrPayload, amountSatang, expiresAt, status}`; `metric('payment_created')`
  - `GET /api/applications/:id/payments/latest` → `{status, expiresAt, amountSatang}` (polled every 3 s by web)
- [ ] **Step 1: Write failing tests** (MOCK_BANK replaced by a test Fetcher stub in vitest config `serviceBindings`)
  - creates payment with fee of chosen program; second call within TTL returns same paymentId
  - after expiry a new call creates a new payment
  - application in DRAFT → 409
  - round in REVIEW → 409 `ROUND_CLOSED`
  - other applicant → 404
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Commit `feat(api): payment creation via gateway adapter`

---

### Task 8: Webhook receiver + payment cron

**Files:**
- Create: `src/routes/webhooks.ts`, `src/cron/index.ts` (with `expirePayments`, `reconcilePayments`)
- Test: `test/webhooks.test.ts`, `test/cron-payments.test.ts`

**Interfaces:**
- Consumes: Task 7 gateway, Task 5 `applyTransition`, Task 4 `enqueueEmail`
- Produces:
  - `POST /api/webhooks/mock-bank` (no Origin check, no auth other than signature) → 200 `{ok:true, outcome}`
  - `settlePayment(env, ev: WebhookEvent | {source:'reconcile', ...}): Promise<'PAID'|'DUPLICATE'|'FAILED'|'IGNORED'|'AMOUNT_MISMATCH'>` shared by webhook and reconcile
  - `runScheduled(controller, env)` dispatcher; `expirePayments(env, now)`, `reconcilePayments(env, now)` (PENDING payments older than 2 minutes, at most 20 per run → `getCharge`)
- Rules:
  1. signature/stale → 401, `metric('webhook_rejected')`, nothing written
  2. `INSERT INTO webhook_events … ON CONFLICT DO NOTHING`; 0 rows → 200 `{outcome:'DUPLICATE_EVENT'}`, no change
  3. payment by `paymentRef` + `providerRef` match; missing → `IGNORED`; `amountSatang` ≠ → `AMOUNT_MISMATCH` + alert row + metric, no change
  4. `charge.failed` → payment FAILED (if PENDING)
  5. `charge.succeeded`: payment PENDING **or EXPIRED** and application PENDING_PAYMENT → payment PAID, `applyTransition(PAYMENT_CONFIRMED)` then `BEGIN_REVIEW`, receipt email (`ใบเสร็จค่าสมัคร {code}` with amount), `metric('payment_paid')`; application no longer PENDING_PAYMENT → payment `DUPLICATE` + alert `DUPLICATE_PAYMENT` (needs refund)
  6. accepted regardless of round phase
- [ ] **Step 1: Write failing tests** (sign with shared `signWebhook`)
  - valid success → application `UNDER_REVIEW`, payment PAID, `dev_inbox` receipt after queue flush
  - same event twice → second `DUPLICATE_EVENT`, one audit row for PAYMENT_CONFIRMED
  - bad signature → 401, application unchanged; ts 10 min old → 401
  - wrong amount → `AMOUNT_MISMATCH`, unchanged, alerts row
  - success for EXPIRED payment while app PENDING_PAYMENT → PAID
  - success for second payment after app already paid → `DUPLICATE` + alert
  - success arriving while round phase REVIEW → accepted
  - `expirePayments` marks past-due PENDING as EXPIRED; `reconcilePayments` with stub returning SUCCEEDED settles the payment
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Commit `feat(api): signed idempotent webhooks, expiry and reconcile cron`

---

### Task 9: Staff auth + review/admin API

**Files:**
- Create: `src/middleware/staff-auth.ts`, `src/routes/admin/{applications,rounds,audit,inbox,demo}.ts`, `src/services/rounds.ts`
- Test: `test/staff-auth.test.ts`, `test/admin-review.test.ts`, `test/rounds.test.ts`

**Interfaces:**
- Consumes: `applyTransition`, `nextPhase`, `decryptPII`
- Produces:
  - `staffAuth(minRole: 'reviewer'|'admin')` → reads `Cf-Access-Jwt-Assertion`, verifies with `jose.jwtVerify` against `createRemoteJWKSet('https://${ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs')`, `audience: ACCESS_AUD`, `issuer: 'https://${ACCESS_TEAM_DOMAIN}'`; email claim → `staff` table role; sets `c.var.staff = {email, role}`; 401 `UNAUTHENTICATED` / 403 `FORBIDDEN`. When `ENVIRONMENT==='test'` the JWKS comes from `env.ACCESS_TEST_JWKS` (JSON) instead — this branch must be unreachable in other envs
  - Reviewer routes (`/api/admin/…`):
    - `GET applications?status=&programId=&page=` (no national ID), `GET applications/:id` (full, national ID decrypted — write audit `VIEW_PII`), `GET applications/:id/documents/:kind`
    - `POST applications/:id/review` (`reviewSchema`) → VERIFY / RETURN (+ `reviews` row, email to applicant on RETURN with comment)
    - `PUT applications/:id/result` (`resultSchema`) → only VERIFIED, round phase REVIEW; response includes `{admittedCount, seats, overCapacity: boolean}`
  - Admin routes:
    - `GET/POST/PATCH rounds`, `GET/POST/PATCH programs`
    - `POST rounds/:id/announce` → `announceRound(env, roundId, actor)`: phase must be REVIEW; VERIFIED+ADMIT → ANNOUNCE_ADMIT; every other non-DRAFT, non-terminal → ANNOUNCE_REJECT; phase → ANNOUNCED; email each applicant `ประกาศผลการสมัคร`
    - `POST rounds/:id/advance` (only when `DEMO_MODE==='true'`, else 404) → `advancePhase`: OPEN→REVIEW, REVIEW→`announceRound`, ANNOUNCED→CLOSED (runs `forfeitExpired` first, ignoring deadline)
    - `POST demo/reset` (DEMO_MODE only) → deletes applicants, applications, documents (+R2 objects), payments, webhook_events, reviews, otp, sessions, dev_inbox, alerts; creates a fresh OPEN round from now with `closes_at` +60 min, `confirm_deadline` +24 h
    - `GET audit?entityId=&page=`, `GET inbox?to=&page=` (dev inbox)
- [ ] **Step 1: Write failing tests** (test JWKS + signed tokens generated in helpers)
  - no header → 401; token with wrong aud → 401; valid token, email not in staff → 403; reviewer calling admin route → 403
  - reviewer list excludes national ID; detail includes it and writes `VIEW_PII` audit
  - RETURN without comment → 400; RETURN → applicant sees `returnComment`; resubmit → UNDER_REVIEW
  - result on non-VERIFIED → 409; result over seats → 200 with `overCapacity:true`
  - applicant `/mine` hides `result` before announce; announce → ADMITTED/REJECTED set, unverified → REJECTED, DRAFT untouched
  - `advance` returns 404 when `DEMO_MODE` false
  - request to `/api/admin/*` with a valid applicant cookie but no JWT → 401
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Commit `feat(api): staff Access auth, review, results, announce, demo controls`

---

### Task 10: Confirm/forfeit + round cron

**Files:**
- Modify: `src/routes/applications.ts`, `src/cron/index.ts`, `src/services/rounds.ts`
- Test: `test/confirm.test.ts`, `test/cron-rounds.test.ts`

**Interfaces:**
- Produces:
  - `POST /api/applications/:id/confirm`, `POST /api/applications/:id/forfeit` → round ANNOUNCED and now < `confirm_deadline` else 409 `DEADLINE_PASSED`
  - `autoAdvanceRounds(env, now)`: OPEN & now ≥ `closes_at` → REVIEW; ANNOUNCED & now ≥ `confirm_deadline` → `forfeitExpired` then CLOSED (never auto-announces)
  - `forfeitExpired(env, roundId)`: all ADMITTED → FORFEIT (system) + email
- [ ] **Step 1: Write failing tests**
  - confirm → CONFIRMED; confirm again → 409; forfeit after deadline → 409
  - cron with now past `closes_at` → REVIEW; past `confirm_deadline` → ADMITTED become FORFEITED, round CLOSED
  - cron never moves REVIEW → ANNOUNCED
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Commit `feat(api): confirm/forfeit and round automation`

---

### Task 11: Monitoring — metrics, dashboard API, alerts

**Files:**
- Create: `src/routes/admin/dashboard.ts`, `checkAlerts` in `src/cron/index.ts`
- Modify: routes to emit `metric()` for `otp_requested`, `application_submitted`, `payment_created`, `payment_paid`, `payment_failed`, `webhook_rejected`, `error`
- Test: `test/dashboard.test.ts`, `test/alerts.test.ts`

**Interfaces:**
- Produces:
  - `GET /api/admin/dashboard/live` (reviewer+) → from D1: `{byStatus: Record<ApplicationStatus, number>, revenueByProgram: [{programId, name, satang}], payments: {pending, paid, expired, failed, duplicate}, deadLetters: number, openAlerts: Alert[]}`
  - `GET /api/admin/dashboard/trends?minutes=60` → AE SQL API (`POST https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/analytics_engine/sql`, bearer `CF_AE_TOKEN`) returning per-5-min buckets `{t, requests, errors, p95Ms}` and funnel counts `{otp_requested, application_submitted, payment_paid}`; on AE failure → 200 `{available:false}`
  - `checkAlerts(env, now)` creates `alerts` + emails `ALERT_EMAIL` when: error rate > 5 % with ≥ 20 requests in last 5 min; `/api/health` check fails; new `dead_letters` since last alert; skips if same kind open within 15 min; resolves alerts when condition clears
- [ ] **Step 1: Write failing tests**
  - live counts match seeded rows
  - trends with fetchMock AE response → buckets parsed; AE 500 → `{available:false}`
  - `checkAlerts` with stubbed trend fn (inject query function) 3/40 errors → no alert; 5/40 → alert + inbox email; second run within 15 min → no duplicate
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement
- [ ] **Step 4:** Run → PASS
- [ ] **Step 5:** Commit `feat(api): metrics, dashboard API, alerting cron`

---

### Task 12: web Worker + applicant SPA

**Files:**
- Create: `apps/web/{package.json,wrangler.jsonc,vite.config.ts,index.html}`, `worker/index.ts`, `src/{main.tsx,api.ts,routes/*.tsx,components/*.tsx}`
- Test: `apps/web/test/proxy.test.ts`

**Interfaces:**
- Consumes: api HTTP routes from Tasks 4, 5, 7, 10
- Produces:
  - wrangler: `assets: { directory: './dist', not_found_handling: 'single-page-application', run_worker_first: ['/api/*'] }`, service binding `API` → api Worker (per env)
  - `worker/index.ts`: `/api/admin/*` → 404; other `/api/*` → strips `Cf-Access-Jwt-Assertion` header, forwards to `env.API.fetch(request)`; adds same security headers to asset responses with CSP allowing `script-src 'self' https://challenges.cloudflare.com; frame-src https://challenges.cloudflare.com; img-src 'self' data:`
  - Pages: `/login` (email + Turnstile → code), `/apply` (3 steps: ข้อมูลส่วนตัว, เลือกสาขา (แสดงค่าสมัคร), แนบเอกสาร; บันทึกร่าง), `/status` (timeline ตาม status, ปุ่มตามสถานะ), `/pay` (QR via `qrcode.toDataURL(qrPayload)`, countdown, poll 3 s, ปุ่มสร้าง QR ใหม่เมื่อหมดอายุ, ลิงก์ "เปิดธนาคารจำลอง" ไป `${MOCK_BANK_URL}/pay?payload=`), `/result` (ผล + ยืนยัน/สละสิทธิ์ with confirm dialog)
  - `VITE_TURNSTILE_SITE_KEY`, `VITE_MOCK_BANK_URL` build vars
- [ ] **Step 1: Write failing tests** (worker only): `/api/admin/x` → 404; `/api/health` forwarded to stub API binding; incoming `Cf-Access-Jwt-Assertion` not present on forwarded request
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement worker, then SPA pages
- [ ] **Step 4:** Run tests → PASS; `pnpm --filter @adm/web build` succeeds; manual: `wrangler dev` all four workers (`wrangler dev -c apps/web/wrangler.jsonc -c apps/api/wrangler.jsonc -c apps/mock-bank/wrangler.jsonc`) and walk login → apply → pay → status in the browser
- [ ] **Step 5:** Commit `feat(web): applicant SPA and API proxy`

---

### Task 13: admin Worker + staff SPA

**Files:**
- Create: `apps/admin/{package.json,wrangler.jsonc,vite.config.ts,index.html}`, `worker/index.ts`, `src/{main.tsx,api.ts,routes/*.tsx}`
- Test: `apps/admin/test/proxy.test.ts`

**Interfaces:**
- Consumes: Tasks 9, 11 routes
- Produces:
  - worker forwards only `/api/admin/*` (other `/api/*` → 404), keeps `Cf-Access-Jwt-Assertion`
  - Pages: `/` dashboard (live cards, status bar chart, revenue by program, trends line chart with note "ข้อมูลช้าได้ไม่กี่นาที", red alert banner), `/applications` (filter + table), `/applications/:id` (ข้อมูล, เอกสาร preview, ปุ่ม ผ่าน/ตีกลับ+เหตุผล, ใส่ผล + seat warning), `/rounds` (รอบ, สาขา, ปุ่ม ประกาศผล, ปุ่ม demo "ไปเฟสถัดไป"/"รีเซ็ตข้อมูล demo" แสดงเมื่อ demo mode), `/inbox` (กล่องจดหมายจำลอง, auto refresh 3 s, OTP highlighted), `/audit`
  - Charts with plain SVG or `recharts`
- [ ] **Step 1: Write failing tests**: `/api/programs` → 404; `/api/admin/dashboard/live` forwarded with JWT header intact
- [ ] **Step 2:** Run → FAIL
- [ ] **Step 3:** Implement
- [ ] **Step 4:** Run → PASS; build succeeds; manual local walk-through of review → result → announce with a dev-only JWT (`ENVIRONMENT=test` JWKS) 
- [ ] **Step 5:** Commit `feat(admin): staff SPA, dashboard, dev inbox`

---

### Task 14: Deploy, seed, docs

**Files:**
- Create: `.github/workflows/ci.yml`, `.github/workflows/deploy.yml`, `scripts/seed.ts`, `apps/api/seed/programs.sql`, `README.md`, `docs/security.md`, `docs/demo-script.md`
- Modify: all `wrangler.jsonc` (fill resource ids per env)

**Interfaces:**
- Produces:
  - `ci.yml` (pull_request + push): `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, build web/admin
  - `deploy.yml`: push `main` → job `staging` (GitHub environment `staging`): `wrangler d1 migrations apply admission-staging --remote --env staging`, deploy order `api` → `mock-bank` → `web` → `admin`; `workflow_dispatch` → job `production` (environment `production` with required reviewer) same steps `--env production`. Uses `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` secrets
  - `scripts/seed.ts --env <staging|production> --admin <email> --reviewer <email>` → generates SQL and runs `wrangler d1 execute --remote`: 6 programs (fees 30000/35000/40000/50000/60000/80000 satang, seats 3–5 for easy over-capacity demo), staff rows, one OPEN round
  - README: architecture diagram, local dev, from-zero setup (create D1/R2/KV/Queues/AE dataset, Turnstile widget, Zero Trust GitHub IdP + Access app on `admin` workers.dev with email allowlist + copy AUD, `wrangler secret put` list, GitHub secrets), monitoring guide (Workers Logs query by `requestId`, dashboard, alert email in inbox, enable Cloudflare Notifications available on account)
  - `docs/security.md`: STRIDE table → control → where in code
  - `docs/demo-script.md`: ≤ 60 min script: reset demo → applicant A & B apply (OTP from inbox) → pay A via mock-bank, B let QR expire then pay → replay webhook / bad signature shows rejection in dashboard → reviewer returns B, B fixes, verify both → results (A admit, B reject; show seat warning) → advance/announce → A confirms → show audit log, Workers Logs, dashboard, alert
- [ ] **Step 1:** Create Cloudflare resources for staging, fill ids, set secrets, run `deploy.yml` steps manually once
- [ ] **Step 2:** Verify: `curl https://<web>.workers.dev/api/health` → 200 `{"ok":true…}`; `curl https://<api>.workers.dev` → not reachable; open admin URL → Access GitHub login page
- [ ] **Step 3:** Run full `docs/demo-script.md` on staging, time it (target ≤ 60 min), fix friction
- [ ] **Step 4:** Repeat setup for production; run deploy workflow from GitHub; re-run health check
- [ ] **Step 5:** Commit `chore: CI/CD, seed, README, security and demo docs`
