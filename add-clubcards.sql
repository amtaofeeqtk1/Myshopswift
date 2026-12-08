-- Clubcard schema. The server applies this automatically on start-up (clubcard.js
-- ensureSchema); this file is for operators who prefer to run it by hand.
-- It is idempotent. IMPORTANT: the user_id type below must match users.id in your
-- database — check with:
--   SELECT data_type FROM information_schema.columns WHERE table_name='users' AND column_name='id';
-- Use `uuid` if it says uuid, otherwise `text`. (The server detects this itself.)

CREATE TABLE IF NOT EXISTS clubcards (
  id uuid PRIMARY KEY,
  user_id text NOT NULL UNIQUE REFERENCES users(id),
  membership_number text NOT NULL UNIQUE,
  qr_token text NOT NULL UNIQUE,
  qr_version integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  status_reason text,
  suspended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS clubcards_status_idx ON clubcards (status);
CREATE INDEX IF NOT EXISTS clubcards_created_idx ON clubcards (created_at DESC);

CREATE TABLE IF NOT EXISTS clubcard_audit_log (
  id uuid PRIMARY KEY,
  user_id text,
  clubcard_id uuid,
  action text NOT NULL,
  actor text NOT NULL,
  points integer,
  reason text,
  ref_transaction_id text,
  ip text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS clubcard_audit_user_idx ON clubcard_audit_log (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS clubcard_audit_created_idx ON clubcard_audit_log (created_at DESC);

-- Database-level backstop for "never credit the same purchase twice".
-- Fails harmlessly (and the server logs it) if old duplicate rows exist.
CREATE UNIQUE INDEX IF NOT EXISTS rewards_transactions_type_ref_uniq
  ON rewards_transactions (type, ref_id) WHERE ref_id IS NOT NULL;
