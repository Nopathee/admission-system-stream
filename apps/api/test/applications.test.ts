import { describe, it, expect, beforeEach } from 'vitest';
import { env, createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import './helpers';
import { app } from '../src/index';
import { captureEnv, fetchApp, loginAs, postJson, WEB } from './auth-helpers';
import type { Env } from '../src/env';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

const VALID_ID_A = '1101700230708';
const VALID_ID_B = '3100600123450';

function mkId(first12: string): string {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(first12[i]) * (13 - i);
  return first12 + String((11 - (sum % 11)) % 10);
}

const input = (over: Json = {}) => ({
  firstName: 'สมชาย',
  lastName: 'ใจดี',
  nationalId: VALID_ID_A,
  phone: '0812345678',
  programId: 'prog-cs',
  ...over,
});

async function resetData() {
  for (const t of ['documents', 'applications', 'audit_logs', 'rounds', 'programs', 'reviews', 'payments']) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  const keys = await env.FILES.list();
  for (const o of keys.objects) await env.FILES.delete(o.key);
  await env.CACHE.delete('programs:active');
  await env.DB.prepare(`INSERT INTO programs (id, faculty, name, fee_satang, seats, active) VALUES ('prog-cs','วิทยาศาสตร์','วิทยาการคอมพิวเตอร์',50000,100,1),('prog-off','วิทยาศาสตร์','ปิดรับ',50000,10,0)`).run();
  await setRound('OPEN');
}

export async function setRound(phase: string) {
  await env.DB.prepare('DELETE FROM rounds').run();
  await env.DB.prepare(
    `INSERT INTO rounds (id, name, opens_at, closes_at, announce_at, confirm_deadline, phase) VALUES ('r1','รอบ 1','2026-01-01T00:00:00Z','2026-02-01T00:00:00Z','2026-03-01T00:00:00Z','2026-04-01T00:00:00Z',?)`,
  ).bind(phase).run();
}

function req(e: Env, cookie: string, method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { cookie, origin: WEB, 'cf-connecting-ip': '1.1.1.1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return fetchApp(e, path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}

describe('applications', () => {
  beforeEach(resetData);

  it('GET /api/programs lists only active programs; /rounds/current returns the open round or null', async () => {
    const { env: e } = captureEnv();
    const p = (await (await fetchApp(e, '/api/programs')).json()) as Json[];
    expect(p.map((x) => x.id)).toEqual(['prog-cs']);
    const r = (await (await fetchApp(e, '/api/rounds/current')).json()) as Json;
    expect(r.id).toBe('r1');
    expect(r.phase).toBe('OPEN');
    await env.DB.prepare('DELETE FROM rounds').run();
    expect(await (await fetchApp(e, '/api/rounds/current')).json()).toBeNull();
  });

  it('GET /api/programs answers before the cache write finishes, and survives a failed one', async () => {
    const { env: e } = captureEnv();
    let finishPut!: () => void;
    const gate = new Promise<void>((r) => (finishPut = r));
    const withPut = (put: KVNamespace['put']): Env => ({
      ...e,
      CACHE: { get: (k: string) => env.CACHE.get(k), put } as unknown as KVNamespace,
    });
    const call = (en: Env, ctx: ExecutionContext) =>
      app.fetch(new Request('https://api.test/api/programs'), en, ctx);

    const ctx = createExecutionContext();
    const slow = withPut((async (k: string, v: string, o?: KVNamespacePutOptions) => {
      await gate;
      await env.CACHE.put(k, v, o);
    }) as KVNamespace['put']);
    const first = await Promise.race([
      Promise.resolve(call(slow, ctx)),
      new Promise<'blocked'>((r) => setTimeout(() => r('blocked'), 1000)),
    ]);
    finishPut();
    expect(first).not.toBe('blocked');
    expect((first as Response).status).toBe(200);
    await waitOnExecutionContext(ctx);
    expect(await env.CACHE.get('programs:active')).toContain('prog-cs');

    await env.CACHE.delete('programs:active');
    const ctx2 = createExecutionContext();
    const failing = withPut((async () => {
      throw new Error('kv down');
    }) as KVNamespace['put']);
    expect((await call(failing, ctx2)).status).toBe(200);
    await waitOnExecutionContext(ctx2);
  });

  it('create → 201 DRAFT, encrypted national id at rest, masked in response', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    const res = await req(e, cookie, 'POST', '/api/applications', input());
    expect(res.status).toBe(201);
    const body = (await res.json()) as Json;
    expect(body.status).toBe('DRAFT');
    expect(body.code).toMatch(/^APP[A-Z0-9]{8}$/);
    expect(body.nationalIdMasked).toBe('1-xxxx-xxxxx-xx-8');
    expect(body.fee).toBe(50000);
    expect(JSON.stringify(body)).not.toContain(VALID_ID_A);
    const row = await env.DB.prepare('SELECT national_id_enc, national_id_hash FROM applications WHERE id = ?').bind(body.id).first<Json>();
    expect(row!.national_id_enc).not.toContain(VALID_ID_A);
    expect(row!.national_id_enc).toBeTruthy();
    expect(row!.national_id_hash).toMatch(/^[0-9a-f]{64}$/);
    const mine = (await (await req(e, cookie, 'GET', '/api/applications/mine')).json()) as Json;
    expect(mine.id).toBe(body.id);
    expect(mine.documents).toEqual([]);
  });

  it('GET /mine → null when the applicant has no application; requires login', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    expect(await (await req(e, cookie, 'GET', '/api/applications/mine')).json()).toBeNull();
    expect((await fetchApp(e, '/api/applications/mine')).status).toBe(401);
  });

  it('invalid checksum → 400; inactive program → 400', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    expect((await req(e, cookie, 'POST', '/api/applications', input({ nationalId: '1101700230705' }))).status).toBe(400);
    expect((await req(e, cookie, 'POST', '/api/applications', input({ programId: 'prog-off' }))).status).toBe(400);
  });

  it('same national id, other applicant, same round → 409 DUPLICATE_NATIONAL_ID; same applicant twice → 409 ALREADY_APPLIED', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const b = await loginAs(e, sent);
    expect((await req(e, a.cookie, 'POST', '/api/applications', input())).status).toBe(201);
    const dup = await req(e, b.cookie, 'POST', '/api/applications', input());
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as Json).error.code).toBe('DUPLICATE_NATIONAL_ID');
    const again = await req(e, a.cookie, 'POST', '/api/applications', input({ nationalId: VALID_ID_B }));
    expect(again.status).toBe(409);
    expect(((await again.json()) as Json).error.code).toBe('ALREADY_APPLIED');
  });

  it('create when round is REVIEW or no round → 409 ROUND_CLOSED', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie } = await loginAs(e, sent);
    await setRound('REVIEW');
    const res = await req(e, cookie, 'POST', '/api/applications', input());
    expect(res.status).toBe(409);
    expect(((await res.json()) as Json).error.code).toBe('ROUND_CLOSED');
    await env.DB.prepare('DELETE FROM rounds').run();
    expect(((await (await req(e, cookie, 'POST', '/api/applications', input())).json()) as Json).error.code).toBe('ROUND_CLOSED');
  });

  it("another applicant's application → 404 on GET document / PATCH / submit", async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const b = await loginAs(e, sent);
    const id = ((await (await req(e, a.cookie, 'POST', '/api/applications', input())).json()) as Json).id;
    expect((await req(e, b.cookie, 'PATCH', `/api/applications/${id}`, { firstName: 'x' })).status).toBe(404);
    expect((await req(e, b.cookie, 'POST', `/api/applications/${id}/submit`)).status).toBe(404);
    expect((await req(e, b.cookie, 'GET', `/api/applications/${id}/documents/PHOTO`)).status).toBe(404);
  });

  it('PATCH updates fields; changing national id re-runs duplicate check', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const b = await loginAs(e, sent);
    const id = ((await (await req(e, a.cookie, 'POST', '/api/applications', input())).json()) as Json).id;
    await req(e, b.cookie, 'POST', '/api/applications', input({ nationalId: VALID_ID_B }));
    const ok = await req(e, a.cookie, 'PATCH', `/api/applications/${id}`, { firstName: 'สมหญิง' });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Json).firstName).toBe('สมหญิง');
    const dup = await req(e, a.cookie, 'PATCH', `/api/applications/${id}`, { nationalId: VALID_ID_B });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as Json).error.code).toBe('DUPLICATE_NATIONAL_ID');
    const newId = mkId('110170023071');
    const chg = await req(e, a.cookie, 'PATCH', `/api/applications/${id}`, { nationalId: newId });
    expect(chg.status).toBe(200);
    expect(((await chg.json()) as Json).nationalIdMasked).toBe(`1-xxxx-xxxxx-xx-${newId[12]}`);
    expect((await req(e, a.cookie, 'PATCH', `/api/applications/${id}`, { phone: 'abc' })).status).toBe(400);
  });

  it('submit without documents → 400 MISSING_DOCUMENTS; with documents → PENDING_PAYMENT + audit SUBMIT; then edits → 409 NOT_EDITABLE', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const app = (await (await req(e, a.cookie, 'POST', '/api/applications', input())).json()) as Json;
    const no = await req(e, a.cookie, 'POST', `/api/applications/${app.id}/submit`);
    expect(no.status).toBe(400);
    expect(((await no.json()) as Json).error.code).toBe('MISSING_DOCUMENTS');
    await env.DB.prepare(
      `INSERT INTO documents (id,application_id,kind,r2_key,mime,size,created_at) VALUES ('d1',?,'PHOTO','k1','image/png',10,'x'),('d2',?,'TRANSCRIPT','k2','application/pdf',10,'x')`,
    ).bind(app.id, app.id).run();
    const ok = await req(e, a.cookie, 'POST', `/api/applications/${app.id}/submit`);
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Json).status).toBe('PENDING_PAYMENT');
    const audit = await env.DB.prepare(`SELECT actor, action, entity_id FROM audit_logs WHERE action = 'SUBMIT'`).first<Json>();
    expect(audit!.entity_id).toBe(app.id);
    expect(audit!.actor).toMatch(/^applicant:/);
    const patch = await req(e, a.cookie, 'PATCH', `/api/applications/${app.id}`, { firstName: 'x' });
    expect(patch.status).toBe(409);
    expect(((await patch.json()) as Json).error.code).toBe('NOT_EDITABLE');
    expect((await req(e, a.cookie, 'POST', `/api/applications/${app.id}/submit`)).status).toBe(409);
  });

  it('first submit emits application_submitted (no PII in the data point); resubmit does not', async () => {
    const { env: base, sent } = captureEnv();
    const points: AnalyticsEngineDataPoint[] = [];
    const e: Env = { ...base, METRICS: { writeDataPoint: (p?: AnalyticsEngineDataPoint) => void points.push(p ?? {}) } };
    const a = await loginAs(e, sent);
    const app = (await (await req(e, a.cookie, 'POST', '/api/applications', input())).json()) as Json;
    await env.DB.prepare(
      `INSERT INTO documents (id,application_id,kind,r2_key,mime,size,created_at) VALUES ('d1',?,'PHOTO','k1','image/png',10,'x'),('d2',?,'TRANSCRIPT','k2','application/pdf',10,'x')`,
    ).bind(app.id, app.id).run();
    expect((await req(e, a.cookie, 'POST', `/api/applications/${app.id}/submit`)).status).toBe(200);
    const submitted = points.filter((p) => p.indexes?.[0] === 'application_submitted');
    expect(submitted).toHaveLength(1);
    const text = JSON.stringify(submitted);
    for (const pii of [VALID_ID_A, '0812345678', 'สมชาย', a.email, app.id]) expect(text).not.toContain(pii);

    await env.DB.prepare(`UPDATE applications SET status='RETURNED' WHERE id=?`).bind(app.id).run();
    expect((await req(e, a.cookie, 'POST', `/api/applications/${app.id}/submit`)).status).toBe(200);
    expect(points.filter((p) => p.indexes?.[0] === 'application_submitted')).toHaveLength(1);
  });

  it('submit in REVIEW phase: DRAFT → 409 ROUND_CLOSED; RETURNED → RESUBMIT allowed; result hidden until ANNOUNCED', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const app = (await (await req(e, a.cookie, 'POST', '/api/applications', input())).json()) as Json;
    await env.DB.prepare(
      `INSERT INTO documents (id,application_id,kind,r2_key,mime,size,created_at) VALUES ('d1',?,'PHOTO','k1','image/png',10,'x'),('d2',?,'TRANSCRIPT','k2','application/pdf',10,'x')`,
    ).bind(app.id, app.id).run();
    await setRound('REVIEW');
    const r = await req(e, a.cookie, 'POST', `/api/applications/${app.id}/submit`);
    expect(r.status).toBe(409);
    expect(((await r.json()) as Json).error.code).toBe('ROUND_CLOSED');
    await env.DB.prepare(`UPDATE applications SET status='RETURNED', result='ADMIT' WHERE id=?`).bind(app.id).run();
    await env.DB.prepare(`INSERT INTO reviews (id,application_id,reviewer_email,action,comment,created_at) VALUES ('rv1',?,'s@x.com','RETURN','รูปไม่ชัด','2026-01-02')`).bind(app.id).run();
    const view = (await (await req(e, a.cookie, 'GET', '/api/applications/mine')).json()) as Json;
    expect(view.returnComment).toBe('รูปไม่ชัด');
    expect(view.result).toBeUndefined();
    const re = await req(e, a.cookie, 'POST', `/api/applications/${app.id}/submit`);
    expect(re.status).toBe(200);
    expect(((await re.json()) as Json).status).toBe('UNDER_REVIEW');
    await setRound('ANNOUNCED');
    expect(((await (await req(e, a.cookie, 'GET', '/api/applications/mine')).json()) as Json).result).toBe('ADMIT');
  });

  it('origin check applies to mutating routes', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const res = await postJson(e, '/api/applications', input(), { cookie: a.cookie, origin: null });
    expect(res.status).toBe(403);
  });

  it('concurrent creates with the same national id → one 201, one 409 DUPLICATE_NATIONAL_ID', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const b = await loginAs(e, sent);
    const rs = await Promise.all([
      req(e, a.cookie, 'POST', '/api/applications', input()),
      req(e, b.cookie, 'POST', '/api/applications', input()),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    const lost = rs.find((r) => r.status === 409)!;
    expect(((await lost.json()) as Json).error.code).toBe('DUPLICATE_NATIONAL_ID');
  });

  it('concurrent creates by the same applicant → one 201, one 409 ALREADY_APPLIED', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const rs = await Promise.all([
      req(e, a.cookie, 'POST', '/api/applications', input()),
      req(e, a.cookie, 'POST', '/api/applications', input({ nationalId: VALID_ID_B })),
    ]);
    expect(rs.map((r) => r.status).sort()).toEqual([201, 409]);
    const lost = rs.find((r) => r.status === 409)!;
    expect(((await lost.json()) as Json).error.code).toBe('ALREADY_APPLIED');
  });

  it('PATCH programId while RETURNED → 409 PROGRAM_LOCKED and program unchanged; same programId is not a change', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    await env.DB.prepare(`INSERT INTO programs (id, faculty, name, fee_satang, seats, active) VALUES ('prog-cheap','f','ถูก',100,10,1)`).run();
    const app = (await (await req(e, a.cookie, 'POST', '/api/applications', input())).json()) as Json;
    await env.DB.prepare(`UPDATE applications SET status='RETURNED' WHERE id=?`).bind(app.id).run();
    const res = await req(e, a.cookie, 'PATCH', `/api/applications/${app.id}`, { programId: 'prog-cheap' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Json).error.code).toBe('PROGRAM_LOCKED');
    const row = await env.DB.prepare('SELECT program_id FROM applications WHERE id = ?').bind(app.id).first<Json>();
    expect(row!.program_id).toBe('prog-cs');
    // The web form sends the stored programId back with every save: that is not a change.
    const same = await req(e, a.cookie, 'PATCH', `/api/applications/${app.id}`, { programId: 'prog-cs', firstName: 'สมหญิง' });
    expect(same.status).toBe(200);
  });

  it('PATCH other fields while RETURNED → 200 + APPLICATION_UPDATED audit with changed field names only (no values)', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const app = (await (await req(e, a.cookie, 'POST', '/api/applications', input())).json()) as Json;
    await env.DB.prepare(`UPDATE applications SET status='RETURNED' WHERE id=?`).bind(app.id).run();
    const newId = mkId('110170023071');
    const res = await req(e, a.cookie, 'PATCH', `/api/applications/${app.id}`, {
      firstName: 'สมหญิง', lastName: 'ใจดี', phone: '0899999999', nationalId: newId, programId: 'prog-cs',
    });
    expect(res.status).toBe(200);
    const rows = await env.DB.prepare(`SELECT actor, action, entity, entity_id, before, after FROM audit_logs WHERE action = 'APPLICATION_UPDATED'`).all<Json>();
    expect(rows.results).toHaveLength(1);
    const audit = rows.results[0]!;
    expect(audit.actor).toMatch(/^applicant:/);
    expect(audit.entity).toBe('application');
    expect(audit.entity_id).toBe(app.id);
    expect(audit.before).toBeNull();
    // lastName and programId were sent with their stored values: not changed, not listed.
    expect(JSON.parse(audit.after)).toEqual({ fields: ['firstName', 'phone', 'nationalId'] });
    const text = JSON.stringify(audit);
    for (const pii of ['สมหญิง', 'ใจดี', '0899999999', newId, VALID_ID_A, '0812345678']) expect(text).not.toContain(pii);
  });

  it('PATCH programId while DRAFT is still allowed (and audited by field name)', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    await env.DB.prepare(`INSERT INTO programs (id, faculty, name, fee_satang, seats, active) VALUES ('prog-ee','f','ไฟฟ้า',70000,10,1)`).run();
    const app = (await (await req(e, a.cookie, 'POST', '/api/applications', input())).json()) as Json;
    const res = await req(e, a.cookie, 'PATCH', `/api/applications/${app.id}`, { programId: 'prog-ee' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Json;
    expect(body.program.id).toBe('prog-ee');
    expect(body.fee).toBe(70000);
    const audit = await env.DB.prepare(`SELECT after FROM audit_logs WHERE action = 'APPLICATION_UPDATED'`).first<Json>();
    expect(JSON.parse(audit!.after)).toEqual({ fields: ['programId'] });
  });

  it('GET /mine after the round is CLOSED → still returns the CONFIRMED application (latest round first)', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const app = (await (await req(e, a.cookie, 'POST', '/api/applications', input())).json()) as Json;
    await env.DB.prepare(`UPDATE applications SET status='CONFIRMED', result='ADMIT' WHERE id=?`).bind(app.id).run();
    await env.DB.prepare(`UPDATE rounds SET phase='CLOSED' WHERE id='r1'`).run();
    // An older closed round with another application of the same applicant must not win.
    await env.DB.prepare(
      `INSERT INTO rounds (id, name, opens_at, closes_at, announce_at, confirm_deadline, phase) VALUES ('r0','รอบ 0','2025-01-01T00:00:00Z','2025-02-01T00:00:00Z','2025-03-01T00:00:00Z','2025-04-01T00:00:00Z','CLOSED')`,
    ).run();
    const applicantId = (await env.DB.prepare('SELECT applicant_id FROM applications WHERE id = ?').bind(app.id).first<Json>())!.applicant_id;
    await env.DB.prepare(
      `INSERT INTO applications (id,code,round_id,applicant_id,program_id,status,updated_at) VALUES ('old','APPOLD00000','r0',?,'prog-cs','REJECTED','x')`,
    ).bind(applicantId).run();
    const res = await req(e, a.cookie, 'GET', '/api/applications/mine');
    expect(res.status).toBe(200);
    const mine = (await res.json()) as Json;
    expect(mine.id).toBe(app.id);
    expect(mine.status).toBe('CONFIRMED');
    expect(mine.result).toBe('ADMIT');
  });

  it('GET /mine with an active round but no application in it → falls back to the latest earlier application', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const app = (await (await req(e, a.cookie, 'POST', '/api/applications', input())).json()) as Json;
    await env.DB.prepare(`UPDATE applications SET status='CONFIRMED', result='ADMIT' WHERE id=?`).bind(app.id).run();
    await env.DB.prepare(`UPDATE rounds SET phase='CLOSED' WHERE id='r1'`).run();
    await env.DB.prepare(
      `INSERT INTO rounds (id, name, opens_at, closes_at, announce_at, confirm_deadline, phase) VALUES ('r2','รอบ 2','2027-01-01T00:00:00Z','2027-02-01T00:00:00Z','2027-03-01T00:00:00Z','2027-04-01T00:00:00Z','OPEN')`,
    ).run();
    const mine = (await (await req(e, a.cookie, 'GET', '/api/applications/mine')).json()) as Json;
    expect(mine.id).toBe(app.id);
    expect(mine.roundId).toBe('r1');
  });

  it('view.paid is true only when some payment of the application is PAID (not just the latest one)', async () => {
    const { env: e, sent } = captureEnv();
    const a = await loginAs(e, sent);
    const app = (await (await req(e, a.cookie, 'POST', '/api/applications', input())).json()) as Json;
    expect(app.paid).toBe(false);
    const pay = (id: string, status: string, createdAt: string) =>
      env.DB.prepare(
        `INSERT INTO payments (id, ref, application_id, amount_satang, status, provider_ref, qr_payload, expires_at, created_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      ).bind(id, `REF-${id}`, app.id, 50000, status, `PR-${id}`, 'qr', '2026-01-01T00:15:00Z', createdAt).run();
    await pay('p1', 'EXPIRED', '2026-01-01T00:00:00Z');
    expect(((await (await req(e, a.cookie, 'GET', '/api/applications/mine')).json()) as Json).paid).toBe(false);
    await pay('p2', 'PAID', '2026-01-01T00:01:00Z');
    await pay('p3', 'DUPLICATE', '2026-01-01T00:02:00Z'); // latest is not PAID, but the application was paid
    await env.DB.prepare(`UPDATE applications SET status='REJECTED' WHERE id=?`).bind(app.id).run();
    const mine = (await (await req(e, a.cookie, 'GET', '/api/applications/mine')).json()) as Json;
    expect(mine.latestPayment.status).toBe('DUPLICATE');
    expect(mine.paid).toBe(true);
  });

  it('uniqueViolationColumns classifies real D1 errors by column and ignores other constraint failures', async () => {
    const { uniqueViolationColumns } = await import('../src/lib/db-errors');
    const ins = (id: string, code: string, applicant: string, hash: string) =>
      env.DB.prepare(
        `INSERT INTO applications (id,code,round_id,applicant_id,program_id,status,national_id_hash,updated_at) VALUES (?,?,'r1',?,'prog-cs','DRAFT',?,'x')`,
      ).bind(id, code, applicant, hash).run();
    await ins('x1', 'APPAAAAAAAA', 'ap1', 'h1');
    const catchErr = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e);
    expect(uniqueViolationColumns(await catchErr(ins('x2', 'APPBBBBBBBB', 'ap2', 'h1')))).toContain('national_id_hash');
    expect(uniqueViolationColumns(await catchErr(ins('x3', 'APPCCCCCCCC', 'ap1', 'h3')))).toContain('applicant_id');
    expect(uniqueViolationColumns(await catchErr(ins('x4', 'APPAAAAAAAA', 'ap4', 'h4')))).toContain('applications.code');
    const notNull = await catchErr(env.DB.prepare(`INSERT INTO applications (id) VALUES ('x5')`).run());
    expect(notNull).toBeTruthy();
    expect(uniqueViolationColumns(notNull)).toBeNull();
    expect(uniqueViolationColumns(new Error('boom'))).toBeNull();
  });
});
