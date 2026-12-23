import { describe, it, expect, beforeEach } from 'vitest';
import { env } from 'cloudflare:test';
import './helpers';
import { siblingsOfPaid } from '../src/services/cancel-siblings';
import { resetPaymentData, seedApp, seedPayment } from './settle-helpers';

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe('siblingsOfPaid', () => {
  beforeEach(resetPaymentData);

  it('PENDING/EXPIRED, uncancelled, same application only; oldest first; by id or ref; limit', async () => {
    const { appId } = await seedApp('UNDER_REVIEW');
    const { appId: other } = await seedApp();
    const paid = await seedPayment(appId, { status: 'PAID', paidAt: ago(60_000), createdAt: ago(10 * 60_000) });
    const old = await seedPayment(appId, { status: 'EXPIRED', createdAt: ago(50 * 60_000) });
    const newer = await seedPayment(appId, { status: 'PENDING', createdAt: ago(5 * 60_000) });
    await seedPayment(appId, { status: 'EXPIRED', cancelledAt: ago(60_000) });
    await seedPayment(appId, { status: 'FAILED' });
    await seedPayment(appId, { status: 'DUPLICATE' });
    await seedPayment(other, { status: 'EXPIRED' });
    await env.DB.prepare('INSERT INTO payments (id, ref, application_id, amount_satang, status, expires_at, created_at) VALUES (?,?,?,?,?,?,?)')
      .bind(crypto.randomUUID(), 'PNOPROVIDER1', appId, 1, 'EXPIRED', ago(0), ago(0)).run();

    expect((await siblingsOfPaid(env.DB, { id: paid.id }, 10)).map((s) => s.id)).toEqual([old.id, newer.id]);
    expect((await siblingsOfPaid(env.DB, { ref: paid.ref }, 10)).map((s) => s.id)).toEqual([old.id, newer.id]);
    expect((await siblingsOfPaid(env.DB, { id: paid.id }, 1)).map((s) => s.id)).toEqual([old.id]);
  });

  it('nothing for a payment that is not PAID', async () => {
    const { appId } = await seedApp();
    const p = await seedPayment(appId, { status: 'EXPIRED' });
    await seedPayment(appId);
    expect(await siblingsOfPaid(env.DB, { id: p.id }, 10)).toEqual([]);
  });
});
