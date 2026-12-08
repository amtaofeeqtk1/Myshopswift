-- MyShopSwift: per-order rewards guard + payment confirmations.
--
-- OPTIONAL to run by hand: the server creates both tables itself the first time
-- it needs them (CREATE TABLE IF NOT EXISTS, exactly as below). This file exists
-- so the change is visible and can be applied ahead of a deploy if you prefer.
--
-- Purely additive: two NEW tables, no changes to any existing table, no data
-- moved, deleted or rewritten. Safe to run more than once.

-- One row per order whose rewards have been looked at. state:
--   'new'      not processed yet            'active'   delivered, points awarded, order counted once
--   'reversed' moved away from delivered, awards reversed in the ledger
-- Orders that were delivered BEFORE this table existed get their row the first
-- time they are touched again, with the state worked out from the rewards ledger.
CREATE TABLE IF NOT EXISTS rewards_order_processing (
  order_id    TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL,
  state       TEXT NOT NULL,
  counted     BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The server's own record that Stripe verifiably took an order's card payment
-- (written by the signed webhook, the customer's return page, or the admin
-- delivery check) and which Stripe session paid it.
CREATE TABLE IF NOT EXISTS order_payment_confirmations (
  order_id          TEXT PRIMARY KEY,
  source            TEXT NOT NULL,
  stripe_session_id TEXT,
  confirmed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
