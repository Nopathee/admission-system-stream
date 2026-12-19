export type EmailMessage = { to: string; subject: string; text: string };

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  CACHE: KVNamespace;
  NOTIFY_QUEUE: Queue<EmailMessage>;
  METRICS: AnalyticsEngineDataset;
  OTP_RATE: RateLimit;
  MOCK_BANK: Fetcher;

  ENVIRONMENT: 'development' | 'test' | 'staging' | 'production';
  WEB_ORIGIN: string;
  ADMIN_ORIGIN: string;
  DEMO_MODE: 'true' | 'false';
  PROMPTPAY_BILLER_ID: string;
  PAYMENT_TTL_MINUTES: string;
  OTP_TTL_MINUTES: string;
  ALERT_EMAIL: string;
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  CF_ACCOUNT_ID: string;

  // secrets
  PII_KEY: string; // base64, 32 bytes
  HASH_PEPPER: string;
  WEBHOOK_SECRET: string;
  MOCK_BANK_API_KEY: string;
  TURNSTILE_SECRET: string;
  CF_AE_TOKEN: string;

  /** Test runner only (vitest bindings): JWKS JSON trusted instead of the team certs when ENVIRONMENT === 'test'. */
  ACCESS_TEST_JWKS?: string;
}

export type StaffRole = 'reviewer' | 'admin';

export type AppVariables = {
  requestId: string;
  actorKind: 'applicant' | 'staff' | 'system' | 'anonymous';
  /** Set by applicantAuth. */
  applicant: { id: string; email: string };
  /** Set by staffAuth. */
  staff: { email: string; role: StaffRole };
};

export type AppEnv = { Bindings: Env; Variables: AppVariables };
