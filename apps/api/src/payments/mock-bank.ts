import { verifyWebhookSignature, webhookEventSchema } from '@adm/shared';
import type { WebhookEvent } from '@adm/shared';
import type { Env } from '../env';
import { ApiError } from '../lib/errors';
import type { ChargeInput, ChargeResult, ChargeStatus, PaymentGateway } from './gateway';

type GatewayEnv = Pick<Env, 'MOCK_BANK' | 'MOCK_BANK_API_KEY' | 'WEBHOOK_SECRET'>;

export class MockBankGateway implements PaymentGateway {
  constructor(private readonly env: GatewayEnv) {}

  /** Sends an authenticated request; returns the status and parsed JSON body. Network/JSON errors → 502. */
  private async send(path: string, init: RequestInit = {}): Promise<{ status: number; body: unknown }> {
    let res: Response;
    try {
      res = await this.env.MOCK_BANK.fetch(
        new Request(`https://mock-bank${path}`, {
          ...init,
          headers: { ...(init.headers as Record<string, string>), authorization: `Bearer ${this.env.MOCK_BANK_API_KEY}` },
        }),
      );
    } catch {
      throw new ApiError(502, 'GATEWAY_ERROR');
    }
    try {
      return { status: res.status, body: await res.json() };
    } catch {
      throw new ApiError(502, 'GATEWAY_ERROR');
    }
  }

  private async call(path: string, init: RequestInit = {}): Promise<unknown> {
    const { status, body } = await this.send(path, init);
    if (status < 200 || status > 299) throw new ApiError(502, 'GATEWAY_ERROR');
    return body;
  }

  async createCharge(i: ChargeInput): Promise<ChargeResult> {
    const b = (await this.call('/charges', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(i),
    })) as Partial<ChargeResult> | null;
    if (!b || typeof b.providerRef !== 'string' || typeof b.qrPayload !== 'string') throw new ApiError(502, 'GATEWAY_ERROR');
    return { providerRef: b.providerRef, qrPayload: b.qrPayload };
  }

  async getCharge(providerRef: string): Promise<ChargeStatus> {
    const b = (await this.call(`/charges/${encodeURIComponent(providerRef)}`)) as Partial<ChargeStatus> | null;
    if (
      !b ||
      (b.status !== 'PENDING' && b.status !== 'SUCCEEDED' && b.status !== 'FAILED' && b.status !== 'CANCELLED') ||
      typeof b.amountSatang !== 'number'
    ) {
      throw new ApiError(502, 'GATEWAY_ERROR');
    }
    return { status: b.status, amountSatang: b.amountSatang };
  }

  async cancelCharge(providerRef: string): Promise<'CANCELLED' | 'NOT_CANCELLABLE'> {
    const { status, body } = await this.send(`/charges/${encodeURIComponent(providerRef)}/cancel`, { method: 'POST' });
    const b = body as { status?: unknown; error?: unknown } | null;
    if (status === 200 && b?.status === 'CANCELLED') return 'CANCELLED';
    if (status === 409 && b?.error === 'NOT_CANCELLABLE') return 'NOT_CANCELLABLE';
    throw new ApiError(502, 'GATEWAY_ERROR');
  }

  async verifyWebhook(req: Request): Promise<WebhookEvent> {
    const body = await req.text();
    const ts = Number(req.headers.get('X-Timestamp'));
    const sig = req.headers.get('X-Signature') ?? '';
    const r = await verifyWebhookSignature(this.env.WEBHOOK_SECRET, ts, body, sig, Math.floor(Date.now() / 1000));
    if (r === 'BAD_SIGNATURE') throw new ApiError(401, 'BAD_SIGNATURE');
    if (r === 'STALE') throw new ApiError(401, 'STALE_WEBHOOK');
    let raw: unknown;
    try {
      raw = JSON.parse(body);
    } catch {
      throw new ApiError(400, 'BAD_REQUEST', 'Malformed JSON');
    }
    const parsed = webhookEventSchema.safeParse(raw);
    if (!parsed.success) throw new ApiError(400, 'VALIDATION_FAILED');
    return parsed.data;
  }
}
