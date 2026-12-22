-- Apply manually after verifying a database backup and before enabling checkout.
-- No existing products, customers, orders or payments are changed.
BEGIN;
CREATE TABLE IF NOT EXISTS delivery_zones (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  fee NUMERIC(10,2) NOT NULL CHECK (fee >= 0),
  active BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS delivery_zone_postcodes (
  zone_id BIGINT NOT NULL REFERENCES delivery_zones(id) ON DELETE CASCADE,
  postcode TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('outward','full')),
  outward TEXT NOT NULL,
  PRIMARY KEY (zone_id, postcode)
);
CREATE INDEX IF NOT EXISTS delivery_zone_postcodes_outward_idx ON delivery_zone_postcodes(outward);
CREATE INDEX IF NOT EXISTS delivery_zone_postcodes_postcode_idx ON delivery_zone_postcodes(postcode);
COMMIT;
