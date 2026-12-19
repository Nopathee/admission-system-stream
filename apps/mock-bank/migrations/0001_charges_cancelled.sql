-- Adds the CANCELLED status (api cancels unused QR charges once an application is paid).
-- SQLite cannot alter a CHECK constraint, so the table is rebuilt.
CREATE TABLE charges_new (
  provider_ref     TEXT PRIMARY KEY,
  payment_ref      TEXT NOT NULL UNIQUE,
  application_code TEXT NOT NULL,
  amount_satang    INTEGER NOT NULL,
  expires_at       TEXT NOT NULL,
  status           TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SUCCEEDED','FAILED','CANCELLED')),
  qr_payload       TEXT NOT NULL,
  event_id         TEXT,
  event_type       TEXT,
  occurred_at      TEXT,
  created_at       TEXT NOT NULL
);
INSERT INTO charges_new (provider_ref, payment_ref, application_code, amount_satang, expires_at, status, qr_payload, event_id, event_type, occurred_at, created_at)
  SELECT provider_ref, payment_ref, application_code, amount_satang, expires_at, status, qr_payload, event_id, event_type, occurred_at, created_at FROM charges;
DROP TABLE charges;
ALTER TABLE charges_new RENAME TO charges;
CREATE INDEX idx_charges_created ON charges (created_at DESC);
