import type { WebhookEvent } from '@adm/shared';
import type { Env } from '../env';
import { MockBankGateway } from './mock-bank';

export type ChargeInput = { paymentRef: string; applicationCode: string; amountSatang: number; expiresAt: string };
export type ChargeResult = { providerRef: string; qrPayload: string };
export type ChargeStatus = { status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED'; amountSatang: number };

export interface PaymentGateway {
  createCharge(i: ChargeInput): Promise<ChargeResult>;
  getCharge(providerRef: string): Promise<ChargeStatus>;
  /**
   * Cancels an unpaid charge so its QR can no longer be paid. 'CANCELLED' also when it already was;
   * 'NOT_CANCELLABLE' when it already succeeded or failed. Any other failure: ApiError(502,'GATEWAY_ERROR').
   */
  cancelCharge(providerRef: string): Promise<'CANCELLED' | 'NOT_CANCELLABLE'>;
  /** Throws ApiError(401,'BAD_SIGNATURE' | 'STALE_WEBHOOK') or ApiError(400) on a malformed body. */
  verifyWebhook(req: Request): Promise<WebhookEvent>;
}

export function getGateway(env: Env): PaymentGateway {
  return new MockBankGateway(env);
}
