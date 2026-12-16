-- Additive variation schema used by the integrated application.
-- The table is authoritative for writes and inventory. JSONB remains as a
-- backward-compatible read fallback and is never synchronized by this file.
CREATE TABLE IF NOT EXISTS product_variations (
  id BIGSERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  size_name TEXT NOT NULL CHECK (length(trim(size_name)) BETWEEN 1 AND 80),
  price NUMERIC(10,2) NOT NULL CHECK (price >= 0),
  stock_quantity INTEGER NOT NULL DEFAULT 0 CHECK (stock_quantity >= 0),
  available BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (product_id, size_name)
);

ALTER TABLE products
  ADD COLUMN IF NOT EXISTS variations JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'products_variations_is_array'
      AND conrelid = 'products'::regclass
  ) THEN
    ALTER TABLE products
      ADD CONSTRAINT products_variations_is_array
      CHECK (jsonb_typeof(variations) = 'array') NOT VALID;
  END IF;
END $$;
