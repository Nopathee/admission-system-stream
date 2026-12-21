# ระบบรับสมัครนักศึกษา (University Admission)

ระบบรับสมัครครบวงจรบน Cloudflare Workers **Free plan**: OTP ทางอีเมล → กรอกใบสมัครและแนบเอกสาร →
ชำระเงินด้วย QR พร้อมเพย์ผ่านธนาคารจำลอง → ตรวจเอกสาร → ประกาศผล → ยืนยันสิทธิ์ / สละสิทธิ์
มี monitoring, audit log และ CI/CD เป็นส่วนหนึ่งของระบบ

- เอกสารออกแบบ: [`docs/specs/2026-12-20-admission-system-design.md`](docs/specs/2026-12-20-admission-system-design.md)
- Threat model และมาตรการความปลอดภัย: [`docs/security.md`](docs/security.md)
- สคริปต์ demo 60 นาที: [`docs/demo-script.md`](docs/demo-script.md)

## สถาปัตยกรรม

Worker 4 ตัวบน `*.workers.dev` ไม่ใช้ custom domain:

```mermaid
flowchart LR
  applicant([browser ผู้สมัคร])
  staff([browser เจ้าหน้าที่])
  bankUser([ลูกค้าธนาคาร / ผู้นำเสนอ demo])

  subgraph CF[Cloudflare]
    access{{Cloudflare Access<br/>GitHub IdP + email allowlist}}
    web["web Worker (สาธารณะ)<br/>SPA + /api/* proxy<br/>/api/admin/* → 404"]
    admin["admin Worker<br/>SPA + /api/admin/* proxy"]
    api["api Worker (Hono)<br/>workers_dev: false, ไม่มี routes<br/>cron * * * * *"]
    bank["mock-bank Worker (สาธารณะ)<br/>charges API + หน้าจ่ายเงิน"]
    d1[(D1 admission-*)]
    r2[(R2 admission-files-*<br/>private)]
    kv[(KV cache)]
    q[[Queue notifications-*<br/>+ DLQ]]
    ae[(Analytics Engine<br/>admission_metrics_*)]
    bd1[(D1 admission-bank-*)]
    bq[[Queue webhook-jobs-*]]
  end

  applicant -->|HTTPS| web
  staff -->|HTTPS| access --> admin
  bankUser -->|HTTPS| bank
  web -->|service binding| api
  admin -->|service binding<br/>+ Cf-Access-Jwt-Assertion| api
  api --> d1 & r2 & kv & ae
  api -->|enqueue อีเมล| q -->|consumer: dev inbox ใน D1| api
  api -->|service binding + bearer key<br/>สร้าง / ดู / ยกเลิก charge| bank
  bank --> bd1
  bank --> bq -->|signed webhook<br/>X-Signature HMAC-SHA256| web
```

- **web** (`apps/web`): SPA ของผู้สมัคร Worker ทำงานเฉพาะ `/api/*` และส่งต่อไปยัง api ผ่าน service binding
  (origin เดียวกัน cookie แบบ `SameSite=Strict` จึงใช้ได้และไม่ต้องใช้ CORS) path ใดที่ normalise แล้วเป็น
  `/api/admin/**` จะได้ 404 webhook จาก mock-bank ก็เข้ามาทางนี้
- **admin** (`apps/admin`): SPA ของเจ้าหน้าที่ กล่องจดหมายจำลอง (dev inbox) dashboard และปุ่ม demo ทั้ง Worker
  อยู่หลัง Cloudflare Access และส่งต่อเฉพาะ `/api/admin/**` ไปยัง api พร้อม Access JWT
- **api** (`apps/api`): Hono API, cron ทุกนาที และ consumer ของ notifications queue ไม่มี URL สาธารณะ
  (`workers_dev: false`, `preview_urls: false`, ไม่มี routes) และตรวจ Access JWT เอง
- **mock-bank** (`apps/mock-bank`): payment gateway จำลอง มี D1 และ queue ของตัวเอง ส่ง webhook ที่เซ็นด้วย HMAC
  พร้อม retry หน้าเว็บมีปุ่ม "ส่ง webhook ซ้ำ" และ "ส่ง webhook ลายเซ็นผิด" สำหรับ demo
- **packages/shared**: state machine, Zod schemas, PromptPay payload + CRC16, การเซ็น webhook, การจัดรูปแบบเงิน

## บทบาทและขั้นตอน

| บทบาท | เข้าสู่ระบบด้วย | ทำอะไรได้ |
|---|---|---|
| ผู้สมัคร | อีเมล + OTP (Turnstile, มี rate limit) | สร้าง/แก้ใบสมัครของตัวเอง แนบเอกสาร ชำระเงิน ดูสถานะ ยืนยัน/สละสิทธิ์ |
| ผู้ตรวจ (`staff.role = reviewer`) | Cloudflare Access (GitHub) | ดูใบสมัครและเอกสาร ผ่าน / ตีกลับ ใส่ผล ดู dashboard |
| แอดมิน (`staff.role = admin`) | Cloudflare Access (GitHub) | ทุกอย่างที่ผู้ตรวจทำได้ รวมถึงจัดการรอบและสาขา ประกาศผล กล่องจดหมายจำลอง บันทึกการใช้งาน และปุ่ม demo |

```mermaid
stateDiagram-v2
  [*] --> DRAFT
  DRAFT --> PENDING_PAYMENT: ผู้สมัครส่งใบสมัคร
  PENDING_PAYMENT --> PAID: webhook / reconcile
  PAID --> UNDER_REVIEW: อัตโนมัติ
  UNDER_REVIEW --> RETURNED: เจ้าหน้าที่ตีกลับ (ส่งเหตุผลทางอีเมล)
  RETURNED --> UNDER_REVIEW: ผู้สมัครส่งอีกครั้ง (ไม่ต้องจ่ายซ้ำ)
  UNDER_REVIEW --> VERIFIED: เจ้าหน้าที่ตรวจผ่าน
  VERIFIED --> ADMITTED: แอดมินประกาศผล (ผล ADMIT)
  VERIFIED --> REJECTED: แอดมินประกาศผล (ผล REJECT)
  ADMITTED --> CONFIRMED: ผู้สมัครยืนยันก่อนกำหนด
  ADMITTED --> FORFEITED: ผู้สมัครสละสิทธิ์ / cron หลังเลยกำหนด
```

ทุก transition ผ่าน `transition()` ใน `packages/shared/src/status.ts` และเขียน `audit_logs`
ใบสมัครที่ยังไม่ VERIFIED ตอนประกาศผลจะเป็น REJECTED

สาขาที่เลือก (และค่าสมัคร) ล็อกตั้งแต่ส่งใบสมัครครั้งแรก: แก้ `programId` ได้เฉพาะตอน `DRAFT` เท่านั้น
นอกนั้น api ตอบ 409 `PROGRAM_LOCKED` การแก้ใบสมัครทุกครั้งบันทึก audit `APPLICATION_UPDATED` โดยเก็บเฉพาะ
ชื่อ field ที่เปลี่ยน ไม่เก็บค่า

รอบรับสมัครเดินตามลำดับ `OPEN → REVIEW → ANNOUNCED → CLOSED` cron ปิดรอบที่ OPEN เมื่อถึง `closes_at`
และปิดรอบที่ ANNOUNCED หลัง `confirm_deadline` โดยสละสิทธิ์ให้ทุกคนที่ยังไม่ยืนยัน การประกาศผลต้องให้แอดมินกดเสมอ
เมื่อ `DEMO_MODE=true` ปุ่ม "ไปเฟสถัดไป" จะทำ transition เดียวกันนี้ทันที หลังรอบปิดแล้ว ผู้สมัครยังเห็นใบสมัคร
ล่าสุดของตัวเอง (เช่น "ยืนยันสิทธิ์แล้ว") ใน `/api/applications/mine`

## โครงสร้าง repository

```
apps/api         Hono API, D1 migrations (migrations/), seed data (seed/programs.sql), cron, queue consumer
apps/mock-bank   simulated bank: charges API, HTML pay UI, webhook queue + signer
apps/web         applicant SPA (React + Vite) + proxy Worker (worker/)
apps/admin       staff SPA (React + Vite) + proxy Worker (worker/)
packages/shared  state machine, schemas, PromptPay, webhook HMAC, money
scripts/         seed.ts (programs, staff, demo round), check-env-config.ts (deploy guard)
.github/workflows ci.yml (PR + push), deploy.yml (main → staging, manual → production)
```

## พัฒนาบนเครื่อง (local development)

ต้องมี Node ≥ 22 และ pnpm 10 (`corepack enable`) ทุกอย่างรันใน Miniflare/workerd บนเครื่อง ไม่ต้องมีบัญชี
Cloudflare

```sh
pnpm install
cp apps/api/.dev.vars.example apps/api/.dev.vars              # dev-only secrets (gitignored)
cp apps/mock-bank/.dev.vars.example apps/mock-bank/.dev.vars
pnpm db:migrate:local                                          # api D1 + mock-bank D1, local only
pnpm seed --local --admin you@example.com --reviewer reviewer@example.com
pnpm dev                                                       # starts all four Workers
```

`pnpm dev` รัน **`wrangler dev` 4 process แยกกัน** ซึ่งหากันเจอผ่าน local dev registry ของ wrangler
service binding จึงแสดง `[connected]`

**web และ admin ต้องมี api process รันอยู่** เพราะติดต่อ api ได้ผ่าน dev registry เท่านั้น ถ้าเริ่ม web หรือ admin
ตัวเดียว (เช่น `pnpm --filter @adm/web dev`) binding จะแสดง `[not connected]` และทุกคำขอ `/api/*` จะล้มเหลว
ให้เริ่มทั้งหมดด้วย `pnpm dev` ถ้าต้องแยก terminal ให้เริ่ม api (`pnpm --filter @adm/api dev`) ก่อน
และต้องรัน mock-bank ด้วยจึงจะชำระเงินได้

| Worker | URL | หมายเหตุ |
|---|---|---|
| api | http://localhost:8787 | ใช้บนเครื่องเท่านั้น เมื่อ deploy แล้วไม่มี URL เริ่มด้วย `--test-scheduled` |
| mock-bank | http://localhost:8788 | หน้าธนาคาร `VITE_MOCK_BANK_URL` ใน `apps/web/.env.development` ชี้มาที่นี่ |
| web | http://localhost:5173 | เว็บผู้สมัคร `WEB_ORIGIN` ของ api และ `WEBHOOK_URL` ของ mock-bank (ตอน dev) ใช้ port นี้ |
| admin | http://localhost:5174 | เว็บเจ้าหน้าที่ คือ `ADMIN_ORIGIN` ของ api ตอน dev |

ทำไมใช้ 4 process แทน `wrangler dev -c … -c …` ตัวเดียว:

- api และ mock-bank ใช้ dev `database_id` ที่เป็นศูนย์ทั้งหมดเหมือนกัน ถ้ารวมเป็น process เดียวจะใช้ local D1
  ก้อนเดียวกัน รวมถึงตาราง `d1_migrations`
- ถ้า web และ admin ต่างรัน api ของตัวเอง จะมี local database แยกเป็นสองก้อน

เมื่อแยก process แต่ละ Worker เก็บ state ของตัวเองใน `apps/<app>/.wrangler/state` ส่วน state ของ api ในนั้นคือ
database เดียวกับที่ `pnpm seed --local` เขียนลงไป

หมายเหตุสำหรับการรันบนเครื่อง:

- **Turnstile:** `apps/web/.env.development` ใช้ site key ทดสอบของ Cloudflare ที่ผ่านเสมอ และ
  `.dev.vars.example` ใช้ secret ที่คู่กัน
- **OTP และอีเมลอื่น:** บน environment ที่ deploy แล้ว ให้อ่านใน dev inbox ของหน้าแอดมิน บนเครื่องหน้าแอดมิน
  ต้องใช้ Access JWT (ดูด้านล่าง) จึงให้อ่านตาราง inbox โดยตรง:
  `pnpm --filter @adm/api exec wrangler d1 execute admission-dev --local --command "SELECT to_email, subject, body FROM dev_inbox ORDER BY created_at DESC LIMIT 5"`
- **แอดมินบนเครื่อง:** api รับเจ้าหน้าที่เฉพาะเมื่อมี Cloudflare Access JWT ที่ตรวจผ่านกับ certs ของ team ที่ตั้งไว้
  ตั้งใจไม่มีทางลัดสำหรับ dev ดังนั้น http://localhost:5174 จะแสดง "ต้องเข้าสู่ระบบผ่าน
  Cloudflare Access ก่อน" test ของ api ครอบคลุม flow ของเจ้าหน้าที่ด้วย test key ที่สร้างใหม่ทุกครั้ง ให้ลองหน้าแอดมินบน staging
- **Cron:** wrangler ไม่ยิง cron บนเครื่อง สั่งรันหนึ่งรอบด้วย `curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"`
- **แนวโน้มจาก Analytics Engine:** ต้องมี `CF_ACCOUNT_ID` + `CF_AE_TOKEN` บนเครื่องจะว่าง dashboard จึงแสดง
  หมายเหตุ "ยังไม่ได้ตั้งค่า" และข้ามการแจ้งเตือน error rate

การตรวจ (เหมือนใน CI):

```sh
pnpm typecheck   # every package + scripts/
pnpm lint
pnpm test        # vitest; api/mock-bank/web/admin tests run inside workerd (@cloudflare/vitest-pool-workers)
pnpm build       # web + admin SPAs
```

## ตั้งค่า Cloudflare ตั้งแต่ศูนย์

ทำครั้งเดียวต่อ environment (`staging` แล้วตามด้วย `production`) รันคำสั่งจาก root ของ repo หลัง
`pnpm --filter @adm/api exec wrangler login` หรือตั้ง `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` ในตารางนี้
`<env>` คือ `staging` หรือ `production`

### 1. Resources

| อะไร | คำสั่ง | ผลลัพธ์ไปใส่ที่ไหน |
|---|---|---|
| api D1 | `pnpm --filter @adm/api exec wrangler d1 create admission-<env>` | `database_id` ใน `apps/api/wrangler.jsonc` → `env.<env>.d1_databases` |
| mock-bank D1 | `pnpm --filter @adm/mock-bank exec wrangler d1 create admission-bank-<env>` | `database_id` ใน `apps/mock-bank/wrangler.jsonc` → `env.<env>.d1_databases` |
| R2 bucket (private ไม่เปิด public access) | `pnpm --filter @adm/api exec wrangler r2 bucket create admission-files-<env>` | ชื่ออยู่ใน config แล้ว |
| KV namespace | `pnpm --filter @adm/api exec wrangler kv namespace create admission-cache-<env>` | `id` ใน `apps/api/wrangler.jsonc` → `env.<env>.kv_namespaces` |
| Queues (api) | `… wrangler queues create notifications-<env>` และ `… wrangler queues create notifications-dlq-<env>` | ชื่ออยู่ใน config แล้ว |
| Queue (mock-bank) | `… wrangler queues create webhook-jobs-<env>` | ชื่ออยู่ใน config แล้ว |
| Analytics Engine dataset `admission_metrics_<env>` | ไม่ต้องสั่ง: สร้างเองเมื่อเขียนครั้งแรก | ชื่ออยู่ใน config แล้ว (รวมถึง `AE_DATASET`) |
| Rate-limit namespace (`OTP_RATE`, ids 1002/1003) | ไม่ต้องสั่ง | ต้องเป็นเลขจำนวนเต็มที่ไม่ซ้ำในบัญชี |

### 2. Turnstile

Dashboard → Turnstile → Add widget ตั้ง hostname เป็น `admission-web-<env>.<workers-subdomain>.workers.dev`
และ mode เป็น Managed

- **Site key** → GitHub environment variable `VITE_TURNSTILE_SITE_KEY` เป็นค่าสาธารณะและถูก build เข้าไปใน SPA
- **Secret key** → `wrangler secret put TURNSTILE_SECRET` (ดูขั้นที่ 4)

### 3. Zero Trust: GitHub login และ Access app สำหรับ admin

1. Zero Trust → Settings → Authentication → Login methods → Add **GitHub** แล้วสร้าง GitHub OAuth app ตามที่ระบบขอ
   โดยใช้ callback `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback` ค่า `<team>.cloudflareaccess.com`
   คือ `ACCESS_TEAM_DOMAIN`
2. Zero Trust → Access → Applications → Add → **Self-hosted**:
   - domain: `admission-admin-<env>.<workers-subdomain>.workers.dev`
   - login method: GitHub เท่านั้น
   - policy: Allow → Include → Emails ใส่อีเมลเจ้าหน้าที่ (ชุดเดียวกับที่ส่งให้ `seed.ts`)
3. คัดลอก **Application Audience (AUD) Tag** ของ application ไปใส่ `ACCESS_AUD`
4. สร้าง Access application **ก่อน** deploy admin ครั้งแรก เพื่อให้ admin Worker ไม่เคยเปิดเป็นสาธารณะ แม้ api
   จะปฏิเสธทุกคำขอที่ไม่มี JWT ที่ถูกต้องอยู่แล้ว แต่ตัว SPA เองจะเข้าถึงได้

GitHub IdP ส่งอีเมลที่ยืนยันแล้วของบัญชีมา ตาราง `staff` ต้องมีอีเมลนั้นเป็นตัวพิมพ์เล็ก

### 4. Secrets

ตั้ง secret ด้วย wrangler ครั้งเดียวต่อ environment ค่าของ secret ไม่ถูกเก็บใน repo หรือใน GitHub

สร้างค่าด้วย `openssl rand -base64 32` (`PII_KEY` ต้องยาว 32 bytes พอดี แบบ base64) และ
`openssl rand -hex 32` สำหรับตัวอื่น

| Worker | Secret | ค่า |
|---|---|---|
| api | `PII_KEY` | key AES-256-GCM สำหรับเลขบัตรประชาชน (base64, 32 bytes) **ห้ามเปลี่ยนหลังมีข้อมูลแล้ว** |
| api | `HASH_PEPPER` | HMAC pepper สำหรับ hash ตรวจเลขบัตรซ้ำและ hash ของ OTP |
| api | `WEBHOOK_SECRET` | HMAC secret ที่ใช้ร่วมกับ mock-bank (ต้องเท่ากับ `WEBHOOK_SECRET` ของ mock-bank) |
| api | `MOCK_BANK_API_KEY` | bearer key ของ charges API ของ mock-bank (ต้องเท่ากับ `API_KEY` ของ mock-bank) |
| api | `TURNSTILE_SECRET` | secret ของ Turnstile widget (ขั้นที่ 2) |
| api | `CF_AE_TOKEN` | API token ที่มีสิทธิ์ **Account → Account Analytics → Read** สำหรับ Analytics Engine SQL API |
| mock-bank | `API_KEY` | ค่าเดียวกับ `MOCK_BANK_API_KEY` ของ api |
| mock-bank | `WEBHOOK_SECRET` | ค่าเดียวกับ `WEBHOOK_SECRET` ของ api |

```sh
cd apps/api
for s in PII_KEY HASH_PEPPER WEBHOOK_SECRET MOCK_BANK_API_KEY TURNSTILE_SECRET CF_AE_TOKEN; do
  pnpm exec wrangler secret put "$s" --env <env>
done
cd ../mock-bank
pnpm exec wrangler secret put API_KEY --env <env>
pnpm exec wrangler secret put WEBHOOK_SECRET --env <env>
```

web และ admin ไม่มี secret

`wrangler secret put` กับ Worker ที่ยังไม่มี จะสร้าง Worker ว่างขึ้นมา ไม่เป็นไร เพราะ deploy จะแทนที่ให้

### 5. กรอก `wrangler.jsonc`

แทนที่ `<fill-in: …>` ทุกตัวใต้ `env.<env>` คำสั่ง `node scripts/check-env-config.ts <env>` จะบอกว่ายังเหลืออะไร
`deploy.yml` ตรวจแบบเดียวกันและจะไม่ deploy ถ้ายังเหลืออยู่

- `apps/api/wrangler.jsonc`:
  - `WEB_ORIGIN` / `ADMIN_ORIGIN`: `https://admission-{web,admin}-<env>.<workers-subdomain>.workers.dev`
  - `ALERT_EMAIL`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `CF_ACCOUNT_ID`
  - id ของ D1 และ KV
- `apps/mock-bank/wrangler.jsonc`:
  - `WEBHOOK_URL`: `https://admission-web-<env>.<workers-subdomain>.workers.dev/api/webhooks/mock-bank`
  - id ของ D1

ชื่อ Worker ของแต่ละ environment คือ `admission-api-<env>`, `admission-mock-bank-<env>`, `admission-web-<env>` และ
`admission-admin-<env>`

### 6. GitHub

- **Repository secrets:**
  - `CLOUDFLARE_API_TOKEN`: สร้างใน Cloudflare dashboard เริ่มจาก template "Edit Cloudflare Workers"
    แล้วเพิ่ม **D1 → Edit** และ **Queues → Edit** (queue consumer ถูกลงทะเบียนตอน deploy) ตรวจด้วยว่า
    template ยังมีสิทธิ์ edit ของ Workers Scripts, KV และ R2
  - `CLOUDFLARE_ACCOUNT_ID`
- **Environments** `staging` และ `production` แต่ละอันมี variables:
  - `VITE_TURNSTILE_SITE_KEY`: Turnstile site key ของ environment นั้น
  - `VITE_MOCK_BANK_URL`: `https://admission-mock-bank-<env>.<workers-subdomain>.workers.dev`
- ที่ `production` ให้เพิ่ม **Required reviewers** และจำกัด deployment branch เป็น `main`

`ci.yml` รันทุก pull request และ push: `pnpm install --frozen-lockfile`, typecheck, lint, test และ build
web/admin ส่วน `deploy.yml` รันการตรวจชุดเดียวกันซ้ำ แล้ว:

1. ตรวจ `wrangler.jsonc` ว่าไม่มี placeholder เหลือ
2. apply D1 migrations ของทั้ง api และ mock-bank (`--remote --env <env>`)
3. deploy ตามลำดับ **api → mock-bank → web → admin**

push เข้า `main` จะ deploy staging การสั่ง workflow เองจาก `main` จะ deploy production หลังได้รับอนุมัติ

### 7. Deploy ครั้งแรก, seed, ตรวจสอบ

```sh
# deploy (or let deploy.yml do it) — same order as CI
pnpm --filter @adm/api       exec wrangler d1 migrations apply admission-<env> --remote --env <env>
pnpm --filter @adm/mock-bank exec wrangler d1 migrations apply admission-bank-<env> --remote --env <env>
pnpm --filter @adm/mock-bank exec wrangler deploy --env <env>   # mock-bank ก่อน api เพราะ api มี service binding ไปหา
pnpm --filter @adm/api       exec wrangler deploy --env <env>
VITE_TURNSTILE_SITE_KEY=… VITE_MOCK_BANK_URL=… pnpm --filter @adm/web build
pnpm --filter @adm/web       exec wrangler deploy --env <env>
pnpm --filter @adm/admin build && pnpm --filter @adm/admin exec wrangler deploy --env <env>

# seed: 6 programs, staff, one OPEN demo round (idempotent; --dry-run prints the SQL)
pnpm seed --env <env> --remote --admin admin@example.com --reviewer reviewer@example.com

# verify
curl -s https://admission-web-<env>.<workers-subdomain>.workers.dev/api/health   # 200 {"ok":true,"checks":{…}}
curl -s -o /dev/null -w '%{http_code}\n' https://admission-web-<env>.<workers-subdomain>.workers.dev/api/admin/me  # 404
# the api has no URL at all; opening https://admission-admin-<env>.… shows the Access GitHub login
```

## Monitoring

**Workers Logs.** เปิด observability ไว้ทุก Worker api เขียน JSON หนึ่งบรรทัดต่อคำขอ:
`{requestId, method, route, status, ms, actorKind}` โดย `route` เป็น route pattern และไม่มีอีเมล ชื่อ
เลขบัตรประชาชน OTP หรือ session id ในบรรทัดใดเลย กรณี error จะเพิ่ม `{requestId, level:"error", errorName, status}`

- ทุก response ของ api มี `x-request-id` และทุก error body มี `"requestId"` เมื่อมีคนแจ้ง error ให้ค้นด้วย id นั้น:
  Dashboard → Workers & Pages → `admission-api-<env>` → Observability → Logs แล้วกรอง `requestId` = `<id>`
  บรรทัดของ cron และ queue มี field `msg` เช่น `cron_job_failed`, `reconcile_failed` หรือ `alert_email_failed`
- ดูสด: `pnpm --filter @adm/api exec wrangler tail --env <env> --format pretty --search <requestId>`

**Dashboard ของแอดมิน ("ภาพรวม")**

- ตัวเลขสดจาก D1: ใบสมัครตามสถานะ รายได้ตามสาขา การชำระเงิน (รวม "ชำระซ้ำ (ต้องคืนเงิน)") ขนาด DLQ และ
  การแจ้งเตือนที่ยังไม่ปิดเป็นแถบสีแดง
- แนวโน้มจาก Analytics Engine SQL API: คำขอและ 5xx ต่อ 5 นาที, latency p95 และ funnel
  "ขอรหัส OTP → ส่งใบสมัคร → ชำระเงินสำเร็จ" ข้อมูล AE มาช้าไม่กี่นาทีและอาจถูก sample หน้าเว็บบอกไว้แล้ว

**Analytics Engine.** dataset คือ `admission_metrics_<env>`:

- `index1` / `blob1` = event (`request`, `error`, `otp_requested`, `application_submitted`, `payment_*`,
  `webhook_rejected`, `queue_dead_letter`, `cron_run`, …)
- `blob2` = route, `blob3` = label, `blob4` = environment
- `double1` = ms, `double2` = HTTP status, `double3` = count

ตัวอย่าง query เฉพาะกิจ เช่น webhook ที่ถูกปฏิเสธในชั่วโมงที่ผ่านมา:

```sh
curl -s "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $CF_AE_TOKEN" \
  --data "SELECT blob3 AS reason, SUM(_sample_interval) AS n FROM admission_metrics_staging WHERE index1 = 'webhook_rejected' AND timestamp > NOW() - INTERVAL '1' HOUR GROUP BY reason"
```

**การแจ้งเตือน (Alerts)** cron รันทุกนาทีและตรวจ alert เมื่อ `minute % 5 === 0`:

| ชนิด | เกิดเมื่อ | ผล |
|---|---|---|
| `ERROR_RATE` | 5xx > 5 % ของคำขอ เมื่อมี ≥ 20 คำขอใน 5 นาทีล่าสุด (AE) | แถว `alerts` + อีเมล `[ALERT] ERROR_RATE` ถึง `ALERT_EMAIL` |
| `HEALTH_CHECK` | probe ของ D1 / KV / R2 ล้มเหลว | เหมือนด้านบน |
| `DEAD_LETTERS` | มีแถวใหม่ใน `dead_letters` (DLQ ของ notification) | เหมือนด้านบน |

- เปิดได้ครั้งละไม่เกินหนึ่ง alert ต่อชนิด ถ้าเงื่อนไขยังเกิดต่อเนื่องจะแจ้งซ้ำทุก 15 นาที
  เมื่อเงื่อนไขหายไป alert จะปิดเอง
- ความผิดปกติของการชำระเงิน (`UNMATCHED_PAYMENT`, `AMOUNT_MISMATCH`, `DUPLICATE_PAYMENT`) เปิด alert จาก webhook
  และ reconcile แสดงบน dashboard แต่ไม่ส่งอีเมล
- ทุก environment ส่งอีเมลไปที่ **dev inbox** เท่านั้น อีเมล alert จึงอยู่ใน "กล่องจดหมายจำลอง" ของแอดมิน
  กรองด้วยที่อยู่ `ALERT_EMAIL`

**Cloudflare Notifications** Dashboard → Notifications → Add เปิดทุกอย่างที่ plan ของบัญชีนี้มีให้สำหรับ
Workers และ Access แล้วส่งไปที่อีเมลจริงของทีม การแจ้งเตือนของ Health Checks ต้องใช้ zone ระดับ Pro ซึ่งโปรเจกต์นี้ไม่มี
alert `HEALTH_CHECK` ของ cron จึงทำหน้าที่แทน

## ข้อจำกัดของ Free plan และงบประมาณ

ตัวเลขตามที่ Cloudflare ประกาศในตอนที่เขียน ให้ตรวจหน้าราคาล่าสุดก่อนอ้างอิง

| ข้อจำกัด | ค่า | ระบบอยู่ในขอบเขตได้อย่างไร |
|---|---|---|
| Workers requests | 100,000 / วัน (ทั้งบัญชี) | cron = 1,440 ครั้ง/วัน ต่อ environment หนึ่ง demo ใช้ไม่กี่พันคำขอ |
| CPU ต่อ invocation | 10 ms | ไม่ใช้ bcrypt/scrypt ใช้แค่ HMAC/SHA-256 upload แบบ stream และ sniff เฉพาะ bytes แรก รูป QR วาดใน browser |
| Subrequests ต่อ invocation | 50 | cron ทุกรอบมีงบจำนวน call ตายตัว ดูด้านล่าง demo reset ลบ R2 ได้ไม่เกิน 10 หน้าต่อการกดหนึ่งครั้ง |
| Cron triggers | 5 ต่อบัญชี | 1 ต่อ api environment (`* * * * *`) = 2 |
| D1 | อ่าน 5 M แถว และเขียน 100 k แถวต่อวัน, 5 GB | cron ใช้ batch แบบ set-based มี index บน `payments(status, expires_at)` และอื่น ๆ |
| KV | อ่าน 100 k และเขียน 1 k ต่อวัน | KV cache แค่รายชื่อสาขา (TTL 60 s เขียนเมื่อ cache miss) |
| Queues | โควตาการใช้งานรายวันของ free plan | ใช้แค่ส่งอีเมล (api) และ webhook (mock-bank) |
| Workers Logs | จำกัดจำนวน event ต่อวัน เก็บไม่นาน | หนึ่งบรรทัดต่อคำขอ ไม่มี body |

**งบจำนวน call ต่อการรัน cron หนึ่งครั้ง** (`apps/api/src/cron/index.ts`, `CRON_CALL_LIMIT = 45` เผื่อไว้ 5 จากเพดาน 50):

- payments: 30 (expire + reconcile `getCharge` + ส่งใบเสร็จซ้ำ + ยกเลิก charge พี่น้อง)
- rounds: 6 (`OPEN → REVIEW`, `ANNOUNCED → CLOSED` + forfeit แบบ set-based + อีเมล)
- alerts: 9 (health probe + AE SQL 1 ครั้ง + อ่าน/เขียน D1 + อีเมลหนึ่งฉบับต่อชนิด alert) เฉพาะทุกนาทีที่ 5

รวม: 30 + 6 + 9 = **45**

**สมมติฐานที่ต้องตรวจบน staging:** งบด้านบนถือว่า `writeDataPoint` ของ Analytics Engine (metric `cron_run`,
`payment_*` ฯลฯ) **ไม่นับเป็น subrequest** เพราะเป็น binding ที่เขียนแบบ fire-and-forget ยังไม่ได้ยืนยันกับ
Cloudflare ให้ตรวจบน staging (เช่น ดู log ของ cron ว่าไม่มี error เรื่อง subrequest เกินเมื่อทุกงานใช้งบเต็ม)
ถ้าปรากฏว่านับ ต้องลด `CRON_CALL_LIMIT` ลงตามจำนวน data point ที่เขียนต่อรอบ
