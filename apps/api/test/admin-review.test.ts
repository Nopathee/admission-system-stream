import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import './helpers';
import { WEB, captureEnv, fetchApp, loginAs } from './auth-helpers';
import type { Env } from '../src/env';
import {
  ADMIN_EMAIL, NATIONAL_ID, REVIEWER, all, dbWithBeforeFirstBatch, q, resetStaffData, seedApplication, staffFetch,
} from './staff-helpers';
import { announceRound } from '../src/services/rounds';
import type { Json } from './staff-helpers';

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 1, 2, 3]);
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function applicantReq(e: Env, cookie: string, method: string, path: string, body?: unknown | Uint8Array) {
  const headers: Record<string, string> = { cookie, origin: WEB };
  let payload: BodyInit | undefined;
  if (body instanceof Uint8Array) {
    headers['content-type'] = 'application/octet-stream';
    headers['content-length'] = String(body.length);
    payload = body;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  return fetchApp(e, path, { method, headers, body: payload });
}

async function mine(e: Env, cookie: string): Promise<Json> {
  return (await (await applicantReq(e, cookie, 'GET', '/api/applications/mine')).json()) as Json;
}

describe('staff review API', () => {
  beforeEach(() => resetStaffData());

  it('list never includes the national id; detail decrypts it and audits VIEW_PII', async () => {
    const { env: e } = captureEnv();
    const a = await seedApplication('UNDER_REVIEW', { nationalId: NATIONAL_ID });
    await seedApplication('VERIFIED');

    const list = await staffFetch(e, REVIEWER, 'GET', '/api/admin/applications');
    expect(list.status).toBe(200);
    const text = await list.text();
    expect(text).not.toContain(NATIONAL_ID);
    expect(text).not.toMatch(/nationalId/i);
    const body = JSON.parse(text) as Json;
    expect(body.total).toBe(2);
    expect(body.items).toHaveLength(2);
    expect(await q(`SELECT 1 FROM audit_logs WHERE action = 'VIEW_PII'`)).toBeNull();

    const filtered = (await (await staffFetch(e, REVIEWER, 'GET', '/api/admin/applications?status=UNDER_REVIEW&programId=prog-cs')).json()) as Json;
    expect(filtered.items.map((x: Json) => x.id)).toEqual([a.appId]);
    expect(filtered.items[0]).toMatchObject({ code: a.code, status: 'UNDER_REVIEW', firstName: 'สมชาย', programId: 'prog-cs' });

    const det = await staffFetch(e, REVIEWER, 'GET', `/api/admin/applications/${a.appId}`);
    expect(det.status).toBe(200);
    const d = (await det.json()) as Json;
    expect(d.nationalId).toBe(NATIONAL_ID);
    expect(d.email).toBe(a.email);
    const audit = await q(`SELECT actor, entity_id FROM audit_logs WHERE action = 'VIEW_PII'`);
    expect(audit).toEqual({ actor: `staff:${REVIEWER}`, entity_id: a.appId });

    expect((await staffFetch(e, REVIEWER, 'GET', `/api/admin/applications/nope`)).status).toBe(404);
  });

  it('staff can download an applicant document (audited)', async () => {
    const { env: e } = captureEnv();
    const a = await seedApplication('UNDER_REVIEW');
    const key = `applications/${a.appId}/${crypto.randomUUID()}`;
    await env.FILES.put(key, PDF, { httpMetadata: { contentType: 'application/pdf' } });
    await env.DB.prepare(`INSERT INTO documents (id, application_id, kind, r2_key, mime, size, created_at) VALUES (?,?,?,?,?,?,?)`)
      .bind(crypto.randomUUID(), a.appId, 'TRANSCRIPT', key, 'application/pdf', PDF.length, new Date().toISOString())
      .run();
    const res = await staffFetch(e, REVIEWER, 'GET', `/api/admin/applications/${a.appId}/documents/TRANSCRIPT`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/pdf');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PDF);
    expect((await staffFetch(e, REVIEWER, 'GET', `/api/admin/applications/${a.appId}/documents/PHOTO`)).status).toBe(404);
    expect(await q(`SELECT actor FROM audit_logs WHERE action = 'VIEW_DOCUMENT' AND entity_id = ?`, a.appId)).toEqual({ actor: `staff:${REVIEWER}` });
  });

  it('staff document view is audited before R2 is opened (audit exists even if the object is gone)', async () => {
    const { env: e } = captureEnv();
    const a = await seedApplication('UNDER_REVIEW');
    await env.DB.prepare(`INSERT INTO documents (id, application_id, kind, r2_key, mime, size, created_at) VALUES (?,?,?,?,?,?,?)`)
      .bind(crypto.randomUUID(), a.appId, 'PHOTO', `applications/${a.appId}/missing`, 'image/png', 3, new Date().toISOString())
      .run();
    expect((await staffFetch(e, REVIEWER, 'GET', `/api/admin/applications/${a.appId}/documents/PHOTO`)).status).toBe(404);
    expect(await q(`SELECT actor FROM audit_logs WHERE action = 'VIEW_DOCUMENT' AND entity_id = ?`, a.appId)).toEqual({ actor: `staff:${REVIEWER}` });
  });

  it('review: a transition that loses a race writes no reviews row (same transaction)', async () => {
    const { env: base, sent } = captureEnv();
    const a = await seedApplication('UNDER_REVIEW');
    // Another reviewer returns it between our read and our write.
    const e = { ...base, DB: dbWithBeforeFirstBatch(async () => {
      await env.DB.prepare(`UPDATE applications SET status = 'RETURNED' WHERE id = ?`).bind(a.appId).run();
    }) } as Env;
    const res = await staffFetch(e, REVIEWER, 'POST', `/api/admin/applications/${a.appId}/review`, { action: 'RETURN', comment: 'x' });
    expect(res.status).toBe(409);
    expect(await q(`SELECT COUNT(*) AS n FROM reviews WHERE application_id = ?`, a.appId)).toEqual({ n: 0 });
    expect(await q(`SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'RETURN' AND entity_id = ?`, a.appId)).toEqual({ n: 0 });
    expect(sent).toHaveLength(0);
  });

  it('RETURN without comment → 400; VERIFY → VERIFIED with review row + audit', async () => {
    const { env: e, sent } = captureEnv();
    const a = await seedApplication('UNDER_REVIEW');
    const bad = await staffFetch(e, REVIEWER, 'POST', `/api/admin/applications/${a.appId}/review`, { action: 'RETURN', comment: '  ' });
    expect(bad.status).toBe(400);
    expect((await staffFetch(e, REVIEWER, 'POST', `/api/admin/applications/${a.appId}/review`, { action: 'RETURN' })).status).toBe(400);

    const ok = await staffFetch(e, REVIEWER, 'POST', `/api/admin/applications/${a.appId}/review`, { action: 'VERIFY' });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as Json).status).toBe('VERIFIED');
    expect(await q(`SELECT reviewer_email, action FROM reviews WHERE application_id = ?`, a.appId)).toEqual({ reviewer_email: REVIEWER, action: 'VERIFY' });
    expect(await q(`SELECT actor FROM audit_logs WHERE action = 'VERIFY' AND entity_id = ?`, a.appId)).toEqual({ actor: `staff:${REVIEWER}` });
    expect(sent).toHaveLength(0);
    // Reviewing again is an invalid transition.
    expect((await staffFetch(e, REVIEWER, 'POST', `/api/admin/applications/${a.appId}/review`, { action: 'VERIFY' })).status).toBe(409);
    expect(await q(`SELECT COUNT(*) AS n FROM reviews WHERE application_id = ?`, a.appId)).toEqual({ n: 1 });
  });

  it('RETURN → applicant sees returnComment + gets an email; resubmit → UNDER_REVIEW', async () => {
    await resetStaffData({ phase: 'OPEN' });
    const { env: e, sent } = captureEnv();
    const { cookie, email } = await loginAs(e, sent);
    const created = (await (await applicantReq(e, cookie, 'POST', '/api/applications', {
      firstName: 'a', lastName: 'b', nationalId: NATIONAL_ID, phone: '0812345678', programId: 'prog-cs',
    })).json()) as Json;
    const id = created.id as string;
    expect((await applicantReq(e, cookie, 'PUT', `/api/applications/${id}/documents/PHOTO`, PNG)).status).toBe(200);
    expect((await applicantReq(e, cookie, 'PUT', `/api/applications/${id}/documents/TRANSCRIPT`, PDF)).status).toBe(200);
    expect((await applicantReq(e, cookie, 'POST', `/api/applications/${id}/submit`)).status).toBe(200);
    // payment settled (Task 8) → under review; the round has closed for new applications
    await env.DB.prepare(`UPDATE applications SET status = 'UNDER_REVIEW' WHERE id = ?`).bind(id).run();
    await env.DB.prepare(`UPDATE rounds SET phase = 'REVIEW'`).run();

    sent.length = 0;
    const comment = 'รูปถ่ายไม่ชัด กรุณาอัปโหลดใหม่';
    const res = await staffFetch(e, REVIEWER, 'POST', `/api/admin/applications/${id}/review`, { action: 'RETURN', comment });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Json).status).toBe('RETURNED');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(email);
    expect(sent[0]!.subject).toBe(`ใบสมัคร ${created.code} ต้องแก้ไข`);
    expect(sent[0]!.text).toContain(comment);
    expect(sent[0]!.text).toContain('เข้าสู่ระบบ');

    const m = await mine(e, cookie);
    expect(m.status).toBe('RETURNED');
    expect(m.returnComment).toBe(comment);

    const resub = await applicantReq(e, cookie, 'POST', `/api/applications/${id}/submit`);
    expect(resub.status).toBe(200);
    expect(((await resub.json()) as Json).status).toBe('UNDER_REVIEW');
  });

  it('result: only VERIFIED in a REVIEW round → else 409; over seats → 200 overCapacity', async () => {
    await resetStaffData({ seats: 1 });
    const { env: e } = captureEnv();
    const u = await seedApplication('UNDER_REVIEW');
    const v1 = await seedApplication('VERIFIED');
    const v2 = await seedApplication('VERIFIED');

    const notVerified = await staffFetch(e, REVIEWER, 'PUT', `/api/admin/applications/${u.appId}/result`, { result: 'ADMIT' });
    expect(notVerified.status).toBe(409);
    expect((await staffFetch(e, REVIEWER, 'PUT', `/api/admin/applications/${v1.appId}/result`, { result: 'MAYBE' })).status).toBe(400);

    const r1 = await staffFetch(e, REVIEWER, 'PUT', `/api/admin/applications/${v1.appId}/result`, { result: 'ADMIT' });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ result: 'ADMIT', admittedCount: 1, seats: 1, overCapacity: false });
    const r2 = await staffFetch(e, REVIEWER, 'PUT', `/api/admin/applications/${v2.appId}/result`, { result: 'ADMIT' });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ result: 'ADMIT', admittedCount: 2, seats: 1, overCapacity: true });
    // changing back drops the count
    const r3 = await staffFetch(e, REVIEWER, 'PUT', `/api/admin/applications/${v2.appId}/result`, { result: 'REJECT' });
    expect(await r3.json()).toMatchObject({ result: 'REJECT', admittedCount: 1, overCapacity: false });
    const audit = await q(`SELECT actor, before, after FROM audit_logs WHERE action = 'SET_RESULT' AND entity_id = ? ORDER BY created_at DESC LIMIT 1`, v2.appId);
    expect(audit!.actor).toBe(`staff:${REVIEWER}`);
    expect(JSON.parse(audit!.before as string)).toEqual({ result: 'ADMIT' });
    expect(JSON.parse(audit!.after as string)).toEqual({ result: 'REJECT' });

    await env.DB.prepare(`UPDATE rounds SET phase = 'OPEN'`).run();
    expect((await staffFetch(e, REVIEWER, 'PUT', `/api/admin/applications/${v1.appId}/result`, { result: 'ADMIT' })).status).toBe(409);
  });

  it('/mine hides result before announce; announce sets ADMITTED/REJECTED, unverified → REJECTED, DRAFT untouched', async () => {
    const { env: e, sent } = captureEnv();
    const { cookie, email } = await loginAs(e, sent);
    const applicantId = (await q<{ id: string }>('SELECT id FROM applicants WHERE email = ?', email))!.id;
    await env.DB.prepare(
      `INSERT INTO applications (id, code, round_id, applicant_id, program_id, status, result, updated_at) VALUES ('mine1','APPMINE0001','r1',?,'prog-cs','VERIFIED','ADMIT',?)`,
    ).bind(applicantId, new Date().toISOString()).run();
    const verifiedReject = await seedApplication('VERIFIED', { result: 'REJECT' });
    const verifiedNoResult = await seedApplication('VERIFIED');
    const under = await seedApplication('UNDER_REVIEW');
    const returned = await seedApplication('RETURNED');
    const pending = await seedApplication('PENDING_PAYMENT');
    const draft = await seedApplication('DRAFT');

    const before = await mine(e, cookie);
    expect(before.status).toBe('VERIFIED');
    expect(before).not.toHaveProperty('result');

    sent.length = 0;
    const res = await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds/r1/announce');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ admitted: 1, rejected: 5, verifiedWithoutResult: 1 });

    const status = async (id: string) => (await q<{ status: string }>('SELECT status FROM applications WHERE id = ?', id))!.status;
    expect(await status('mine1')).toBe('ADMITTED');
    for (const a of [verifiedReject, verifiedNoResult, under, returned, pending]) expect(await status(a.appId)).toBe('REJECTED');
    expect(await status(draft.appId)).toBe('DRAFT');
    expect((await q('SELECT phase FROM rounds WHERE id = ?', 'r1'))!.phase).toBe('ANNOUNCED');

    const after = await mine(e, cookie);
    expect(after.status).toBe('ADMITTED');
    expect(after.result).toBe('ADMIT');

    // One email per announced applicant; never the result itself.
    expect(sent.map((m) => m.to).sort()).toEqual(
      [email, verifiedReject.email, verifiedNoResult.email, under.email, returned.email, pending.email].sort(),
    );
    for (const m of sent) {
      expect(m.subject).toBe('ประกาศผลการสมัคร');
      expect(m.text).toContain('เข้าสู่ระบบ');
      expect(m.text).not.toMatch(/ADMIT|REJECT|ผ่านการคัดเลือก|ไม่ผ่าน/);
    }
    const audits = await all(`SELECT action, actor FROM audit_logs WHERE entity = 'application' AND action LIKE 'ANNOUNCE_%'`);
    expect(audits).toHaveLength(6);
    expect(audits.every((a) => a.actor === `staff:${ADMIN_EMAIL}`)).toBe(true);
    expect(await q(`SELECT actor FROM audit_logs WHERE action = 'ROUND_ANNOUNCED' AND entity_id = 'r1'`)).toEqual({ actor: `staff:${ADMIN_EMAIL}` });

    // Announcing twice → 409, no more emails.
    sent.length = 0;
    expect((await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds/r1/announce')).status).toBe(409);
    expect(sent).toHaveLength(0);
  });

  it('announce sends emails via sendBatch in chunks of ≤ 100', async () => {
    const { env: base } = captureEnv();
    const batches: number[] = [];
    const queue = {
      async send() { batches.push(1); },
      async sendBatch(msgs: Iterable<unknown>) { batches.push([...msgs].length); },
    } as unknown as Queue<never>;
    const e = { ...base, NOTIFY_QUEUE: queue } as Env;
    // 205 applications seeded in one batch to keep the test fast.
    const now = new Date().toISOString();
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 205; i++) {
      const ap = `bulk-ap-${i}`;
      stmts.push(env.DB.prepare('INSERT INTO applicants (id, email, created_at) VALUES (?,?,?)').bind(ap, `bulk${i}@example.com`, now));
      stmts.push(env.DB.prepare(`INSERT INTO applications (id, code, round_id, applicant_id, program_id, status, updated_at) VALUES (?,?,'r1',?,'prog-cs','UNDER_REVIEW',?)`).bind(`bulk-${i}`, `APPBULK${i}`, ap, now));
    }
    await env.DB.batch(stmts);
    const res = await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds/r1/announce');
    expect(res.status).toBe(200);
    expect(batches).toEqual([100, 100, 5]);
    expect((await q(`SELECT COUNT(*) AS n FROM applications WHERE status = 'REJECTED'`))!.n).toBe(205);
  });

  it('announce still rejects an application whose status changed between the pre-check and the batch', async () => {
    const { env: base, sent } = captureEnv();
    const under = await seedApplication('UNDER_REVIEW');
    const late = await seedApplication('PENDING_PAYMENT');
    // Pre-check sees {UNDER_REVIEW, PENDING_PAYMENT}; a late webhook then moves `late` to PAID (unseen status).
    const e = { ...base, DB: dbWithBeforeFirstBatch(async () => {
      await env.DB.prepare(`UPDATE applications SET status = 'PAID' WHERE id = ?`).bind(late.appId).run();
    }) } as Env;
    const out = await announceRound(e, 'r1', { kind: 'staff', email: ADMIN_EMAIL, role: 'admin' });
    expect(out).toMatchObject({ admitted: 0, rejected: 2, verifiedWithoutResult: 0 });
    for (const id of [under.appId, late.appId]) {
      expect((await q('SELECT status FROM applications WHERE id = ?', id))!.status).toBe('REJECTED');
    }
    const audit = await q(`SELECT before FROM audit_logs WHERE action = 'ANNOUNCE_REJECT' AND entity_id = ?`, late.appId);
    expect(JSON.parse(audit!.before as string)).toEqual({ status: 'PAID' });
    expect(sent.map((m) => m.to).sort()).toEqual([under.email, late.email].sort());
  });

  it('announce outside REVIEW → 409', async () => {
    await resetStaffData({ phase: 'OPEN' });
    const { env: e } = captureEnv();
    const res = await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds/r1/announce');
    expect(res.status).toBe(409);
    expect((await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds/nope/announce')).status).toBe(404);
  });
});
