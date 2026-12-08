-- MyShopSwift newsletter marketing. Safe to run more than once.
-- The same idempotent schema setup is also performed at server startup.

CREATE TABLE IF NOT EXISTS newsletter_subscribers (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','unsubscribed','suppressed')),
  source TEXT NOT NULL,
  consent_at TIMESTAMPTZ NOT NULL,
  consent_version TEXT NOT NULL,
  first_order_coupon_code TEXT UNIQUE,
  coupon_redeemed_order_id TEXT,
  coupon_email_sent_at TIMESTAMPTZ,
  coupon_email_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS newsletter_consent_events (
  id BIGSERIAL PRIMARY KEY,
  subscriber_id UUID NOT NULL REFERENCES newsletter_subscribers(id),
  action TEXT NOT NULL CHECK (action IN ('subscribed','unsubscribed','suppressed')),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source TEXT NOT NULL,
  consent_version TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS newsletter_suppressions (
  email TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS newsletter_campaigns (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  subject TEXT NOT NULL,
  heading TEXT NOT NULL,
  message_markdown TEXT NOT NULL,
  banner_url TEXT NOT NULL DEFAULT '',
  cta_label TEXT NOT NULL DEFAULT '',
  cta_url TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','queued','sending','sent','partial','failed')),
  recipient_count INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS newsletter_campaign_recipients (
  id UUID PRIMARY KEY,
  campaign_id UUID NOT NULL REFERENCES newsletter_campaigns(id),
  subscriber_id UUID NOT NULL REFERENCES newsletter_subscribers(id),
  email_snapshot TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','sending','sent','failed','suppressed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  error_code TEXT,
  smtp_accepted_at TIMESTAMPTZ,
  delivery_status TEXT NOT NULL DEFAULT 'unknown' CHECK (delivery_status IN ('unknown','accepted','delivered','bounced','complaint')),
  provider_message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (campaign_id, subscriber_id)
);

CREATE TABLE IF NOT EXISTS newsletter_unsubscribe_tokens (
  token_hash TEXT PRIMARY KEY,
  subscriber_id UUID NOT NULL REFERENCES newsletter_subscribers(id),
  campaign_id UUID REFERENCES newsletter_campaigns(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS newsletter_subscribers_status_email_idx ON newsletter_subscribers(status,email);
CREATE INDEX IF NOT EXISTS newsletter_campaigns_status_created_idx ON newsletter_campaigns(status,created_at);
CREATE INDEX IF NOT EXISTS newsletter_recipients_campaign_status_idx ON newsletter_campaign_recipients(campaign_id,status,retry_at);

ALTER TABLE newsletter_campaign_recipients ADD COLUMN IF NOT EXISTS delivery_status TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE newsletter_campaign_recipients ADD COLUMN IF NOT EXISTS provider_message_id TEXT;
CREATE INDEX IF NOT EXISTS newsletter_recipients_provider_message_idx
  ON newsletter_campaign_recipients(provider_message_id) WHERE provider_message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS newsletter_delivery_events (
  id BIGSERIAL PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  provider_message_id TEXT,
  email TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('delivered','bounced','complaint')),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);


ALTER TABLE orders ADD COLUMN IF NOT EXISTS newsletter_discount NUMERIC(10,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS newsletter_coupon_code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS orders_newsletter_coupon_active_uq
  ON orders(newsletter_coupon_code)
  WHERE newsletter_coupon_code IS NOT NULL AND status <> 'cancelled';
