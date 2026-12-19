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
  | 'email_enqueue_failed'
  | 'cron_run';

/**
 * One Analytics Engine data point. Layout (the dashboard's SQL relies on it):
 * index1 = event; blob1 = event, blob2 = route pattern, blob3 = label, blob4 = environment;
 * double1 = ms, double2 = HTTP status, double3 = count (default 1). Never put PII in route/label.
 */
export function metric(
  env: Pick<Env, 'METRICS' | 'ENVIRONMENT'>,
  event: MetricEvent,
  fields: { route?: string; status?: number; ms?: number; label?: string; count?: number } = {},
): void {
  try {
    env.METRICS.writeDataPoint({
      indexes: [event],
      blobs: [event, fields.route ?? '', fields.label ?? '', env.ENVIRONMENT],
      doubles: [fields.ms ?? 0, fields.status ?? 0, fields.count ?? 1],
    });
  } catch {
    // metrics must never break a request
  }
}
