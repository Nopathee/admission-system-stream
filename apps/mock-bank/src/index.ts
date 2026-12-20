import { Hono } from 'hono';
import { buildBillPaymentPayload, parseBillPaymentPayload, signWebhook, type WebhookEvent } from '@adm/shared';
import type { ChargeRow, Env, WebhookJob } from './env';
import { renderIndex, renderPay } from './ui';
import { htmlSecurityHeaders } from './security-headers';

const app = new Hono<{ Bindings: Env }>();

// Every HTML page (the customer UI) gets the CSP and anti-framing headers.
app.use('*', async (c, next) => {
  await next();
  if ((c.res.headers.get('content-type') ?? '').startsWith('text/html')) {
    for (const [k, v] of Object.entries(await htmlSecurityHeaders())) c.res.headers.set(k, v);
  }
});

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
function randomAlnum(len: number): string {
  let out = '';
  while (out.length < len) {
    for (const b of crypto.getRandomValues(new Uint8Array(len))) {
      if (b < 252 && out.length < len) out += ALNUM[b % 36];
    }
  }
  return out;
}

const enc = new TextEncoder();
async function digest(v: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(v)));
}
/** Compares fixed-length SHA-256 digests so neither length nor content leaks via timing. */
async function secretMatches(given: string, expected: string | undefined): Promise<boolean> {
  if (!expected) return false;
  const [x, y] = await Promise.all([digest(given), digest(expected)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

const err = (message: string) => ({ error: message });

// ---- /charges API (bearer required) ----
// Every method (incl. HEAD/OPTIONS) needs the bearer; /charges/:ref/pay|replay have extra path segments so don't match.
app.use('/charges', bearer);
app.use('/charges/:providerRef', bearer);
// cancel is an api → bank call (not a UI action): bearer only, never the same-origin UI exemption.
app.use('/charges/:providerRef/cancel', bearer);

async function bearer(c: { req: { header(n: string): string | undefined }; env: Env; json: (b: unknown, s: 401) => Response }, next: () => Promise<void>) {
  const h = c.req.header('Authorization') ?? '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!(await secretMatches(token, c.env.API_KEY))) return c.json(err('unauthorized'), 401);
  await next();
}

app.post('/charges', async (c) => {
  let b: Record<string, unknown>;
  try {
    b = (await c.req.json()) as Record<string, unknown>;
  } catch {
    return c.json(err('invalid json'), 400);
  }
  const { paymentRef, applicationCode, amountSatang, expiresAt } = b;
  if (
    typeof paymentRef !== 'string' || !/^[A-Z0-9]{1,20}$/.test(paymentRef) ||
    typeof applicationCode !== 'string' || !/^[A-Z0-9]{1,20}$/.test(applicationCode) ||
    typeof amountSatang !== 'number' || !Number.isInteger(amountSatang) || amountSatang <= 0 ||
    typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))
  ) {
    return c.json(err('invalid body'), 400);
  }
  const existing = await c.env.DB.prepare('SELECT * FROM charges WHERE payment_ref = ?').bind(paymentRef).first<ChargeRow>();
  if (existing) return c.json({ providerRef: existing.provider_ref, qrPayload: existing.qr_payload }, 200);

  const qrPayload = buildBillPaymentPayload({ billerId: c.env.BILLER_ID, ref1: applicationCode, ref2: paymentRef, amountSatang });
  const providerRef = `MB${randomAlnum(16)}`;
  await c.env.DB.prepare(
    'INSERT OR IGNORE INTO charges (provider_ref, payment_ref, application_code, amount_satang, expires_at, qr_payload, created_at) VALUES (?,?,?,?,?,?,?)',
  ).bind(providerRef, paymentRef, applicationCode, amountSatang, expiresAt, qrPayload, new Date().toISOString()).run();
  // re-read: a concurrent create with the same paymentRef may have won
  const row = (await c.env.DB.prepare('SELECT * FROM charges WHERE payment_ref = ?').bind(paymentRef).first<ChargeRow>())!;
  return c.json({ providerRef: row.provider_ref, qrPayload: row.qr_payload }, row.provider_ref === providerRef ? 201 : 200);
});

app.get('/charges/:providerRef', async (c) => {
  const row = await c.env.DB.prepare('SELECT * FROM charges WHERE provider_ref = ?').bind(c.req.param('providerRef')).first<ChargeRow>();
  if (!row) return c.json(err('not found'), 404);
  return c.json({ providerRef: row.provider_ref, status: row.status, amountSatang: row.amount_satang });
});

/** PENDING → CANCELLED (atomic); already CANCELLED → 200 (idempotent); SUCCEEDED/FAILED → 409. */
app.post('/charges/:providerRef/cancel', async (c) => {
  const ref = c.req.param('providerRef');
  const won = await c.env.DB.prepare("UPDATE charges SET status = 'CANCELLED' WHERE provider_ref = ? AND status = 'PENDING' RETURNING status")
    .bind(ref)
    .first<{ status: string }>();
  if (won) return c.json({ providerRef: ref, status: 'CANCELLED' });
  const row = await c.env.DB.prepare('SELECT status FROM charges WHERE provider_ref = ?').bind(ref).first<{ status: string }>();
  if (!row) return c.json(err('not found'), 404);
  if (row.status === 'CANCELLED') return c.json({ providerRef: ref, status: 'CANCELLED' });
  return c.json(err('NOT_CANCELLABLE'), 409);
});

// ---- UI + UI-triggered actions (customer side: no bearer, same-origin only) ----
const sameOrigin = async (c: { req: { header(n: string): string | undefined; url: string }; json: (b: unknown, s: 403) => Response }, next: () => Promise<void>) => {
  if (c.req.header('Origin') !== new URL(c.req.url).origin) return c.json(err('forbidden'), 403);
  await next();
};
app.post('/charges/:providerRef/pay', sameOrigin);
app.post('/charges/:providerRef/replay', sameOrigin);

async function readField(c: { req: { header(n: string): string | undefined; json(): Promise<unknown>; parseBody(): Promise<Record<string, unknown>> } }, field: string): Promise<{ value: unknown; form: boolean }> {
  const form = !(c.req.header('Content-Type') ?? '').includes('application/json');
  try {
    const body = form ? await c.req.parseBody() : ((await c.req.json()) as Record<string, unknown>);
    return { value: body[field], form };
  } catch {
    return { value: undefined, form };
  }
}

app.post('/charges/:providerRef/pay', async (c) => {
  const { value, form } = await readField(c, 'outcome');
  if (value !== 'success' && value !== 'fail') return c.json(err('invalid outcome'), 400);
  const ref = c.req.param('providerRef');
  const event: WebhookEvent = { eventId: `EVT${randomAlnum(20)}`, type: value === 'success' ? 'charge.succeeded' : 'charge.failed', providerRef: ref, paymentRef: '', amountSatang: 0, occurredAt: new Date().toISOString() };
  // Atomic PENDING -> final transition; returns the row only if we won.
  const row = await c.env.DB.prepare(
    "UPDATE charges SET status = ?, event_id = ?, event_type = ?, occurred_at = ? WHERE provider_ref = ? AND status = 'PENDING' RETURNING *",
  ).bind(value === 'success' ? 'SUCCEEDED' : 'FAILED', event.eventId, event.type, event.occurredAt, ref).first<ChargeRow>();
  if (!row) {
    const cur = await c.env.DB.prepare('SELECT status FROM charges WHERE provider_ref = ?').bind(ref).first<{ status: string }>();
    if (!cur) return c.json(err('not found'), 404);
    return c.json(err(cur.status === 'CANCELLED' ? 'cancelled' : 'already resolved'), 409);
  }
  event.paymentRef = row.payment_ref;
  event.amountSatang = row.amount_satang;
  await c.env.WEBHOOK_JOBS.send({ event, badSignature: false });
  return form ? c.redirect('/', 303) : c.json({ providerRef: ref, status: row.status });
});

app.post('/charges/:providerRef/replay', async (c) => {
  const { value, form } = await readField(c, 'mode');
  if (value !== 'same' && value !== 'bad-signature') return c.json(err('invalid mode'), 400);
  const row = await c.env.DB.prepare('SELECT * FROM charges WHERE provider_ref = ?').bind(c.req.param('providerRef')).first<ChargeRow>();
  if (!row) return c.json(err('not found'), 404);
  if (!row.event_id || !row.event_type || !row.occurred_at) return c.json(err('no event to replay'), 409);
  const event: WebhookEvent = {
    eventId: row.event_id, type: row.event_type, providerRef: row.provider_ref, paymentRef: row.payment_ref,
    amountSatang: row.amount_satang, occurredAt: row.occurred_at,
  };
  await c.env.WEBHOOK_JOBS.send({ event, badSignature: value === 'bad-signature' });
  return form ? c.redirect('/', 303) : c.json({ queued: true });
});

app.get('/', async (c) => {
  const { results } = await c.env.DB.prepare('SELECT * FROM charges ORDER BY created_at DESC, rowid DESC LIMIT 200').all<ChargeRow>();
  return c.html(renderIndex(results, Date.now()));
});

app.get('/pay', async (c) => {
  const payload = (c.req.query('payload') ?? '').trim();
  if (!payload) return c.html(renderPay('', { kind: 'none' }, Date.now()));
  const parsed = parseBillPaymentPayload(payload);
  if (!parsed || parsed.billerId !== c.env.BILLER_ID) return c.html(renderPay(payload, { kind: 'invalid' }, Date.now()));
  const row = await c.env.DB.prepare('SELECT * FROM charges WHERE payment_ref = ? AND amount_satang = ?').bind(parsed.ref2, parsed.amountSatang).first<ChargeRow>();
  return c.html(renderPay(payload, row ? { kind: 'found', charge: row } : { kind: 'notfound' }, Date.now()));
});

app.notFound((c) => c.json(err('not found'), 404));

async function deliver(job: WebhookJob, env: Env): Promise<'done' | 'retry'> {
  const body = JSON.stringify(job.event);
  const ts = Math.floor(Date.now() / 1000);
  const signature = await signWebhook(job.badSignature ? `${env.WEBHOOK_SECRET}-wrong` : env.WEBHOOK_SECRET, ts, body);
  try {
    const res = await fetch(env.WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Timestamp': String(ts), 'X-Signature': signature, 'X-Event-Id': job.event.eventId },
      body,
    });
    // 4xx is a deliberate rejection (e.g. bad signature): retrying cannot help.
    return res.ok || (res.status >= 400 && res.status < 500) ? 'done' : 'retry';
  } catch {
    return 'retry';
  }
}

export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch<WebhookJob>, env: Env): Promise<void> {
    for (const msg of batch.messages) {
      if ((await deliver(msg.body, env)) === 'done') msg.ack();
      else msg.retry({ delaySeconds: 2 ** msg.attempts * 5 });
    }
  },
} satisfies ExportedHandler<Env, WebhookJob>;
