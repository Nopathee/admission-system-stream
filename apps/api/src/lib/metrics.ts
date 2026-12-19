import type { Env } from '../env';

export type MetricEvent =
  | 'request'
  | 'error'
  | 'otp_requested'
  | 'otp_failed'
  | 'application_submitted'
  | 'payment_created'
  | 'payment_paid'
  | 'payment_expired'
  | 'payment_duplicate'
  | 'payment_failed'
  | 'payment_amount_mismatch'
  | 'webhook_rejected'
  | 'queue_dead_letter'
  | 'cron_run';

export function metric(
  env: Pick<Env, 'METRICS' | 'ENVIRONMENT'>,
  event: MetricEvent,
  fields: { route?: string; status?: number; ms?: number; label?: string } = {},
): void {
  try {
    env.METRICS.writeDataPoint({
      indexes: [event],
      blobs: [event, fields.route ?? '', fields.label ?? '', env.ENVIRONMENT],
      doubles: [fields.ms ?? 0, fields.status ?? 0],
    });
  } catch {
    // metrics must never break a request
  }
}
