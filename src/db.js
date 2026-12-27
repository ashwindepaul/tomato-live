import pg from 'pg';
import config from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });
export const q = async (text, params) => (await pool.query(text, params)).rows;

// Runs fn inside one transaction; any throw rolls everything back.
export async function tx(fn) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const out = await fn(async (t, p) => (await c.query(t, p)).rows);
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  } finally {
    c.release();
  }
}

export const migrate = () => pool.query(`
CREATE TABLE IF NOT EXISTS actors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer','restaurant','rider','admin')),
  email text UNIQUE, password_hash text,
  lat double precision, lng double precision,
  capacity int NOT NULL DEFAULT 2,
  active int NOT NULL DEFAULT 0,
  CHECK (active >= 0 AND active <= capacity)
);
CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES actors(id),
  restaurant_id uuid NOT NULL REFERENCES actors(id),
  rider_id uuid REFERENCES actors(id),
  items jsonb NOT NULL, total numeric(12,2) NOT NULL,
  status text NOT NULL DEFAULT 'PLACED',
  payment_status text NOT NULL DEFAULT 'PENDING',
  pickup_lat double precision, pickup_lng double precision,
  drop_lat double precision, drop_lng double precision,
  idem_key text NOT NULL, request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  accepted_at timestamptz, ready_at timestamptz, assigned_at timestamptz,
  picked_up_at timestamptz, delivered_at timestamptz,
  UNIQUE (customer_id, idem_key)
);
CREATE INDEX IF NOT EXISTS orders_waiting ON orders (ready_at) WHERE status='READY' AND rider_id IS NULL;
CREATE TABLE IF NOT EXISTS offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id),
  rider_id uuid NOT NULL REFERENCES actors(id),
  status text NOT NULL DEFAULT 'PENDING',
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
-- The database itself refuses a second live or accepted offer for an order.
CREATE UNIQUE INDEX IF NOT EXISTS one_pending_offer ON offers (order_id) WHERE status='PENDING';
CREATE UNIQUE INDEX IF NOT EXISTS one_accepted_offer ON offers (order_id) WHERE status='ACCEPTED';
CREATE INDEX IF NOT EXISTS offers_rider ON offers (rider_id) WHERE status='PENDING';
CREATE TABLE IF NOT EXISTS payment_events (
  id text PRIMARY KEY, order_id uuid NOT NULL, received_at timestamptz NOT NULL DEFAULT now()
);`);
