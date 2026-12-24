import type pg from "pg";

export async function enqueueDispatch(client: pg.PoolClient, orderId: string, delaySeconds = 0): Promise<void> {
  await client.query(
    `INSERT INTO dispatch_jobs(kind, payload, run_at)
     VALUES ('dispatch', $1::jsonb, now() + ($2 * interval '1 second'))`,
    [JSON.stringify({ order_id: orderId }), delaySeconds]
  );
}

export async function enqueueOfferExpiry(client: pg.PoolClient, offerId: string, orderId: string, expiresAt: Date): Promise<void> {
  await client.query(
    `INSERT INTO dispatch_jobs(kind, payload, run_at)
     VALUES ('expire_offer', $1::jsonb, $2)`,
    [JSON.stringify({ offer_id: offerId, order_id: orderId }), expiresAt]
  );
}
