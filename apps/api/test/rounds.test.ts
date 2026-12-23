import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import './helpers';
import { captureEnv } from './auth-helpers';
import type { Env } from '../src/env';
import { forfeitExpired } from '../src/services/rounds';
import { ADMIN_EMAIL, REVIEWER, all, q, resetStaffData, seedApplication, staffFetch } from './staff-helpers';
import type { Json } from './staff-helpers';

const phase = async (id = 'r1') => (await q<{ phase: string }>('SELECT phase FROM rounds WHERE id = ?', id))?.phase;
const status = async (id: string) => (await q<{ status: string }>('SELECT status FROM applications WHERE id = ?', id))!.status;

describe('rounds service + admin round/program routes', () => {
  beforeEach(() => resetStaffData({ phase: 'OPEN' }));

  it('advance returns 404 unless DEMO_MODE is exactly "true"', async () => {
    const { env: e } = captureEnv();
    for (const v of ['false', 'TRUE', '1', '']) {
      const off = { ...e, DEMO_MODE: v } as Env;
      expect((await staffFetch(off, ADMIN_EMAIL, 'POST', '/api/admin/rounds/r1/advance')).status, v).toBe(404);
      expect((await staffFetch(off, ADMIN_EMAIL, 'POST', '/api/admin/demo/reset')).status, v).toBe(404);
    }
    expect(await phase()).toBe('OPEN');
  });

  it('advance walks OPEN → REVIEW → ANNOUNCED (announce) → CLOSED (forfeits ADMITTED, ignoring deadline)', async () => {
    const { env: e, sent } = captureEnv();
    const admitted = await seedApplication('VERIFIED', { result: 'ADMIT' });
    const confirmedLater = await seedApplication('VERIFIED', { result: 'ADMIT' });

    let res = await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds/r1/advance');
    expect(res.status).toBe(200);
    expect(((await res.json()) as Json).phase).toBe('REVIEW');
    expect(await q(`SELECT actor, before, after FROM audit_logs WHERE action = 'ROUND_ADVANCED'`)).toEqual({
      actor: `staff:${ADMIN_EMAIL}`, before: JSON.stringify({ phase: 'OPEN' }), after: JSON.stringify({ phase: 'REVIEW' }),
    });

    res = await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds/r1/advance');
    expect(((await res.json()) as Json).phase).toBe('ANNOUNCED');
    expect(await status(admitted.appId)).toBe('ADMITTED');
    expect(sent.filter((m) => m.subject === 'ประกาศผลการสมัคร')).toHaveLength(2);

    await env.DB.prepare(`UPDATE applications SET status = 'CONFIRMED' WHERE id = ?`).bind(confirmedLater.appId).run();
    sent.length = 0;
    res = await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds/r1/advance');
    expect(((await res.json()) as Json).phase).toBe('CLOSED');
    expect(await status(admitted.appId)).toBe('FORFEITED');
    expect(await status(confirmedLater.appId)).toBe('CONFIRMED');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe(admitted.email);
    expect(sent[0]!.subject).toBe(`สละสิทธิ์อัตโนมัติ - ${admitted.code}`);
    expect(sent[0]!.text).toContain('กำหนด');

    expect((await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds/r1/advance')).status).toBe(409);
    expect((await staffFetch(e, REVIEWER, 'POST', '/api/admin/rounds/r1/advance')).status).toBe(403);
  });

  it('forfeitExpired: ADMITTED → FORFEITED via the state machine, audited with the given actor, emailed', async () => {
    await env.DB.prepare(`UPDATE rounds SET phase = 'ANNOUNCED'`).run();
    const { env: e, sent } = captureEnv();
    const a = await seedApplication('ADMITTED');
    const b = await seedApplication('ADMITTED');
    const c = await seedApplication('REJECTED');
    const other = await seedApplication('ADMITTED', { roundId: 'r-other' });
    const n = await forfeitExpired(e, 'r1', { kind: 'system' });
    expect(n).toBe(2);
    expect(await status(a.appId)).toBe('FORFEITED');
    expect(await status(b.appId)).toBe('FORFEITED');
    expect(await status(c.appId)).toBe('REJECTED');
    expect(await status(other.appId)).toBe('ADMITTED');
    const audits = await all(`SELECT actor, entity_id FROM audit_logs WHERE action = 'FORFEIT' ORDER BY entity_id`);
    expect(audits.map((x) => x.actor)).toEqual(['system', 'system']);
    expect(sent.map((m) => m.subject).sort()).toEqual([`สละสิทธิ์อัตโนมัติ - ${a.code}`, `สละสิทธิ์อัตโนมัติ - ${b.code}`].sort());
  });

  it('GET/POST/PATCH rounds: one non-CLOSED round at a time; validated dates; audited', async () => {
    const { env: e } = captureEnv();
    const list = (await (await staffFetch(e, ADMIN_EMAIL, 'GET', '/api/admin/rounds')).json()) as Json[];
    expect(list.map((r) => r.id)).toEqual(['r1']);

    const body = {
      name: 'รอบ 2', opensAt: '2027-01-01T00:00:00.000Z', closesAt: '2027-02-01T00:00:00.000Z',
      announceAt: '2027-03-01T00:00:00.000Z', confirmDeadline: '2027-04-01T00:00:00.000Z',
    };
    const conflict = await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds', body);
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as Json).error.code).toBe('ROUND_ALREADY_ACTIVE');

    await env.DB.prepare(`UPDATE rounds SET phase = 'CLOSED'`).run();
    expect((await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds', { ...body, closesAt: '2026-12-01T00:00:00.000Z' })).status).toBe(400);
    const created = await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/rounds', body);
    expect(created.status).toBe(201);
    const r = (await created.json()) as Json;
    expect(r).toMatchObject({ ...body, phase: 'OPEN' });
    expect(await q(`SELECT actor FROM audit_logs WHERE action = 'ROUND_CREATED' AND entity_id = ?`, r.id)).toEqual({ actor: `staff:${ADMIN_EMAIL}` });

    const patched = await staffFetch(e, ADMIN_EMAIL, 'PATCH', `/api/admin/rounds/${r.id}`, { name: 'รอบ 2 (แก้)', phase: 'CLOSED' });
    expect(patched.status).toBe(200);
    expect(await patched.json()).toMatchObject({ name: 'รอบ 2 (แก้)', phase: 'OPEN' });
    expect((await staffFetch(e, ADMIN_EMAIL, 'PATCH', `/api/admin/rounds/${r.id}`, { confirmDeadline: '2027-01-15T00:00:00.000Z' })).status).toBe(400);
    expect((await staffFetch(e, ADMIN_EMAIL, 'PATCH', `/api/admin/rounds/nope`, { name: 'x' })).status).toBe(404);
    expect(await q(`SELECT actor FROM audit_logs WHERE action = 'ROUND_UPDATED' AND entity_id = ?`, r.id)).toEqual({ actor: `staff:${ADMIN_EMAIL}` });
  });

  it('GET/POST/PATCH programs: includes inactive, invalidates the public cache, audited', async () => {
    const { env: e } = captureEnv();
    await env.CACHE.put('programs:active', '[]');
    const created = await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/programs', { faculty: 'วิศวกรรมศาสตร์', name: 'วิศวกรรมคอมพิวเตอร์', feeSatang: 80000, seats: 30 });
    expect(created.status).toBe(201);
    const p = (await created.json()) as Json;
    expect(p).toMatchObject({ faculty: 'วิศวกรรมศาสตร์', feeSatang: 80000, seats: 30, active: true });
    expect(await env.CACHE.get('programs:active')).toBeNull();

    expect((await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/programs', { faculty: 'f', name: 'n', feeSatang: 10.5, seats: 1 })).status).toBe(400);

    await env.CACHE.put('programs:active', '[]');
    const patched = await staffFetch(e, ADMIN_EMAIL, 'PATCH', `/api/admin/programs/${p.id}`, { active: false, seats: 40 });
    expect(await patched.json()).toMatchObject({ id: p.id, active: false, seats: 40 });
    expect(await env.CACHE.get('programs:active')).toBeNull();

    const list = (await (await staffFetch(e, ADMIN_EMAIL, 'GET', '/api/admin/programs')).json()) as Json[];
    expect(list.map((x) => x.id).sort()).toEqual(['prog-cs', p.id].sort());
    expect(await all(`SELECT action FROM audit_logs WHERE entity = 'program' AND entity_id = ? ORDER BY created_at`, p.id)).toEqual([
      { action: 'PROGRAM_CREATED' }, { action: 'PROGRAM_UPDATED' },
    ]);
  });

  it('demo reset wipes applicant data + R2 objects, keeps staff/programs, opens a fresh demo round', async () => {
    const { env: e } = captureEnv();
    const a = await seedApplication('UNDER_REVIEW');
    const key = `applications/${a.appId}/${crypto.randomUUID()}`;
    await env.FILES.put(key, new Uint8Array([1, 2, 3]));
    await env.FILES.put('keep/other-object', new Uint8Array([1]));
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO documents (id, application_id, kind, r2_key, mime, size, created_at) VALUES ('d1',?,'PHOTO',?,'image/png',3,?)`).bind(a.appId, key, now),
      env.DB.prepare(`INSERT INTO payments (id, ref, application_id, amount_satang, status, expires_at, created_at) VALUES ('p1','PREF1',?,50000,'PAID',?,?)`).bind(a.appId, now, now),
      env.DB.prepare(`INSERT INTO webhook_events (event_id, received_at, outcome) VALUES ('evt1',?,'OK')`).bind(now),
      env.DB.prepare(`INSERT INTO reviews (id, application_id, reviewer_email, action, created_at) VALUES ('rv1',?,'x','VERIFY',?)`).bind(a.appId, now),
      env.DB.prepare(`INSERT INTO otp_challenges (id, email, code_hash, expires_at) VALUES ('o1','x@y','h',?)`).bind(now),
      env.DB.prepare(`INSERT INTO sessions (id_hash, applicant_id, expires_at) VALUES ('s1',?,?)`).bind(a.applicantId, now),
      env.DB.prepare(`INSERT INTO dev_inbox (id, to_email, subject, body, created_at) VALUES ('m1','x@y','s','b',?)`).bind(now),
      env.DB.prepare(`INSERT INTO alerts (id, kind, message, created_at) VALUES ('al1','K','m',?)`).bind(now),
      env.DB.prepare(`INSERT INTO dead_letters (id, queue, payload, created_at) VALUES ('dl1','q','{}',?)`).bind(now),
      env.DB.prepare(`INSERT INTO rate_counters (key, window_start, count) VALUES ('otp:x', 0, 3)`),
    ]);

    const t0 = Date.now();
    const res = await staffFetch(e, ADMIN_EMAIL, 'POST', '/api/admin/demo/reset');
    expect(res.status).toBe(200);
    const out = (await res.json()) as Json;
    expect(out.filesDeleted).toBe(1);
    expect(out.filesRemaining).toBe(false);

    for (const t of ['applicants', 'applications', 'documents', 'payments', 'webhook_events', 'reviews', 'otp_challenges', 'sessions', 'dev_inbox', 'alerts', 'dead_letters', 'rate_counters']) {
      expect((await q(`SELECT COUNT(*) AS n FROM ${t}`))!.n, t).toBe(0);
    }
    expect((await env.FILES.list({ prefix: 'applications/' })).objects).toHaveLength(0);
    expect(await env.FILES.head('keep/other-object')).not.toBeNull();
    expect((await q(`SELECT COUNT(*) AS n FROM staff`))!.n).toBe(2);
    expect((await q(`SELECT COUNT(*) AS n FROM programs`))!.n).toBe(1);

    expect(await phase('r1')).toBe('CLOSED');
    const fresh = await q(`SELECT * FROM rounds WHERE phase != 'CLOSED'`);
    expect(fresh!.name).toBe('รอบทดสอบ (Demo)');
    expect(fresh!.phase).toBe('OPEN');
    const opens = Date.parse(fresh!.opens_at as string);
    expect(opens).toBeGreaterThanOrEqual(t0 - 1000);
    expect(opens).toBeLessThanOrEqual(Date.now() + 1000);
    expect(Date.parse(fresh!.closes_at as string) - opens).toBe(60 * 60_000);
    expect(Date.parse(fresh!.announce_at as string) - opens).toBe(60 * 60_000);
    expect(Date.parse(fresh!.confirm_deadline as string) - opens).toBe(24 * 60 * 60_000);
    expect(out.round.id).toBe(fresh!.id);
    expect(await q(`SELECT actor FROM audit_logs WHERE action = 'DEMO_RESET'`)).toEqual({ actor: `staff:${ADMIN_EMAIL}` });
  });

  it('GET audit?entityId= and GET inbox?to= are paged and filtered (admin only)', async () => {
    const { env: e } = captureEnv();
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO audit_logs (id, actor, action, entity, entity_id, created_at) VALUES ('a1','system','X','application','app-1',?)`).bind(new Date(now - 2000).toISOString()),
      env.DB.prepare(`INSERT INTO audit_logs (id, actor, action, entity, entity_id, created_at) VALUES ('a2','system','Y','application','app-1',?)`).bind(new Date(now - 1000).toISOString()),
      env.DB.prepare(`INSERT INTO audit_logs (id, actor, action, entity, entity_id, created_at) VALUES ('a3','system','Z','application','app-2',?)`).bind(new Date(now).toISOString()),
      env.DB.prepare(`INSERT INTO dev_inbox (id, to_email, subject, body, created_at) VALUES ('m1','a@x.com','s1','b',?)`).bind(new Date(now - 1000).toISOString()),
      env.DB.prepare(`INSERT INTO dev_inbox (id, to_email, subject, body, created_at) VALUES ('m2','b@x.com','s2','b',?)`).bind(new Date(now).toISOString()),
    ]);
    const audit = (await (await staffFetch(e, ADMIN_EMAIL, 'GET', '/api/admin/audit?entityId=app-1')).json()) as Json;
    expect(audit.items.map((x: Json) => x.action)).toEqual(['Y', 'X']);
    expect(audit.total).toBe(2);
    const all3 = (await (await staffFetch(e, ADMIN_EMAIL, 'GET', '/api/admin/audit?page=1')).json()) as Json;
    expect(all3.items).toHaveLength(3);
    expect((await (await staffFetch(e, ADMIN_EMAIL, 'GET', '/api/admin/audit?page=2')).json() as Json).items).toHaveLength(0);
    expect((await staffFetch(e, ADMIN_EMAIL, 'GET', '/api/admin/audit?page=0')).status).toBe(400);

    const inbox = (await (await staffFetch(e, ADMIN_EMAIL, 'GET', '/api/admin/inbox?to=A@x.com')).json()) as Json;
    expect(inbox.items).toEqual([expect.objectContaining({ to: 'a@x.com', subject: 's1', body: 'b' })]);
    expect(((await (await staffFetch(e, ADMIN_EMAIL, 'GET', '/api/admin/inbox')).json()) as Json).items.map((x: Json) => x.subject)).toEqual(['s2', 's1']);
    expect((await staffFetch(e, REVIEWER, 'GET', '/api/admin/audit')).status).toBe(403);
  });
});
