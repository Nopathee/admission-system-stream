CREATE TABLE charges (
  provider_ref     TEXT PRIMARY KEY,
  payment_ref      TEXT NOT NULL UNIQUE,
  application_code TEXT NOT NULL,
  amount_satang    INTEGER NOT NULL,
  expires_at       TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SUCCEEDED','FAILED')),
  qr_payload       TEXT NOT NULL,
  event_id         TEXT,
  event_type       TEXT,
  occurred_at      TEXT,
  created_at       TEXT NOT NULL
);
CREATE INDEX idx_charges_created ON charges (created_at DESC);
