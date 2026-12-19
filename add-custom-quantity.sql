-- Additive custom-quantity configuration and inventory.
--
-- This migration creates no rows for existing products and does not alter
-- products, product_variations, orders, or historical order snapshots.
-- The application must not create this table automatically at startup.
-- Apply only after taking and verifying a PostgreSQL backup.

BEGIN;

CREATE TABLE IF NOT EXISTS product_custom_quantities (
  product_id INTEGER PRIMARY KEY
    REFERENCES products(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  unit TEXT NOT NULL
    CHECK (char_length(btrim(unit)) BETWEEN 1 AND 32),
  unit_price NUMERIC(10,2) NOT NULL
    CHECK (unit_price > 0),
  stock_quantity NUMERIC(12,3) NOT NULL DEFAULT 0
    CHECK (stock_quantity >= 0),
  min_quantity NUMERIC(12,3) NOT NULL DEFAULT 0.001
    CHECK (min_quantity > 0),
  step_quantity NUMERIC(12,3) NOT NULL DEFAULT 0.001
    CHECK (step_quantity > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMIT;
