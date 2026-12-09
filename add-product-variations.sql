-- Durable per-size pricing and stock for catalogue products.
-- server.js also runs this idempotently at startup for existing installations.
CREATE TABLE IF NOT EXISTS product_variations (
  id BIGSERIAL PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  size_name TEXT NOT NULL CHECK (length(trim(size_name)) BETWEEN 1 AND 80),
  price NUMERIC(10,2) NOT NULL CHECK (price >= 0),
  stock_quantity INTEGER NOT NULL DEFAULT 0 CHECK (stock_quantity >= 0),
  available BOOLEAN NOT NULL DEFAULT TRUE,
  UNIQUE (product_id, size_name)
);
