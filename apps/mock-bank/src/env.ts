import type { WebhookEvent } from '@adm/shared';

/** Queue message: the event is generated once per pay action; replays reuse it. */
export type WebhookJob = { event: WebhookEvent; badSignature: boolean };

export type ChargeStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED';

export type ChargeRow = {
  provider_ref: string;
  payment_ref: string;
  application_code: string;
  amount_satang: number;
  expires_at: string;
  status: ChargeStatus;
  qr_payload: string;
  event_id: string | null;
  event_type: WebhookEvent['type'] | null;
  occurred_at: string | null;
  created_at: string;
};

export interface Env {
  DB: D1Database;
  WEBHOOK_JOBS: Queue<WebhookJob>;
  ENVIRONMENT: 'development' | 'test' | 'staging' | 'production';
  BILLER_ID: string;
  WEBHOOK_URL: string;
  // secrets
  API_KEY: string;
  WEBHOOK_SECRET: string;
}
