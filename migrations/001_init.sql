CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  role text NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name text NOT NULL,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS restaurant_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng double precision NOT NULL CHECK (lng BETWEEN -180 AND 180),
  prep_minutes integer NOT NULL DEFAULT 20 CHECK (prep_minutes BETWEEN 1 AND 180)
);

CREATE TABLE IF NOT EXISTS rider_profiles (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  capacity integer NOT NULL DEFAULT 1 CHECK (capacity BETWEEN 1 AND 10),
  active boolean NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id uuid NOT NULL REFERENCES users(id),
  restaurant_id uuid NOT NULL REFERENCES users(id),
  status text NOT NULL CHECK (status IN ('PAYMENT_PENDING', 'PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  total_minor integer NOT NULL CHECK (total_minor > 0),
  currency char(3) NOT NULL DEFAULT 'INR',
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text,
  delivery_lat double precision NOT NULL CHECK (delivery_lat BETWEEN -90 AND 90),
  delivery_lng double precision NOT NULL CHECK (delivery_lng BETWEEN -180 AND 180),
  idempotency_key text NOT NULL,
  idempotency_fingerprint text NOT NULL,
  assigned_rider_id uuid REFERENCES users(id),
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS orders_dispatch_idx ON orders(status, created_at) WHERE assigned_rider_id IS NULL;
CREATE INDEX IF NOT EXISTS orders_rider_active_idx ON orders(assigned_rider_id, status) WHERE assigned_rider_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_customer_created_idx ON orders(customer_id, created_at DESC);

CREATE TABLE IF NOT EXISTS order_events (
  id bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  type text NOT NULL,
  status text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS order_events_order_created_idx ON order_events(order_id, created_at DESC);

CREATE TABLE IF NOT EXISTS payment_events (
  event_id text PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders(id),
  event_type text NOT NULL,
  amount_minor integer NOT NULL,
  payload_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS dispatch_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  rider_id uuid NOT NULL REFERENCES users(id),
  distance_m integer NOT NULL CHECK (distance_m >= 0),
  surge_multiplier numeric(4, 2) NOT NULL DEFAULT 1.00,
  surge_bonus_minor integer NOT NULL DEFAULT 0,
  status text NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'DECLINED', 'EXPIRED')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  responded_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS dispatch_one_pending_per_order ON dispatch_offers(order_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS dispatch_offers_rider_pending_idx ON dispatch_offers(rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS dispatch_offers_order_idx ON dispatch_offers(order_id, created_at);

-- This is a transactional database queue. API writes the job in the same commit
-- as an order transition; worker claims rows with FOR UPDATE SKIP LOCKED.
CREATE TABLE IF NOT EXISTS dispatch_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('dispatch', 'expire_offer')),
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'RUNNING', 'DONE', 'FAILED')),
  attempts integer NOT NULL DEFAULT 0,
  run_at timestamptz NOT NULL DEFAULT now(),
  locked_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX IF NOT EXISTS dispatch_jobs_claim_idx ON dispatch_jobs(state, run_at, created_at);

CREATE TABLE IF NOT EXISTS support_audit (
  id bigserial PRIMARY KEY,
  user_id uuid REFERENCES users(id),
  order_id uuid REFERENCES orders(id),
  tools_called text[] NOT NULL,
  intent text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS schema_migrations (
  version text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
