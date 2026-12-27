ALTER TABLE dispatch_offers ADD COLUMN IF NOT EXISTS batch_id uuid;
UPDATE dispatch_offers SET batch_id = id WHERE batch_id IS NULL;
ALTER TABLE dispatch_offers ALTER COLUMN batch_id SET DEFAULT gen_random_uuid();
ALTER TABLE dispatch_offers ALTER COLUMN batch_id SET NOT NULL;
CREATE INDEX IF NOT EXISTS dispatch_offers_batch_status_idx ON dispatch_offers(batch_id, status);
