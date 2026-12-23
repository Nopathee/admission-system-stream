import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import './helpers';
import { captureEnv, loginAs, postJson } from './auth-helpers';
import type { Env } from '../src/env';
import { autoAdvanceRounds } from '../src/cron/index';
import { all, dbWithBeforeFirstBatch, q, resetStaffData, seedApplication } from './staff-helpers';
import type { Json } from './staff-helpers';

const FUTURE = () => new Date(Date.now() + 24 * 60 * 60_000).toISOString();
const PAST = () => new Date(Date.now() - 60_000).toISOString();
const status = async (id: string) => (await q<{ status: string }>('SELECT status FROM applications WHERE id = ?', id))!.status;

async function setRound(phase: string, confirmDeadline: string): Promise<void> {
  await env.DB.prepare(`UPDATE rounds SET phase = ?, confirm_deadline = ? WHERE id = 'r1'`).bind(phase, confirmDeadline).run();
}

/** Logged-in applicant owning an application in r1 with the given status. */
async function ownedApp(e: Env, sent: Parameters<typeof loginAs>[1], appStatus = 'ADMITTED') {
  const { email, cookie } = await loginAs(e, sent);
  const applicantId = (await q<{ id: string }>('SELECT id FROM applicants WHERE email = ?', email))!.id;
  const seeded = await seedApplication(appStatus, { result: 'ADMIT' });
  await env.DB.prepare('UPDATE applications SET applicant_id = ? WHERE id = ?').bind(applicantId, seeded.appId).run();
  return { appId: seeded.appId, applicantId, cookie };
}

describe('POST /api/applications/:id/confirm | /forfeit', () => {
  beforeEach(async () => {
    await resetStaffData({ phase: 'OPEN' });
    await setRound('ANNOUNCED', FUTURE());
  });

  it('confirm → CONFIRMED (audited as the applicant, no email); confirming again → 409 from the state machine', async () => {
    const { env: e, sent } = captureEnv();
    const { appId, applicantId, cookie } = await ownedApp(e, sent);
    sent.length = 0;

    const res = await postJson(e, `/api/applications/${appId}/confirm`, {}, { cookie });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Json).status).toBe('CONFIRMED');
    expect(await status(appId)).toBe('CONFIRMED');
    expect(await all(`SELECT actor, action, before, after FROM audit_logs WHERE entity_id = ?`, appId)).toEqual([
      { actor: `applicant:${applicantId}`, action: 'CONFIRM', before: JSON.stringify({ status: 'ADMITTED' }), after: JSON.stringify({ status: 'CONFIRMED' }) },
    ]);
    expect(sent).toHaveLength(0);

    const again = await postJson(e, `/api/applications/${appId}/confirm`, {}, { cookie });
    expect(again.status).toBe(409);
    expect(((await again.json()) as Json).error.code).toBe('INVALID_TRANSITION');
    const forfeitAfter = await postJson(e, `/api/applications/${appId}/forfeit`, {}, { cookie });
    expect(forfeitAfter.status).toBe(409);
    expect(await status(appId)).toBe('CONFIRMED');
  });

  it('forfeit → FORFEITED (audited as the applicant)', async () => {
    const { env: e, sent } = captureEnv();
    const { appId, applicantId, cookie } = await ownedApp(e, sent);
    const res = await postJson(e, `/api/applications/${appId}/forfeit`, {}, { cookie });
    expect(res.status).toBe(200);
    expect(((await res.json()) as Json).status).toBe('FORFEITED');
    expect(await q(`SELECT actor FROM audit_logs WHERE action = 'FORFEIT' AND entity_id = ?`, appId)).toEqual({ actor: `applicant:${applicantId}` });
  });

  it('after confirm_deadline → 409 DEADLINE_PASSED for both, nothing changes', async () => {
    const { env: e, sent } = captureEnv();
    const { appId, cookie } = await ownedApp(e, sent);
    await setRound('ANNOUNCED', PAST());
    for (const action of ['confirm', 'forfeit']) {
      const res = await postJson(e, `/api/applications/${appId}/${action}`, {}, { cookie });
      expect(res.status, action).toBe(409);
      expect(((await res.json()) as Json).error.code, action).toBe('DEADLINE_PASSED');
    }
    expect(await status(appId)).toBe('ADMITTED');
    expect(await all(`SELECT 1 FROM audit_logs WHERE entity_id = ?`, appId)).toHaveLength(0);
  });

  it('round not ANNOUNCED (even before the deadline) → 409 DEADLINE_PASSED', async () => {
    const { env: e, sent } = captureEnv();
    const { appId, cookie } = await ownedApp(e, sent);
    for (const phase of ['REVIEW', 'CLOSED']) {
      await setRound(phase, FUTURE());
      const res = await postJson(e, `/api/applications/${appId}/confirm`, {}, { cookie });
      expect(res.status, phase).toBe(409);
      expect(((await res.json()) as Json).error.code, phase).toBe('DEADLINE_PASSED');
    }
    expect(await status(appId)).toBe('ADMITTED');
  });

  it('not ADMITTED (e.g. REJECTED) → 409 INVALID_TRANSITION', async () => {
    const { env: e, sent } = captureEnv();
    const { appId, cookie } = await ownedApp(e, sent, 'REJECTED');
    const res = await postJson(e, `/api/applications/${appId}/confirm`, {}, { cookie });
    expect(res.status).toBe(409);
    expect(((await res.json()) as Json).error.code).toBe('INVALID_TRANSITION');
  });

  it("another applicant's application → 404; no session → 401", async () => {
    const { env: e, sent } = captureEnv();
    const { appId } = await ownedApp(e, sent);
    const { cookie: other } = await loginAs(e, sent);
    for (const action of ['confirm', 'forfeit']) {
      expect((await postJson(e, `/api/applications/${appId}/${action}`, {}, { cookie: other })).status, action).toBe(404);
      expect((await postJson(e, `/api/applications/${appId}/${action}`, {})).status, action).toBe(401);
    }
    expect(await status(appId)).toBe('ADMITTED');
  });

  it('race: the deadline cron forfeits between the confirm check and its write → confirm 409, one winner', async () => {
    const { env: e, sent } = captureEnv();
    const { appId, cookie } = await ownedApp(e, sent);
    sent.length = 0;
    // The deadline is still ahead when the route checks it; the cron runs "after" it just before confirm's write.
    const afterDeadline = new Date(Date.now() + 2 * 24 * 60 * 60_000);
    const racing = {
      ...e,
      DB: dbWithBeforeFirstBatch(async () => {
        await autoAdvanceRounds(e, afterDeadline);
      }),
    } as Env;
    const res = await postJson(racing, `/api/applications/${appId}/confirm`, {}, { cookie });
    expect(res.status).toBe(409);
    expect(await status(appId)).toBe('FORFEITED');
    expect(await all(`SELECT actor, action FROM audit_logs WHERE entity_id = ?`, appId)).toEqual([{ actor: 'system', action: 'FORFEIT' }]);
    expect(sent.map((m) => m.subject)).toHaveLength(1);
  });

  it('race: confirm lands just before the deadline cron writes → stays CONFIRMED, not forfeited, not emailed', async () => {
    const { env: e, sent } = captureEnv();
    const { appId, cookie } = await ownedApp(e, sent);
    const other = await seedApplication('ADMITTED', { result: 'ADMIT' });
    sent.length = 0;
    const afterDeadline = new Date(Date.now() + 2 * 24 * 60 * 60_000);
    const racing = {
      ...e,
      DB: dbWithBeforeFirstBatch(async () => {
        const r = await postJson(e, `/api/applications/${appId}/confirm`, {}, { cookie });
        expect(r.status).toBe(200);
      }),
    } as Env;
    await autoAdvanceRounds(racing, afterDeadline);
    expect(await status(appId)).toBe('CONFIRMED');
    expect(await status(other.appId)).toBe('FORFEITED');
    expect(sent.map((m) => m.to)).toEqual([other.email]);
    expect((await q<{ phase: string }>(`SELECT phase FROM rounds WHERE id = 'r1'`))!.phase).toBe('CLOSED');
  });
});
