import { sql } from 'drizzle-orm';
import { sqliteTable, text, integer, unique, index, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const programs = sqliteTable('programs', {
  id: text('id').primaryKey(),
  faculty: text('faculty').notNull(),
  name: text('name').notNull(),
  feeSatang: integer('fee_satang').notNull(),
  seats: integer('seats').notNull(),
  active: integer('active', { mode: 'boolean' }).notNull().default(true),
});

export const rounds = sqliteTable('rounds', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  opensAt: text('opens_at').notNull(),
  closesAt: text('closes_at').notNull(),
  announceAt: text('announce_at').notNull(),
  confirmDeadline: text('confirm_deadline').notNull(),
  phase: text('phase').notNull(),
});

export const applicants = sqliteTable('applicants', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  createdAt: text('created_at').notNull(),
});

export const applications = sqliteTable(
  'applications',
  {
    id: text('id').primaryKey(),
    code: text('code').notNull().unique(),
    roundId: text('round_id').notNull(),
    applicantId: text('applicant_id').notNull(),
    programId: text('program_id').notNull(),
    status: text('status').notNull(),
    firstName: text('first_name'),
    lastName: text('last_name'),
    nationalIdEnc: text('national_id_enc'),
    nationalIdHash: text('national_id_hash'),
    phone: text('phone'),
    result: text('result', { enum: ['ADMIT', 'REJECT'] }),
    submittedAt: text('submitted_at'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    unique('applications_round_national_id_unq').on(t.roundId, t.nationalIdHash),
    unique('applications_round_applicant_unq').on(t.roundId, t.applicantId),
  ],
);

export const documents = sqliteTable(
  'documents',
  {
    id: text('id').primaryKey(),
    applicationId: text('application_id').notNull(),
    kind: text('kind', { enum: ['PHOTO', 'TRANSCRIPT'] }).notNull(),
    r2Key: text('r2_key').notNull(),
    mime: text('mime').notNull(),
    size: integer('size').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [unique('documents_app_kind_unq').on(t.applicationId, t.kind)],
);

export const payments = sqliteTable(
  'payments',
  {
  id: text('id').primaryKey(),
  ref: text('ref').notNull().unique(),
  applicationId: text('application_id').notNull(),
  amountSatang: integer('amount_satang').notNull(),
  status: text('status', { enum: ['PENDING', 'PAID', 'EXPIRED', 'FAILED', 'DUPLICATE'] }).notNull(),
  providerRef: text('provider_ref'),
  qrPayload: text('qr_payload'),
  expiresAt: text('expires_at').notNull(),
  paidAt: text('paid_at'),
  /** Set once the receipt email was enqueued; NULL on a PAID payment → cron re-sends. */
  receiptSentAt: text('receipt_sent_at'),
  /** Last time reconcile asked the gateway about this payment (throttles re-checks of EXPIRED ones). */
  lastCheckedAt: text('last_checked_at'),
  /** Set once the bank confirmed this charge is cancelled (an unused QR of an application paid by another payment). */
  cancelledAt: text('cancelled_at'),
  /** Last time the cron retried cancelling this (unused sibling) charge; throttles those retries only. */
  cancelAttemptedAt: text('cancel_attempted_at'),
  createdAt: text('created_at').notNull(),
},
  // At most one PENDING payment per application: guards double-click / concurrent creates.
  (t) => [
    uniqueIndex('payments_one_pending_per_app').on(t.applicationId).where(sql`${t.status} = 'PENDING'`),
    // Cron: expirePayments (status, expires_at) and reconcilePayments (status, created_at).
    index('payments_status_expires_at_idx').on(t.status, t.expiresAt),
    index('payments_status_created_at_idx').on(t.status, t.createdAt),
    // Sibling lookups (cancel unused QR charges of a paid application).
    index('payments_application_id_idx').on(t.applicationId),
  ],
);

export const webhookEvents = sqliteTable('webhook_events', {
  eventId: text('event_id').primaryKey(),
  receivedAt: text('received_at').notNull(),
  outcome: text('outcome').notNull(),
});

export const reviews = sqliteTable('reviews', {
  id: text('id').primaryKey(),
  applicationId: text('application_id').notNull(),
  reviewerEmail: text('reviewer_email').notNull(),
  action: text('action').notNull(),
  comment: text('comment'),
  createdAt: text('created_at').notNull(),
});

export const staff = sqliteTable('staff', {
  email: text('email').primaryKey(),
  role: text('role', { enum: ['reviewer', 'admin'] }).notNull(),
});

export const otpChallenges = sqliteTable(
  'otp_challenges',
  {
    id: text('id').primaryKey(),
    email: text('email').notNull(),
    codeHash: text('code_hash').notNull(),
    attempts: integer('attempts').notNull().default(0),
    expiresAt: text('expires_at').notNull(),
    consumedAt: text('consumed_at'),
  },
  (t) => [index('otp_challenges_email_idx').on(t.email)],
);

export const sessions = sqliteTable(
  'sessions',
  {
    idHash: text('id_hash').primaryKey(),
    applicantId: text('applicant_id').notNull(),
    expiresAt: text('expires_at').notNull(),
  },
  (t) => [index('sessions_expires_at_idx').on(t.expiresAt)],
);

export const rateCounters = sqliteTable('rate_counters', {
  key: text('key').primaryKey(),
  windowStart: integer('window_start').notNull(),
  count: integer('count').notNull(),
});

export const alerts = sqliteTable('alerts', {
  id: text('id').primaryKey(),
  kind: text('kind').notNull(),
  message: text('message').notNull(),
  createdAt: text('created_at').notNull(),
  resolvedAt: text('resolved_at'),
});

export const auditLogs = sqliteTable('audit_logs', {
  id: text('id').primaryKey(),
  actor: text('actor').notNull(),
  action: text('action').notNull(),
  entity: text('entity').notNull(),
  entityId: text('entity_id').notNull(),
  before: text('before'),
  after: text('after'),
  createdAt: text('created_at').notNull(),
});

export const devInbox = sqliteTable('dev_inbox', {
  id: text('id').primaryKey(),
  toEmail: text('to_email').notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  createdAt: text('created_at').notNull(),
});

export const deadLetters = sqliteTable('dead_letters', {
  id: text('id').primaryKey(),
  queue: text('queue').notNull(),
  payload: text('payload').notNull(),
  createdAt: text('created_at').notNull(),
});
