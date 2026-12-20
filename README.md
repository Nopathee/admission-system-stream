# ระบบรับสมัครนักศึกษา (University Admission)

Full admission lifecycle on the Cloudflare Workers **Free plan**: email OTP → application form + documents →
PromptPay QR payment through a simulated bank → document review → results announcement → confirm / forfeit.
Monitoring, an audit log and CI/CD are part of the system.

- Design: [`docs/specs/2026-12-20-admission-system-design.md`](docs/specs/2026-12-20-admission-system-design.md)
- Threat model and controls: [`docs/security.md`](docs/security.md)
- 60-minute demo script: [`docs/demo-script.md`](docs/demo-script.md)

## Architecture

Four Workers on `*.workers.dev`, with no custom domain:

```mermaid
flowchart LR
  applicant([Applicant browser])
  staff([Staff browser])
  bankUser([Bank customer / demo presenter])

  subgraph CF[Cloudflare]
    access{{Cloudflare Access<br/>GitHub IdP + email allowlist}}
    web["web Worker (public)<br/>SPA + /api/* proxy<br/>/api/admin/* → 404"]
    admin["admin Worker<br/>SPA + /api/admin/* proxy"]
    api["api Worker (Hono)<br/>workers_dev: false, no routes<br/>cron * * * * *"]
    bank["mock-bank Worker (public)<br/>charges API + pay UI"]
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
  api -->|enqueue email| q -->|consumer: dev inbox in D1| api
  api -->|service binding + bearer key<br/>create / get / cancel charge| bank
  bank --> bd1
  bank --> bq -->|signed webhook<br/>X-Signature HMAC-SHA256| web
```

- **web** (`apps/web`): applicant SPA. Only `/api/*` runs the Worker, which forwards it to the api over a
  service binding (same origin, so `SameSite=Strict` cookies work and no CORS is needed). Any path that
  normalises to `/api/admin/**` gets 404. The mock-bank webhook also comes in through here.
- **admin** (`apps/admin`): staff SPA, dev inbox, dashboard and demo buttons. The whole Worker sits behind
  Cloudflare Access. It forwards only `/api/admin/**` to the api, with the Access JWT.
- **api** (`apps/api`): Hono API, the every-minute cron, and the notifications queue consumer. It has no public
  URL (`workers_dev: false`, `preview_urls: false`, no routes) and verifies the Access JWT itself.
- **mock-bank** (`apps/mock-bank`): the simulated payment gateway. It has its own D1 and queue, and sends
  HMAC-signed webhooks with retries. Its pages include "ส่ง webhook ซ้ำ" and "ส่ง webhook ลายเซ็นผิด" for the demo.
- **packages/shared**: state machine, Zod schemas, PromptPay payload + CRC16, webhook signing, money formatting.

## Roles and flow

| Role | Signs in with | Can do |
|---|---|---|
| Applicant | Email + OTP (Turnstile, rate limited) | Create/edit own application, upload documents, pay, see status, confirm/forfeit |
| Reviewer (`staff.role = reviewer`) | Cloudflare Access (GitHub) | View applications and documents, verify / return, set results, view dashboard |
| Admin (`staff.role = admin`) | Cloudflare Access (GitHub) | Everything a reviewer can do, plus rounds and programs, announce, dev inbox, audit log, demo buttons |

```mermaid
stateDiagram-v2
  [*] --> DRAFT
  DRAFT --> PENDING_PAYMENT: applicant submits
  PENDING_PAYMENT --> PAID: webhook / reconcile
  PAID --> UNDER_REVIEW: automatic
  UNDER_REVIEW --> RETURNED: staff returns (reason emailed)
  RETURNED --> UNDER_REVIEW: applicant resubmits (no second payment)
  UNDER_REVIEW --> VERIFIED: staff verifies
  VERIFIED --> ADMITTED: admin announces (result ADMIT)
  VERIFIED --> REJECTED: admin announces (result REJECT)
  ADMITTED --> CONFIRMED: applicant confirms before the deadline
  ADMITTED --> FORFEITED: applicant forfeits / cron after the deadline
```

Every transition goes through `transition()` in `packages/shared/src/status.ts` and writes `audit_logs`.
Applications that are not VERIFIED at announcement become REJECTED.

A round moves through `OPEN → REVIEW → ANNOUNCED → CLOSED`. Cron closes OPEN rounds at `closes_at` and
ANNOUNCED rounds after `confirm_deadline`, forfeiting anyone who has not confirmed. Announcing is always an
admin click. With `DEMO_MODE=true`, the "ไปเฟสถัดไป" button applies the same transitions immediately.

## Repository layout

```
apps/api         Hono API, D1 migrations (migrations/), seed data (seed/programs.sql), cron, queue consumer
apps/mock-bank   simulated bank: charges API, HTML pay UI, webhook queue + signer
apps/web         applicant SPA (React + Vite) + proxy Worker (worker/)
apps/admin       staff SPA (React + Vite) + proxy Worker (worker/)
packages/shared  state machine, schemas, PromptPay, webhook HMAC, money
scripts/         seed.ts (programs, staff, demo round), check-env-config.ts (deploy guard)
.github/workflows ci.yml (PR + push), deploy.yml (main → staging, manual → production)
```

## Local development

Requirements: Node ≥ 22 and pnpm 10 (`corepack enable`). Everything runs in local Miniflare/workerd, with no
Cloudflare account needed.

```sh
pnpm install
cp apps/api/.dev.vars.example apps/api/.dev.vars              # dev-only secrets (gitignored)
cp apps/mock-bank/.dev.vars.example apps/mock-bank/.dev.vars
pnpm db:migrate:local                                          # api D1 + mock-bank D1, local only
pnpm seed --local --admin you@example.com --reviewer reviewer@example.com
pnpm dev                                                       # starts all four Workers
```

`pnpm dev` runs **four separate `wrangler dev` processes**. They find each other through wrangler's local dev
registry, so the service bindings show `[connected]`.

**web and admin need the api process running.** They reach it only through the dev registry. If you start web
or admin on its own (for example `pnpm --filter @adm/web dev`), the binding shows `[not connected]` and every
`/api/*` request fails. Start everything with `pnpm dev`. If you need separate terminals, start the api
(`pnpm --filter @adm/api dev`) first. The mock-bank must be running for payments.

| Worker | URL | Notes |
|---|---|---|
| api | http://localhost:8787 | Local only. Deployed, it has no URL. Started with `--test-scheduled` |
| mock-bank | http://localhost:8788 | Bank UI. `VITE_MOCK_BANK_URL` in `apps/web/.env.development` points here |
| web | http://localhost:5173 | Applicant site. The api's dev `WEB_ORIGIN` and mock-bank's dev `WEBHOOK_URL` use this port |
| admin | http://localhost:5174 | Staff site. The api's dev `ADMIN_ORIGIN` |

Why four processes instead of one `wrangler dev -c … -c …`:

- api and mock-bank both use the all-zero dev `database_id`. Run in one process, they would share one local
  D1, including its `d1_migrations` table.
- If web and admin each ran their own copy of the api, they would have two separate local databases.

With separate processes, each Worker keeps its local state in its own `apps/<app>/.wrangler/state`. The api's
state there is the same database that `pnpm seed --local` writes to.

Local notes:

- **Turnstile:** `apps/web/.env.development` uses Cloudflare's always-pass test site key, and
  `.dev.vars.example` uses the matching always-pass secret.
- **OTP and other emails:** in deployed environments, read them in the admin dev inbox. Locally the admin pages
  need an Access JWT (see below), so read the inbox table directly:
  `pnpm --filter @adm/api exec wrangler d1 execute admission-dev --local --command "SELECT to_email, subject, body FROM dev_inbox ORDER BY created_at DESC LIMIT 5"`.
- **Admin locally:** the api accepts staff only with a Cloudflare Access JWT that verifies against the configured
  team's certs. There is deliberately no dev bypass, so http://localhost:5174 shows "ต้องเข้าสู่ระบบผ่าน
  Cloudflare Access ก่อน". The api tests cover staff flows with a per-run test key. Try the admin UI on staging.
- **Cron:** wrangler does not fire cron locally. Trigger one run with `curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"`.
- **Analytics Engine trends:** these need `CF_ACCOUNT_ID` + `CF_AE_TOKEN`. Locally they are empty, so the
  dashboard shows the "not configured" note and the error-rate alert is skipped.

Checks (the same as CI):

```sh
pnpm typecheck   # every package + scripts/
pnpm lint
pnpm test        # vitest; api/mock-bank/web/admin tests run inside workerd (@cloudflare/vitest-pool-workers)
pnpm build       # web + admin SPAs
```

## Cloudflare setup from zero

Do this once per environment (`staging`, then `production`). Run commands from the repo root after
`pnpm --filter @adm/api exec wrangler login`, or set `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`. In this table, `<env>` is
`staging` or `production`.

### 1. Resources

| What | Command | Where the result goes |
|---|---|---|
| api D1 | `pnpm --filter @adm/api exec wrangler d1 create admission-<env>` | `database_id` in `apps/api/wrangler.jsonc` → `env.<env>.d1_databases` |
| mock-bank D1 | `pnpm --filter @adm/mock-bank exec wrangler d1 create admission-bank-<env>` | `database_id` in `apps/mock-bank/wrangler.jsonc` → `env.<env>.d1_databases` |
| R2 bucket (private, no public access) | `pnpm --filter @adm/api exec wrangler r2 bucket create admission-files-<env>` | name already in config |
| KV namespace | `pnpm --filter @adm/api exec wrangler kv namespace create admission-cache-<env>` | `id` in `apps/api/wrangler.jsonc` → `env.<env>.kv_namespaces` |
| Queues (api) | `… wrangler queues create notifications-<env>` and `… wrangler queues create notifications-dlq-<env>` | names already in config |
| Queue (mock-bank) | `… wrangler queues create webhook-jobs-<env>` | name already in config |
| Analytics Engine dataset `admission_metrics_<env>` | none: created on the first write | name already in config (`AE_DATASET` too) |
| Rate-limit namespace (`OTP_RATE`, ids 1002/1003) | none | must be unique integers in the account |

### 2. Turnstile

Dashboard → Turnstile → Add widget. Set the hostname to `admission-web-<env>.<workers-subdomain>.workers.dev`
and the mode to Managed.

- **Site key** → GitHub environment variable `VITE_TURNSTILE_SITE_KEY`. It is public and built into the SPA.
- **Secret key** → `wrangler secret put TURNSTILE_SECRET` (see step 4).

### 3. Zero Trust: GitHub login and the Access app for admin

1. Zero Trust → Settings → Authentication → Login methods → Add **GitHub**. Create the GitHub OAuth app it asks
   for, with callback `https://<team>.cloudflareaccess.com/cdn-cgi/access/callback`. `<team>.cloudflareaccess.com`
   is `ACCESS_TEAM_DOMAIN`.
2. Zero Trust → Access → Applications → Add → **Self-hosted**:
   - domain: `admission-admin-<env>.<workers-subdomain>.workers.dev`
   - login method: GitHub only
   - policy: Allow → Include → Emails, listing the staff emails (the same addresses you pass to `seed.ts`)
3. Copy the application's **Application Audience (AUD) Tag** into `ACCESS_AUD`.
4. Create the Access application **before** the first admin deploy, so the admin Worker is never public. The
   api would still refuse every request without a valid JWT, but the SPA itself would be reachable.

The GitHub IdP sends the account's verified email. The `staff` table must contain that email in lowercase.

### 4. Secrets

Set secrets with wrangler once per environment. Their values never go into the repo or into GitHub.

Generate values with `openssl rand -base64 32` (`PII_KEY` must be exactly 32 bytes, base64) and
`openssl rand -hex 32` for the others.

| Worker | Secret | Value |
|---|---|---|
| api | `PII_KEY` | AES-256-GCM key for national ids (base64, 32 bytes). **Do not rotate after data exists.** |
| api | `HASH_PEPPER` | HMAC pepper for the national-id duplicate hash and OTP hashes |
| api | `WEBHOOK_SECRET` | shared HMAC secret with mock-bank (must equal mock-bank's `WEBHOOK_SECRET`) |
| api | `MOCK_BANK_API_KEY` | bearer key for the mock-bank charges API (must equal mock-bank's `API_KEY`) |
| api | `TURNSTILE_SECRET` | Turnstile widget secret (step 2) |
| api | `CF_AE_TOKEN` | API token with **Account → Account Analytics → Read**, for the Analytics Engine SQL API |
| mock-bank | `API_KEY` | the same value as the api's `MOCK_BANK_API_KEY` |
| mock-bank | `WEBHOOK_SECRET` | the same value as the api's `WEBHOOK_SECRET` |

```sh
cd apps/api
for s in PII_KEY HASH_PEPPER WEBHOOK_SECRET MOCK_BANK_API_KEY TURNSTILE_SECRET CF_AE_TOKEN; do
  pnpm exec wrangler secret put "$s" --env <env>
done
cd ../mock-bank
pnpm exec wrangler secret put API_KEY --env <env>
pnpm exec wrangler secret put WEBHOOK_SECRET --env <env>
```

web and admin have no secrets.

`wrangler secret put` on a Worker that does not exist yet creates an empty one. That is fine: the deploy
replaces it.

### 5. Fill in `wrangler.jsonc`

Replace every `<fill-in: …>` under `env.<env>`. `node scripts/check-env-config.ts <env>` lists what is left;
`deploy.yml` runs the same check and refuses to deploy while anything is left.

- `apps/api/wrangler.jsonc`:
  - `WEB_ORIGIN` / `ADMIN_ORIGIN`: `https://admission-{web,admin}-<env>.<workers-subdomain>.workers.dev`
  - `ALERT_EMAIL`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `CF_ACCOUNT_ID`
  - the D1 and KV ids
- `apps/mock-bank/wrangler.jsonc`:
  - `WEBHOOK_URL`: `https://admission-web-<env>.<workers-subdomain>.workers.dev/api/webhooks/mock-bank`
  - the D1 id

Worker names per environment are `admission-api-<env>`, `admission-mock-bank-<env>`, `admission-web-<env>` and
`admission-admin-<env>`.

### 6. GitHub

- **Repository secrets:**
  - `CLOUDFLARE_API_TOKEN`: create it in the Cloudflare dashboard. Start from the "Edit Cloudflare Workers"
    template and add **D1 → Edit** and **Queues → Edit** (queue consumers are registered on deploy). Check
    that the template still includes Workers Scripts, KV and R2 edit.
  - `CLOUDFLARE_ACCOUNT_ID`
- **Environments** `staging` and `production`, each with these variables:
  - `VITE_TURNSTILE_SITE_KEY`: that environment's Turnstile site key
  - `VITE_MOCK_BANK_URL`: `https://admission-mock-bank-<env>.<workers-subdomain>.workers.dev`
- On `production`, add **Required reviewers** and limit deployment branches to `main`.

`ci.yml` runs on every pull request and push: `pnpm install --frozen-lockfile`, typecheck, lint, test, and the
web/admin build. `deploy.yml` reruns those checks, then:

1. checks `wrangler.jsonc` for leftover placeholders
2. applies D1 migrations for both the api and mock-bank databases (`--remote --env <env>`)
3. deploys **api → mock-bank → web → admin**

A push to `main` deploys staging. Running the workflow manually from `main` deploys production, after approval.

### 7. First deploy, seed, verify

```sh
# deploy (or let deploy.yml do it) — same order as CI
pnpm --filter @adm/api       exec wrangler d1 migrations apply admission-<env> --remote --env <env>
pnpm --filter @adm/mock-bank exec wrangler d1 migrations apply admission-bank-<env> --remote --env <env>
pnpm --filter @adm/api       exec wrangler deploy --env <env>
pnpm --filter @adm/mock-bank exec wrangler deploy --env <env>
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

**Workers Logs.** Observability is enabled on every Worker. The api writes one JSON line per request:
`{requestId, method, route, status, ms, actorKind}`. `route` is the route pattern, and lines never contain an
email, name, national id, OTP or session id. Errors add `{requestId, level:"error", errorName, status}`.

- Every api response carries `x-request-id`, and every error body has `"requestId"`. When someone reports an
  error, search by that id: Dashboard → Workers & Pages → `admission-api-<env>` → Observability → Logs, then
  filter `requestId` = `<id>`. Cron and queue lines carry a `msg` field, for example `cron_job_failed`,
  `reconcile_failed` or `alert_email_failed`.
- Live tail: `pnpm --filter @adm/api exec wrangler tail --env <env> --format pretty --search <requestId>`

**Admin dashboard ("ภาพรวม").**

- Live figures from D1: applications by status, revenue by program, payments (including "ชำระซ้ำ (ต้องคืนเงิน)"),
  DLQ size, and open alerts as a red bar.
- Trends from the Analytics Engine SQL API: requests and 5xx per 5 minutes, p95 latency, and the funnel
  "ขอรหัส OTP → ส่งใบสมัคร → ชำระเงินสำเร็จ". AE data arrives a few minutes late and may be sampled; the page
  says so.

**Analytics Engine.** The dataset is `admission_metrics_<env>`:

- `index1` / `blob1` = event (`request`, `error`, `otp_requested`, `application_submitted`, `payment_*`,
  `webhook_rejected`, `queue_dead_letter`, `cron_run`, …)
- `blob2` = route, `blob3` = label, `blob4` = environment
- `double1` = ms, `double2` = HTTP status, `double3` = count

Ad-hoc query, for example rejected webhooks in the last hour:

```sh
curl -s "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $CF_AE_TOKEN" \
  --data "SELECT blob3 AS reason, SUM(_sample_interval) AS n FROM admission_metrics_staging WHERE index1 = 'webhook_rejected' AND timestamp > NOW() - INTERVAL '1' HOUR GROUP BY reason"
```

**Alerts.** The cron runs every minute and checks alerts when `minute % 5 === 0`:

| Kind | Fires when | Effect |
|---|---|---|
| `ERROR_RATE` | 5xx > 5 % of requests, with ≥ 20 requests in the last 5 min (AE) | `alerts` row + email `[ALERT] ERROR_RATE` to `ALERT_EMAIL` |
| `HEALTH_CHECK` | a D1 / KV / R2 probe fails | as above |
| `DEAD_LETTERS` | new rows in `dead_letters` (notification DLQ) | as above |

- At most one alert per kind is open at a time, and a condition that keeps firing re-alerts every 15 minutes.
  Cleared conditions resolve automatically.
- Payment anomalies (`UNMATCHED_PAYMENT`, `AMOUNT_MISMATCH`, `DUPLICATE_PAYMENT`) open alerts from the webhook
  and reconcile path. They show on the dashboard but are not emailed.
- Every environment sends email only to the **dev inbox**, so the alert email appears in the admin
  "กล่องจดหมายจำลอง". Filter by the `ALERT_EMAIL` address.

**Cloudflare Notifications.** Dashboard → Notifications → Add. Enable whatever this account's plan offers for
Workers and Access, and send it to the team's real email. Health Checks notifications need a Pro zone, which
this project does not have, so the cron `HEALTH_CHECK` alert covers that.

## Free plan limits and budgets

Numbers as published by Cloudflare at the time of writing. Check the current pricing pages before relying on them.

| Limit | Value | How the system stays inside it |
|---|---|---|
| Workers requests | 100,000 / day (account) | Cron is 1,440 runs/day per environment. A demo uses a few thousand requests |
| CPU per invocation | 10 ms | No bcrypt/scrypt: HMAC/SHA-256 only. Uploads are streamed with only the first bytes sniffed. QR images are drawn in the browser |
| Subrequests per invocation | 50 | Every cron run has a hard call budget, see below. Demo reset removes at most 10 R2 pages per click |
| Cron triggers | 5 per account | 1 per api environment (`* * * * *`) = 2 |
| D1 | 5 M rows read and 100 k rows written per day, 5 GB | Set-based batches in cron, with indexes on `payments(status, expires_at)` and others |
| KV | 100 k reads and 1 k writes per day | KV only caches the program list (60 s TTL, written on a miss) |
| Queues | free-plan daily operation allowance | Only emails (api) and webhooks (mock-bank) |
| Workers Logs | daily event cap, short retention | One line per request, no bodies |

**Cron call budget per run** (`apps/api/src/cron/index.ts`, `CRON_CALL_LIMIT = 45`, 5 spare under the limit of 50):

- payments: 30 (expire + reconcile `getCharge` + receipt resends + sibling cancels)
- rounds: 6 (`OPEN → REVIEW`, `ANNOUNCED → CLOSED` + set-based forfeit + emails)
- alerts: 9 (health probes + 1 AE SQL + D1 reads/writes + one email per alert kind), only every 5th minute

Total: 30 + 6 + 9 = **45**.
