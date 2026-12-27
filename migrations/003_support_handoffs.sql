CREATE TABLE IF NOT EXISTS support_handoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  question text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('SAFETY_OR_ACCOUNT_SENSITIVE', 'INSUFFICIENT_INFORMATION', 'ORDER_DETAILS_UNAVAILABLE')),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED')),
  resolution text,
  resolved_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE INDEX IF NOT EXISTS support_handoffs_open_idx ON support_handoffs(created_at DESC) WHERE status = 'OPEN';
CREATE INDEX IF NOT EXISTS support_handoffs_user_created_idx ON support_handoffs(user_id, created_at DESC);
