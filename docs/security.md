# ความปลอดภัย: threat model และมาตรการ

ขอบเขต: Worker 4 ตัว (`web`, `admin`, `api`, `mock-bank`) บน `*.workers.dev` ข้อมูลใน D1/R2/KV/Queues ของ Worker เหล่านั้น
และ pipeline CI/CD path ทั้งหมดนับจาก root ของ repo test ที่ระบุไว้ใช้ทดสอบมาตรการแต่ละข้อ

## ทรัพย์สินและขอบเขตความเชื่อถือ (trust boundaries)

**ทรัพย์สิน:**

- ข้อมูลส่วนบุคคลของผู้สมัคร: ชื่อ เลขบัตรประชาชน เบอร์โทรศัพท์ อีเมล
- เอกสารที่อัปโหลด
- สถานะการชำระเงิน ซึ่งต้องไม่ทำให้เงินจริงสูญหาย
- ผลการคัดเลือก
- อำนาจของเจ้าหน้าที่: ตรวจเอกสาร ใส่ผล ประกาศผล รีเซ็ต demo
- secrets: `PII_KEY`, `HASH_PEPPER`, `WEBHOOK_SECRET`, `MOCK_BANK_API_KEY`, `TURNSTILE_SECRET`, `CF_AE_TOKEN`

**ขอบเขต:**

1. internet → `web` ซึ่งเป็นสาธารณะ และส่งต่อ `/api/*` ยกเว้น `/api/admin/**`
2. internet → Cloudflare Access → `admin`
3. `web`/`admin` → `api` ผ่าน service binding เท่านั้น api ไม่มี URL
4. `mock-bank` → `web` → `api` ในรูป webhook ที่เซ็นแล้ว
5. `api` → `mock-bank` ผ่าน service binding พร้อม bearer key
6. GitHub Actions → Cloudflare ด้วย API token ที่เก็บใน GitHub secrets

## STRIDE

| # | ภัยคุกคาม | มาตรการ | อยู่ที่ไหนในโค้ด |
|---|---|---|---|
| **S — Spoofing (ปลอมตัว)** | | | |
| S1 | มีคนเข้าระบบเป็นผู้สมัคร หรือใช้ OTP ในทางที่ผิด: เดาสุ่มหรือบอตยิงถล่ม | OTP 6 หลักเก็บเป็น HMAC hash เท่านั้น อายุ 5 นาที ผิดได้ไม่เกิน 5 ครั้ง นับด้วย conditional `UPDATE … WHERE attempts < 5` แบบ atomic ตรวจ Turnstile ก่อนส่ง OTP Rate Limiting binding ต่อ IP กันการยิงถี่ (60 s) ตัวนับใน D1 จำกัด 5 ครั้ง/ชม. ต่ออีเมล และ 20 ครั้ง/ชม. ต่อ IP response เหมือนกันไม่ว่าอีเมลจะมีในระบบหรือไม่ | `apps/api/src/routes/auth.ts`, `apps/api/src/lib/turnstile.ts`, `apps/api/src/lib/rate-limit.ts`, `OTP_RATE` ใน `apps/api/wrangler.jsonc`, test `apps/api/test/auth.test.ts` |
| S2 | session ถูกขโมยหรือปลอม | token สุ่ม เก็บเฉพาะ SHA-256 ใน `sessions` หมดอายุ 24 ชม. logout ลบแถวทิ้ง cookie `__Host-sid; HttpOnly; Secure; SameSite=Strict; Path=/` | `apps/api/src/lib/session.ts`, `apps/api/src/middleware/applicant-auth.ts`, `apps/api/src/routes/auth.ts` |
| S3 | มีคนแอบอ้างเป็นเจ้าหน้าที่โดยส่ง `Cf-Access-Jwt-Assertion` ปลอม หรือเข้าถึง api โดยเลี่ยง Access | api ตรวจ Access JWT เองด้วย jose กับ `https://<team>/cdn-cgi/access/certs`: audience `ACCESS_AUD`, issuer คือ team domain, **ล็อก algorithm เป็น RS256** role มาจากตาราง `staff` (อีเมลตัวพิมพ์เล็ก) ผู้ที่ login ผ่าน Access ได้แต่ไม่มีแถวใน staff จะได้ 403 api ไม่มี URL สาธารณะ (`workers_dev: false`, `preview_urls: false`, ไม่มี routes) admin Worker อยู่หลัง Access ทั้งหมดและตั้ง `preview_urls: false` web proxy ลบ `cf-access-jwt-assertion` ที่ client ส่งมาทิ้ง | `apps/api/src/middleware/staff-auth.ts`, `apps/api/wrangler.jsonc`, `apps/admin/wrangler.jsonc`, `apps/web/worker/index.ts`, test `apps/api/test/staff-auth.test.ts` |
| S4 | webhook การชำระเงินปลอม | HMAC-SHA256 ของ `timestamp + "." + body` ด้วย `WEBHOOK_SECRET` เปรียบเทียบแบบ constant time timestamp คลาดได้ ≤ 300 s นอกนั้นได้ 401 `BAD_SIGNATURE` / `STALE_WEBHOOK` และนับ metric `webhook_rejected` | `packages/shared/src/webhook.ts`, `apps/api/src/payments/mock-bank.ts`, `apps/api/src/routes/webhooks.ts`, tests `packages/shared/test/webhook.test.ts`, `apps/api/test/webhooks.test.ts` |
| S5 | มีคนเรียก charge API ของ mock-bank โดยตรง | bearer `API_KEY` ทุก method เปรียบเทียบเป็น SHA-256 digest แบบ constant time ปุ่มจ่าย/replay ต้องมี `Origin` เป็น origin เดียวกัน | `apps/mock-bank/src/index.ts`, test `apps/mock-bank/test/bank.test.ts` |
| **T — Tampering (แก้ไขข้อมูล)** | | | |
| T1 | CSRF กับคำขอที่เปลี่ยนสถานะ | ตรวจ `Origin` แบบเข้มงวด: `WEB_ORIGIN` สำหรับ route ของผู้สมัคร และ `ADMIN_ORIGIN` สำหรับ `/api/admin/*` เสริมจาก `SameSite=Strict` | `apps/api/src/middleware/origin-check.ts` |
| T2 | webhook ที่ถูกส่งซ้ำทำให้จ่ายหรือส่งอีเมลสองครั้ง | `webhook_events.event_id` เป็น unique การส่งซ้ำจึงได้ `DUPLICATE_EVENT` การ settle เป็น idempotent: ทุกการเขียนมี guard ด้วยสถานะ เงินที่เข้ามาหลัง QR หมดอายุยังรับได้ขณะใบสมัครยังเป็น `PENDING_PAYMENT` การจ่ายครั้งที่สองของใบที่จ่ายแล้วจะเป็น `DUPLICATE` พร้อม alert `DUPLICATE_PAYMENT` และ dashboard แสดงว่าต้องคืนเงิน | `apps/api/src/routes/webhooks.ts`, `apps/api/src/services/settle.ts`, tests `apps/api/test/webhooks.test.ts`, `apps/api/test/payments.test.ts` |
| T3 | webhook ที่ยอดเงินหรือ reference ไม่ตรง | ตรวจยอดเงินและ ref กับแถว payment ถ้าไม่ตรง ระบบบันทึก alert และ metric `AMOUNT_MISMATCH` และไม่เปลี่ยนสถานะใด ๆ | `apps/api/src/services/settle.ts` |
| T4 | ผู้สมัครแก้ใบสมัครหรือสลับไฟล์หลังส่ง หรือเปลี่ยนไปสาขาที่ค่าสมัครถูกกว่าหลังจ่ายแล้ว | แก้ไขและอัปโหลดได้เฉพาะ `DRAFT`/`RETURNED` นอกนั้นได้ 409 `NOT_EDITABLE` การเปลี่ยน `programId` ได้เฉพาะ `DRAFT` นอกนั้นได้ 409 `PROGRAM_LOCKED` (ใบที่ถูกตีกลับจึงเปลี่ยนสาขาโดยไม่จ่ายส่วนต่างไม่ได้) ทุกการเปลี่ยนสถานะผ่าน `transition()` ซึ่งตรวจ role และสถานะปัจจุบัน | `packages/shared/src/status.ts`, `apps/api/src/services/applications.ts`, `apps/api/src/routes/applications.ts`, `apps/api/src/routes/documents.ts`, test `apps/api/test/applications.test.ts` |
| T5 | Injection | Zod ตรวจทุก body SQL ทั้งหมดใช้ bound parameters ผ่าน Drizzle หรือ `prepare().bind()` seed script ตรวจอีเมลและ quote SQL literal | `packages/shared/src/schemas.ts`, `apps/api/src/lib/body.ts`, `scripts/seed-sql.ts`, test `apps/api/test/seed.test.ts` |
| T6 | ไฟล์ปลอมตัว (`.exe` เปลี่ยนชื่อเป็น `.pdf`) หรือไฟล์ใหญ่เกิน | ชนิดไฟล์ดูจาก magic bytes (JPEG/PNG/PDF) ที่อ่านจาก bytes แรกของ stream ไม่มีอะไรไปถึง R2 จนกว่าชนิดไฟล์จะผ่าน ขนาด ≤ 5 MB (413) object ตั้งชื่อเป็น `applications/{applicationId}/{uuid}` ไม่ใช้ชื่อไฟล์จาก client | `apps/api/src/routes/documents.ts`, test `apps/api/test/documents.test.ts` |
| **R — Repudiation (ปฏิเสธการกระทำ)** | | | |
| R1 | เจ้าหน้าที่หรือระบบทำอะไรไปแล้วปฏิเสธภายหลัง | `audit_logs` บันทึกผู้ทำ action entity ค่าก่อน/หลัง และเวลา ของทุก transition และทุกการกระทำของเจ้าหน้าที่ รวมถึง demo reset และการประกาศผล การแก้ใบสมัครของผู้สมัครบันทึกเป็น `APPLICATION_UPDATED` โดยเก็บเฉพาะชื่อ field ที่เปลี่ยน แอดมินอ่านได้ที่ "บันทึกการใช้งาน" | `apps/api/src/lib/audit.ts`, `apps/api/src/services/applications.ts`, `apps/api/src/routes/applications.ts`, `apps/api/src/routes/admin/audit.ts`, `apps/admin/src/routes/Audit.tsx` |
| R2 | เจ้าหน้าที่ดูข้อมูลส่วนบุคคลโดยไม่มีร่องรอย | การเปิดหน้ารายละเอียดใบสมัครจะถอดรหัสเลขบัตรและเขียน audit `VIEW_PII` | `apps/api/src/routes/admin/applications.ts` |
| **I — Information disclosure (ข้อมูลรั่วไหล)** | | | |
| I1 | ฐานข้อมูลรั่วแล้วเห็นเลขบัตรประชาชน | AES-256-GCM กับ IV สุ่ม 12 bytes key อยู่ใน Workers Secrets (`PII_KEY`) การตรวจเลขซ้ำใช้ HMAC (`HASH_PEPPER`) ใน `national_id_hash` ผู้สมัครเห็นเลขบัตรแบบปิดบางส่วน | `apps/api/src/lib/crypto.ts`, `apps/api/src/services/applications.ts`, `packages/shared/src/national-id.ts`, test `apps/api/test/crypto.test.ts` |
| I2 | ผู้สมัครอ่านใบสมัครหรือไฟล์ของคนอื่น | ทุก query ของผู้สมัครจำกัดด้วย `applicant_id` จาก session เอกสารส่งผ่าน api เท่านั้นหลังตรวจความเป็นเจ้าของหรือสิทธิ์เจ้าหน้าที่ ในรูป `content-disposition: attachment` | `apps/api/src/routes/applications.ts`, `apps/api/src/routes/documents.ts`, `apps/api/src/services/documents.ts`, test `apps/api/test/documents.test.ts` |
| I3 | คนทั่วไปอ่านไฟล์ที่อัปโหลด | R2 bucket เป็น private: ไม่มี public bucket และไม่มี URL r2.dev ไฟล์เข้าถึงได้ผ่าน api เท่านั้น | `r2_buckets` ใน `apps/api/wrangler.jsonc`, README หัวข้อ "ตั้งค่า Cloudflare ตั้งแต่ศูนย์" |
| I4 | ผู้สมัครเข้าถึง endpoint ของแอดมินผ่านเว็บสาธารณะ | web proxy ถอด percent-encoding ของ path จนหมด (สูงสุด 4 รอบ encoding ที่ผิดรูปได้ 400) แปลง `\` เป็น `/` ยุบ `//`, `.` และ `..` แปลงเป็นตัวพิมพ์เล็ก และตอบ 404 สำหรับ `/api/admin/**` รวมถึงแบบ matrix `admin;x` admin proxy ส่งต่อเฉพาะ `/api/admin/**` | `apps/web/worker/index.ts`, `apps/admin/worker/index.ts`, tests `apps/web/test/proxy.test.ts`, `apps/admin/test/proxy.test.ts` |
| I5 | XSS, clickjacking, MIME sniffing | CSP เข้มงวดบน web (อนุญาตเฉพาะ origin ของ Turnstile) และ admin (`default-src 'self'`; `frame-ancestors 'none'`, `object-src 'none'`) พร้อม HSTS, `X-Content-Type-Options: nosniff`, Referrer-Policy และ `X-Frame-Options` static assets ได้ header ชุดเดียวกันผ่าน `dist/_headers` ที่ generate ขึ้น api ตั้ง header ของตัวเองด้วย หน้า HTML ของ mock-bank ไม่มี script (`script-src 'none'`) อนุญาต `<style>` ตัวเดียวด้วย SHA-256 hash ที่ตรงกันพอดี (ไม่ใช้ `'unsafe-inline'`) พร้อม `frame-ancestors 'none'`, `X-Frame-Options: DENY`, nosniff และ `Referrer-Policy: no-referrer` | `apps/web/worker/security-headers.ts`, `apps/admin/worker/security-headers.ts`, `apps/api/src/middleware/security-headers.ts`, `apps/mock-bank/src/security-headers.ts`, tests `apps/api/test/headers.test.ts`, `apps/mock-bank/test/bank.test.ts` |
| I6 | ข้อมูลส่วนบุคคลใน log, metric, audit หรือ dead letter | request log เก็บแค่ route pattern, status, ms และ actor kind metric ไม่มีข้อมูลส่วนบุคคล audit ของการแก้ใบสมัครเก็บแค่ชื่อ field ไม่เก็บค่า dead letter ของ notification เก็บเฉพาะหัวเรื่อง ผู้รับแบบปิดบางส่วน (`a***@gmail.com`) และเวลา ไม่เก็บเนื้อหาซึ่งอาจมี OTP | `apps/api/src/middleware/request-id.ts`, `apps/api/src/lib/metrics.ts`, `apps/api/src/lib/notify.ts`, `apps/api/src/routes/applications.ts`, tests `apps/api/test/notify.test.ts`, `apps/api/test/applications.test.ts` |
| I7 | secret หลุดเข้า repo | secret อยู่ใน Workers Secrets และ GitHub secrets เท่านั้น repo มี `.dev.vars.example` ที่เป็นค่าสำหรับ dev เท่านั้น และ `.dev.vars` อยู่ใน gitignore CI ใช้ `permissions: contents: read` และ `persist-credentials: false` | `apps/api/.dev.vars.example`, `apps/mock-bank/.dev.vars.example`, `.gitignore`, `.github/workflows/*.yml` |
| **D — Denial of service (ทำให้ใช้งานไม่ได้)** | | | |
| D1 | ยิง OTP อีเมล หรือคำขอถล่ม | Turnstile ร่วมกับ limit แบบ burst และรายชั่วโมง (S1) อีเมลส่งผ่าน queue ที่มี retry และ DLQ ขนาด DLQ แสดงบน dashboard และมี alert | `apps/api/src/routes/auth.ts`, `apps/api/src/lib/notify.ts`, `apps/api/src/cron/index.ts` |
| D2 | ชนเพดาน CPU หรือ subrequest ของ Free plan | ไม่ใช้ password KDF upload แบบ stream QR วาดใน browser cron แต่ละรอบมีงบ call ตายตัว: 30 + 6 + 9 = 45 จาก 50 (สมมติว่า `writeDataPoint` ไม่นับเป็น subrequest ต้องตรวจบน staging ดู README) demo reset ลบ R2 ได้ไม่เกิน 10 หน้าต่อการกดหนึ่งครั้ง | `apps/api/src/cron/index.ts`, `apps/api/src/routes/admin/demo.ts` |
| D3 | webhook หาย ทำให้ผู้สมัครที่จ่ายแล้วค้าง | cron reconcile payment ที่ PENDING และที่ EXPIRED ไม่เกิน 1 ชม. ผ่าน `getCharge` mock-bank retry การส่งจาก queue ของตัวเองแบบ backoff | `apps/api/src/cron/index.ts`, `apps/mock-bank/src/index.ts` |
| **E — Elevation of privilege (ยกระดับสิทธิ์)** | | | |
| E1 | ผู้ตรวจทำสิ่งที่เป็นสิทธิ์ของแอดมิน | ตรวจลำดับ role ทุก route: `staffAuth('admin')` คุมรอบ สาขา ประกาศผล demo inbox และ audit route ของ demo ต้องมี `DEMO_MODE === 'true'` ด้วย | `apps/api/src/middleware/staff-auth.ts`, `apps/api/src/routes/admin/index.ts`, `apps/api/src/routes/admin/common.ts`, test `apps/api/test/rounds.test.ts` |
| E2 | ผู้สมัครสั่ง transition ที่สงวนไว้ให้เจ้าหน้าที่หรือระบบ | `transition()` ตรวจชนิดของผู้ทำในแต่ละ event เช่น `RETURN` เป็นของเจ้าหน้าที่เท่านั้น และ `RESUBMIT` เป็นของผู้สมัครเท่านั้น | `packages/shared/src/status.ts`, test `packages/shared/test/status.test.ts` |
| E3 | จ่าย QR เก่าที่ไม่ได้ใช้หลังใบสมัครจ่ายแล้ว | เมื่อการชำระสำเร็จ charge พี่น้องที่ PENDING หรือ EXPIRED จะถูกยกเลิกที่ธนาคาร (mock-bank `POST /charges/:ref/cancel`) การจ่ายภายหลังจึงได้ 409 cron retry การยกเลิกที่ล้มเหลว | `apps/api/src/services/cancel-siblings.ts`, `apps/mock-bank/src/index.ts`, test `apps/api/test/cancel-siblings.test.ts` |
| E4 | ใช้ pipeline deploy เป็นช่องโจมตี | workflow มีแค่ `contents: read` การ deploy production ต้องผ่าน environment `production` ที่มี required reviewers และรันจาก `main` เท่านั้น การตรวจ placeholder กัน deploy ที่ตั้งค่าไม่ครบ | `.github/workflows/deploy.yml`, `scripts/check-env-config.ts` |

## Preview URLs

ตั้ง `preview_urls: false` เฉพาะบน **admin** (Access คุมแค่ hostname หลักของ workers.dev ไม่ครอบคลุม hostname ของ
version preview) และ **api** (ไม่มี URL สาธารณะเลย) Worker ต่อไปนี้ปล่อย preview URL เป็นค่า default (เปิด):

- **web**: ตั้งใจให้เป็นสาธารณะ preview URL ไม่เปิดเผยอะไรเกินจากเว็บหลัก api ยังบังคับ `WEB_ORIGIN` กับคำขอที่เปลี่ยน
  ข้อมูล origin ของ preview จึงแก้ข้อมูลไม่ได้
- **mock-bank**: charge API ต้องใช้ bearer `API_KEY` ปุ่มจ่ายและ replay ต้องมี `Origin` เดียวกัน และไม่มีเงินจริงหรือ
  ข้อมูลส่วนบุคคล

## ความเสี่ยงที่เหลือและยอมรับไว้ (สำหรับ demo)

- การขอ OTP ใหม่จะรีเซ็ตจำนวนครั้งที่กรอกผิดได้ของอีเมลนั้น limit รายชั่วโมงต่ออีเมลและต่อ IP จำกัดเรื่องนี้ไว้
- บุคคลที่สามที่รู้อีเมลของผู้สมัครสามารถกรอก OTP ผิดจนหมดสิทธิ์ ทำให้ผู้สมัครเข้าไม่ได้จนกว่าจะขอรหัสใหม่
  ถูกจำกัดด้วย limit ชุดเดียวกัน
- **dev inbox** ของแอดมินแสดงเนื้อหาอีเมลเต็ม รวมถึง OTP ให้แอดมินเห็น เป็นการออกแบบโดยตั้งใจ เพราะทุก environment
  ใช้ระบบส่งอีเมลจำลอง เฉพาะแอดมินที่อยู่หลัง Access เท่านั้นที่เปิดได้
- หน้า HTML ของ mock-bank เป็นตัวจำลองสาธารณะ (มี CSP แล้ว ดู I5) ไม่มีเงินจริงหรือข้อมูลส่วนบุคคล
- `PII_KEY` เปลี่ยนแบบ in place ไม่ได้: ไม่มี job เข้ารหัสใหม่ การเปลี่ยน key หมายถึงต้อง demo reset
- ข้อมูล Analytics Engine ถูก sample และมาช้า การแจ้งเตือนจึงใช้ D1 (DLQ) และ health probe สดด้วย
