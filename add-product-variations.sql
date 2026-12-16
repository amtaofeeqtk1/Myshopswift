-- Additive, non-destructive variation support. Existing products remain
-- unchanged and read as having no variations until an administrator adds them.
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
