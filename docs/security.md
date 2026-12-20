# Security: threat model and controls

Scope: the four Workers (`web`, `admin`, `api`, `mock-bank`) on `*.workers.dev`, their D1/R2/KV/Queues data,
and the CI/CD pipeline. Paths are relative to the repo root. Tests named here exercise each control.

## Assets and trust boundaries

**Assets:**

- applicant PII: name, national id, phone, email
- uploaded documents
- payment state, which must never lose real money
- application results
- staff powers: review, results, announce, demo reset
- secrets: `PII_KEY`, `HASH_PEPPER`, `WEBHOOK_SECRET`, `MOCK_BANK_API_KEY`, `TURNSTILE_SECRET`, `CF_AE_TOKEN`

**Boundaries:**

1. internet → `web`, which is public and forwards `/api/*` except `/api/admin/**`
2. internet → Cloudflare Access → `admin`
3. `web`/`admin` → `api`, over service bindings only. The api has no URL.
4. `mock-bank` → `web` → `api`, as a signed webhook
5. `api` → `mock-bank`, over a service binding with a bearer key
6. GitHub Actions → Cloudflare, with an API token stored in GitHub secrets

## STRIDE

| # | Threat | Control | Where in code |
|---|---|---|---|
| **S — Spoofing** | | | |
| S1 | Someone signs in as an applicant, or abuses OTP: brute force or bot floods | 6-digit OTP stored only as an HMAC hash. TTL 5 min. At most 5 wrong tries, counted with an atomic conditional `UPDATE … WHERE attempts < 5`. Turnstile is checked before an OTP is sent. A per-IP Rate Limiting binding stops bursts (60 s). D1 counters allow 5/h per email and 20/h per IP. The response is identical whether or not the email exists. | `apps/api/src/routes/auth.ts`, `apps/api/src/lib/turnstile.ts`, `apps/api/src/lib/rate-limit.ts`, `OTP_RATE` in `apps/api/wrangler.jsonc`, test `apps/api/test/auth.test.ts` |
| S2 | A stolen or forged session | Random token. Only its SHA-256 is stored, in `sessions`. 24 h expiry; logout deletes the row. Cookie `__Host-sid; HttpOnly; Secure; SameSite=Strict; Path=/`. | `apps/api/src/lib/session.ts`, `apps/api/src/middleware/applicant-auth.ts`, `apps/api/src/routes/auth.ts` |
| S3 | Someone poses as staff by sending a fake `Cf-Access-Jwt-Assertion`, or by reaching the api around Access | The api verifies the Access JWT itself with jose against `https://<team>/cdn-cgi/access/certs`: audience `ACCESS_AUD`, issuer the team domain, **algorithm pinned to RS256**. The role comes from the `staff` table (lowercased email), so a valid Access login without a staff row gets 403. The api has no public URL (`workers_dev: false`, `preview_urls: false`, no routes). The admin Worker sits entirely behind Access and has `preview_urls: false`. The web proxy deletes any client-supplied `cf-access-jwt-assertion`. | `apps/api/src/middleware/staff-auth.ts`, `apps/api/wrangler.jsonc`, `apps/admin/wrangler.jsonc`, `apps/web/worker/index.ts`, test `apps/api/test/staff-auth.test.ts` |
| S4 | A forged payment webhook | HMAC-SHA256 over `timestamp + "." + body` with `WEBHOOK_SECRET`, compared in constant time. Timestamp skew ≤ 300 s; anything else gets 401 `BAD_SIGNATURE` / `STALE_WEBHOOK` and the `webhook_rejected` metric. | `packages/shared/src/webhook.ts`, `apps/api/src/payments/mock-bank.ts`, `apps/api/src/routes/webhooks.ts`, tests `packages/shared/test/webhook.test.ts`, `apps/api/test/webhooks.test.ts` |
| S5 | Someone calls the mock-bank charge API directly | Bearer `API_KEY` on every method, compared as SHA-256 digests in constant time. Pay/replay buttons require a same-origin `Origin`. | `apps/mock-bank/src/index.ts`, test `apps/mock-bank/test/bank.test.ts` |
| **T — Tampering** | | | |
| T1 | CSRF on state-changing requests | Strict `Origin` check: the `WEB_ORIGIN` for applicant routes, `ADMIN_ORIGIN` for `/api/admin/*`. This adds to `SameSite=Strict`. | `apps/api/src/middleware/origin-check.ts` |
| T2 | A replayed or duplicated webhook pays or emails twice | `webhook_events.event_id` is unique, so a repeat returns `DUPLICATE_EVENT`. Settlement is idempotent: every write is guarded by status. A success that arrives after QR expiry is still accepted while the application is `PENDING_PAYMENT`. A second payment for an already-paid application becomes `DUPLICATE` with a `DUPLICATE_PAYMENT` alert, and the dashboard shows it as needing a refund. | `apps/api/src/routes/webhooks.ts`, `apps/api/src/services/settle.ts`, tests `apps/api/test/webhooks.test.ts`, `apps/api/test/payments.test.ts` |
| T3 | A webhook with the wrong amount or reference | Amount and ref are checked against the payment row. On a mismatch the system records an `AMOUNT_MISMATCH` alert and metric and changes no state. | `apps/api/src/services/settle.ts` |
| T4 | An applicant edits an application or swaps a file after submitting it | Edits and uploads are allowed only in `DRAFT`/`RETURNED`; otherwise 409 `NOT_EDITABLE`. Every status change goes through `transition()`, which checks role and current status. | `packages/shared/src/status.ts`, `apps/api/src/services/applications.ts`, `apps/api/src/routes/applications.ts`, `apps/api/src/routes/documents.ts`, test `apps/api/test/applications.test.ts` |
| T5 | Injection | Zod validates every body. All SQL uses bound parameters through Drizzle or `prepare().bind()`. The seed script validates emails and quotes SQL literals. | `packages/shared/src/schemas.ts`, `apps/api/src/lib/body.ts`, `scripts/seed-sql.ts`, test `apps/api/test/seed.test.ts` |
| T6 | A disguised file (an `.exe` renamed to `.pdf`) or an oversized upload | The type comes from magic bytes (JPEG/PNG/PDF) read from the first bytes of the stream. Nothing reaches R2 until the type is accepted. Size ≤ 5 MB (413). Objects are named `applications/{applicationId}/{uuid}` and the client filename is never used. | `apps/api/src/routes/documents.ts`, test `apps/api/test/documents.test.ts` |
| **R — Repudiation** | | | |
| R1 | Staff or a system action is denied later | `audit_logs` records actor, action, entity, before/after and time for every transition and every staff action, including demo reset and announce. Admins can read it in "บันทึกการใช้งาน". | `apps/api/src/lib/audit.ts`, `apps/api/src/services/applications.ts`, `apps/api/src/routes/admin/audit.ts`, `apps/admin/src/routes/Audit.tsx` |
| R2 | Staff viewing PII leaves no trace | Opening an application detail decrypts the national id and writes a `VIEW_PII` audit row. | `apps/api/src/routes/admin/applications.ts` |
| **I — Information disclosure** | | | |
| I1 | A database leak exposes national ids | AES-256-GCM with a random 12-byte IV; the key is in Workers Secrets (`PII_KEY`). Duplicate detection uses an HMAC (`HASH_PEPPER`) in `national_id_hash`. Applicants see the id masked. | `apps/api/src/lib/crypto.ts`, `apps/api/src/services/applications.ts`, `packages/shared/src/national-id.ts`, test `apps/api/test/crypto.test.ts` |
| I2 | An applicant reads someone else's application or files | Every applicant query is scoped to `applicant_id` from the session. Documents are served only through the api after an ownership or staff check, as `content-disposition: attachment`. | `apps/api/src/routes/applications.ts`, `apps/api/src/routes/documents.ts`, `apps/api/src/services/documents.ts`, test `apps/api/test/documents.test.ts` |
| I3 | Public reading of uploaded files | The R2 bucket is private: no public bucket and no r2.dev URL. Files are reachable only through the api. | `r2_buckets` in `apps/api/wrangler.jsonc`, README "Cloudflare setup from zero" |
| I4 | Applicants reaching admin endpoints through the public site | The web proxy fully percent-decodes the path (up to 4 passes; a malformed encoding gets 400), folds `\` to `/`, collapses `//`, `.` and `..`, lowercases, and returns 404 for `/api/admin/**`, including matrix-style `admin;x`. The admin proxy forwards only `/api/admin/**`. | `apps/web/worker/index.ts`, `apps/admin/worker/index.ts`, tests `apps/web/test/proxy.test.ts`, `apps/admin/test/proxy.test.ts` |
| I5 | XSS, clickjacking, MIME sniffing | Strict CSP on web (Turnstile origins only) and admin (`default-src 'self'`; `frame-ancestors 'none'`, `object-src 'none'`). Also HSTS, `X-Content-Type-Options: nosniff`, Referrer-Policy and `X-Frame-Options`. Static assets get the same headers through a generated `dist/_headers`. The api sets its own headers too. | `apps/web/worker/security-headers.ts`, `apps/admin/worker/security-headers.ts`, `apps/api/src/middleware/security-headers.ts`, test `apps/api/test/headers.test.ts` |
| I6 | PII in logs, metrics or dead letters | Request logs hold the route pattern, status, ms and actor kind only. Metrics never hold PII. Notification dead letters store only the subject, a masked recipient (`a***@gmail.com`) and the time, never the body, which may contain an OTP. | `apps/api/src/middleware/request-id.ts`, `apps/api/src/lib/metrics.ts`, `apps/api/src/lib/notify.ts`, test `apps/api/test/notify.test.ts` |
| I7 | Secrets in the repo | Secrets exist only in Workers Secrets and GitHub secrets. The repo has `.dev.vars.example` with dev-only values, and `.dev.vars` is gitignored. CI uses `permissions: contents: read` and `persist-credentials: false`. | `apps/api/.dev.vars.example`, `apps/mock-bank/.dev.vars.example`, `.gitignore`, `.github/workflows/*.yml` |
| **D — Denial of service** | | | |
| D1 | OTP, email or request floods | Turnstile plus burst and hourly limits (S1). Emails go through a queue with retries and a DLQ, and the DLQ size is on the dashboard and alerted. | `apps/api/src/routes/auth.ts`, `apps/api/src/lib/notify.ts`, `apps/api/src/cron/index.ts` |
| D2 | Hitting Free-plan CPU or subrequest limits | No password KDFs; streamed uploads; QR drawn in the browser. Each cron run has a hard call budget: 30 + 6 + 9 = 45 of the 50 allowed. Demo reset removes at most 10 R2 pages per click. | `apps/api/src/cron/index.ts`, `apps/api/src/routes/admin/demo.ts` |
| D3 | A lost webhook leaves an applicant stuck after paying | The cron reconciles PENDING payments, and EXPIRED ones up to 1 h old, through `getCharge`. The mock-bank retries delivery from its own queue with backoff. | `apps/api/src/cron/index.ts`, `apps/mock-bank/src/index.ts` |
| **E — Elevation of privilege** | | | |
| E1 | A reviewer performs admin actions | Role ranks are checked on each route: `staffAuth('admin')` guards rounds, programs, announce, demo, inbox and audit. Demo routes also require `DEMO_MODE === 'true'`. | `apps/api/src/middleware/staff-auth.ts`, `apps/api/src/routes/admin/index.ts`, `apps/api/src/routes/admin/common.ts`, test `apps/api/test/rounds.test.ts` |
| E2 | An applicant drives a transition reserved for staff or the system | `transition()` checks the actor kind for each event, for example `RETURN` is staff-only and `RESUBMIT` is applicant-only. | `packages/shared/src/status.ts`, test `packages/shared/test/status.test.ts` |
| E3 | Paying an old, unused QR after the application is already paid | When a payment succeeds, its sibling PENDING or EXPIRED charges are cancelled at the bank (mock-bank `POST /charges/:ref/cancel`), so a later pay attempt gets 409. The cron retries cancels that failed. | `apps/api/src/services/cancel-siblings.ts`, `apps/mock-bank/src/index.ts`, test `apps/api/test/cancel-siblings.test.ts` |
| E4 | The deploy pipeline as an attack path | Workflows have `contents: read` only. Production deploys need the `production` environment with required reviewers and run only from `main`. A placeholder check stops half-configured deploys. | `.github/workflows/deploy.yml`, `scripts/check-env-config.ts` |

## Preview URLs

`preview_urls: false` is set only on **admin** (Access covers the main workers.dev hostname, not version
preview hostnames) and **api** (no public URL at all). Preview URLs are left at the default (on) for:

- **web**: public by design. A preview URL exposes nothing beyond the main site. The api still enforces
  `WEB_ORIGIN` on mutations, so a preview origin cannot change data.
- **mock-bank**: its charge API needs the bearer `API_KEY`. The pay and replay buttons need a same-origin
  `Origin`, and it holds no real money or PII.

## Known residual risks (accepted for the demo)

- A new OTP request resets that email's attempt budget. The hourly per-email and per-IP limits bound this.
- A third party who knows an applicant's email can use up its OTP tries, which locks that applicant out until
  they request a new code. This is bounded by the same limits.
- The admin **dev inbox** shows full email bodies, including OTPs, to admins. This is by design, because every
  environment uses the simulated mailer. Only admins behind Access can open it.
- The mock-bank's HTML UI is a public simulator without a CSP. It handles no real money or PII.
- `PII_KEY` cannot be rotated in place: there is no re-encryption job. Rotating it means a demo reset.
- Analytics Engine data is sampled and arrives late. Alerting therefore also uses D1 (DLQ) and live health probes.
