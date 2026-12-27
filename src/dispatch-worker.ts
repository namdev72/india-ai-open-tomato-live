import { randomUUID } from "node:crypto";
import { config } from "./config.js";
import { db, inTransaction, redis } from "./db.js";
import { publishTrackEvent } from "./events.js";
import { enqueueDispatch, enqueueOfferExpiry } from "./queue.js";
import { distanceKm } from "./domain/geo.js";

type Job = { id: string; kind: "dispatch" | "expire_offer"; payload: { order_id: string; offer_id?: string }; attempts: number };
type Candidate = { id: string; distanceM: number };
type DispatchOrder = { id: string; restaurant_id: string; delivery_lat: number; delivery_lng: number; ready_at: Date | string };

async function candidatesNear(lng: number, lat: number): Promise<Candidate[]> {
  const result = await redis.call(
    "GEOSEARCH", "riders:geo", "FROMLONLAT", String(lng), String(lat),
    "BYRADIUS", String(config.DISPATCH_RADIUS_KM), "km", "ASC", "COUNT", "200", "WITHDIST"
  ) as Array<[string, string]>;
  if (!Array.isArray(result) || result.length === 0) return [];
  const ids = result.map((item) => String(item[0]));
  const live = await redis.mget(...ids.map((id) => `rider:live:${id}`));
  const candidates: Candidate[] = [];
  for (let i = 0; i < result.length; i++) {
    if (!live[i]) {
      await redis.zrem("riders:geo", ids[i]!);
      continue;
    }
    candidates.push({ id: ids[i]!, distanceM: Math.round(Number(result[i]![1]) * 1000) });
  }
  return candidates;
}

async function setOrderEvent(client: import("pg").PoolClient, orderId: string, type: string, data: unknown = {}): Promise<void> {
  await client.query("INSERT INTO order_events(order_id, type, data) VALUES ($1, $2, $3::jsonb)", [orderId, type, JSON.stringify(data)]);
}

async function nearbyBatchOrder(order: DispatchOrder): Promise<DispatchOrder | null> {
  if (Date.now() - new Date(order.ready_at).getTime() > 5 * 60_000) return null;
  const result = await db.query(
    `SELECT o.id, o.restaurant_id, o.delivery_lat, o.delivery_lng, o.updated_at AS ready_at
       FROM orders o
      WHERE o.restaurant_id = $1 AND o.id <> $2 AND o.status = 'READY' AND o.assigned_rider_id IS NULL
        AND o.updated_at > now() - interval '5 minutes'
        AND NOT EXISTS (SELECT 1 FROM dispatch_offers f WHERE f.order_id = o.id AND f.status = 'PENDING')
      ORDER BY o.created_at, o.id
      LIMIT 100`, [order.restaurant_id, order.id]
  );
  return result.rows
    .map((row) => row as DispatchOrder)
    .map((row) => ({ row, distance: distanceKm(
      { lat: Number(order.delivery_lat), lng: Number(order.delivery_lng) },
      { lat: Number(row.delivery_lat), lng: Number(row.delivery_lng) }
    ) }))
    .filter((item) => item.distance <= 1)
    .sort((a, b) => a.distance - b.distance)[0]?.row ?? null;
}

async function offerNextRider(orderId: string): Promise<"offered" | "already_handled" | "no_rider"> {
  const orderResult = await db.query(
    `SELECT o.id, o.status, o.assigned_rider_id, o.total_minor, o.restaurant_id,
            o.delivery_lat, o.delivery_lng, o.updated_at AS ready_at,
            rp.lat, rp.lng
       FROM orders o JOIN restaurant_profiles rp ON rp.user_id = o.restaurant_id
      WHERE o.id = $1`, [orderId]
  );
  const order = orderResult.rows[0] as (DispatchOrder & { status: string; assigned_rider_id: string | null; total_minor: number; lat: number; lng: number }) | undefined;
  if (!order || order.status !== "READY" || order.assigned_rider_id) return "already_handled";
  const candidates = await candidatesNear(Number(order.lng), Number(order.lat));
  if (candidates.length === 0) return "no_rider";
  const partner = await nearbyBatchOrder(order);
  const tried = await db.query("SELECT rider_id FROM dispatch_offers WHERE order_id = $1", [orderId]);
  const triedIds = new Set<string>(tried.rows.map((row) => row.rider_id));
  const readyResult = await db.query(
    `SELECT count(*)::int AS count FROM orders
      WHERE status = 'READY' AND assigned_rider_id IS NULL AND created_at > now() - interval '30 minutes'`
  );
  const supply = Math.max(1, candidates.length);
  const pressure = Number(readyResult.rows[0]?.count ?? 0) / supply;
  const surgeMultiplier = Math.min(2.5, Math.max(1, Math.round((1 + Math.max(0, pressure - 1) * 0.25) * 100) / 100));
  const surgeBonusMinor = Math.round(Number(order.total_minor) * (surgeMultiplier - 1) * 0.15);

  for (const candidate of candidates) {
    if (triedIds.has(candidate.id)) continue;
    const result = await inTransaction(async (client) => {
      const orderIds = [orderId, ...(partner ? [partner.id] : [])];
      const lockedOrders = await client.query(
        `SELECT id, restaurant_id, status, assigned_rider_id, delivery_lat, delivery_lng, updated_at AS ready_at
           FROM orders WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [orderIds]
      );
      const current = lockedOrders.rows.find((row) => row.id === orderId);
      if (!current || current.status !== "READY" || current.assigned_rider_id) return "already_handled" as const;
      const pendingOffers = await client.query(
        "SELECT order_id FROM dispatch_offers WHERE order_id = ANY($1::uuid[]) AND status = 'PENDING'", [orderIds]
      );
      const pendingOrderIds = new Set<string>(pendingOffers.rows.map((row) => row.order_id));
      if (pendingOrderIds.has(orderId)) return "already_handled" as const;

      const rider = await client.query(
        "SELECT capacity, active FROM rider_profiles WHERE user_id = $1 FOR UPDATE", [candidate.id]
      );
      if (!rider.rows[0]?.active) return "skip" as const;
      const live = await redis.exists(`rider:live:${candidate.id}`);
      if (!live) return "skip" as const;
      const load = await client.query(
        `SELECT
          (SELECT count(*) FROM orders WHERE assigned_rider_id = $1 AND status IN ('READY','PICKED_UP'))::int
          +
          (SELECT count(*) FROM dispatch_offers WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now())::int
          AS reserved`, [candidate.id]
      );
      const remainingCapacity = Number(rider.rows[0].capacity) - Number(load.rows[0]?.reserved ?? 0);
      if (remainingCapacity < 1) return "skip" as const;

      const lockedPartner = partner ? lockedOrders.rows.find((row) => row.id === partner.id) : undefined;
      const partnerPreviouslyOffered = partner
        ? await client.query("SELECT 1 FROM dispatch_offers WHERE order_id=$1 AND rider_id=$2 LIMIT 1", [partner.id, candidate.id])
        : null;
      const canBatch = Boolean(
        remainingCapacity >= 2 && lockedPartner && !pendingOrderIds.has(partner!.id) && !partnerPreviouslyOffered?.rowCount &&
        lockedPartner.status === "READY" && !lockedPartner.assigned_rider_id &&
        lockedPartner.restaurant_id === current.restaurant_id &&
        new Date(lockedPartner.ready_at).getTime() > Date.now() - 5 * 60_000 &&
        distanceKm(
          { lat: Number(current.delivery_lat), lng: Number(current.delivery_lng) },
          { lat: Number(lockedPartner.delivery_lat), lng: Number(lockedPartner.delivery_lng) }
        ) <= 1
      );
      const batchOrders = [current, ...(canBatch ? [lockedPartner!] : [])];
      const batchId = randomUUID();
      const expires = new Date(Date.now() + config.OFFER_TTL_SECONDS * 1000);
      const offerIds: string[] = [];
      for (const batchOrder of batchOrders) {
        const offerId = randomUUID();
        offerIds.push(offerId);
        await client.query(
          `INSERT INTO dispatch_offers(id, batch_id, order_id, rider_id, distance_m, surge_multiplier, surge_bonus_minor, status, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING', $8)`,
          [offerId, batchId, batchOrder.id, candidate.id, candidate.distanceM, surgeMultiplier, surgeBonusMinor, expires]
        );
        await setOrderEvent(client, batchOrder.id, "OFFER_CREATED", {
          offer_id: offerId, batch_id: batchId, batch_size: batchOrders.length, rider_id: candidate.id,
          distance_m: candidate.distanceM, expires_at: expires.toISOString(),
          surge_multiplier: surgeMultiplier, surge_bonus_minor: surgeBonusMinor
        });
      }
      await enqueueOfferExpiry(client, offerIds[0]!, batchOrders[0]!.id, expires);
      return { kind: "offered" as const, offerIds, batchId, batchOrders, expires };
    });
    if (result === "already_handled") return result;
    if (result !== "skip") {
      await Promise.all(result.batchOrders.map((batchOrder, index) => publishTrackEvent({
        type: "offer.created", order_id: batchOrder.id, at: new Date().toISOString(),
        data: { offer_id: result.offerIds[index], batch_id: result.batchId, batch_size: result.batchOrders.length, expires_at: result.expires.toISOString() }
      })));
      return "offered";
    }
  }
  return "no_rider";
}

async function handleDispatch(job: Job): Promise<void> {
  const orderId = job.payload.order_id;
  const outcome = await offerNextRider(orderId);
  if (outcome === "no_rider") {
    await inTransaction(async (client) => enqueueDispatch(client, orderId, Math.min(30, 5 + job.attempts * 2)));
  }
}

async function handleOfferExpiry(job: Job): Promise<void> {
  const orderId = job.payload.order_id;
  const offerId = job.payload.offer_id;
  if (!offerId) return;
  const reference = await db.query("SELECT batch_id FROM dispatch_offers WHERE id=$1", [offerId]);
  const batchId = reference.rows[0]?.batch_id as string | undefined;
  if (!batchId) return;
  const batchOrders = await db.query("SELECT order_id FROM dispatch_offers WHERE batch_id=$1 ORDER BY order_id", [batchId]);
  const orderIds = batchOrders.rows.map((row) => row.order_id as string);
  const action = await inTransaction(async (client) => {
    const orders = await client.query("SELECT id, status, assigned_rider_id FROM orders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", [orderIds]);
    if (orders.rowCount !== orderIds.length) return { kind: "ignored" as const, expired: [] as string[] };
    const offers = await client.query("SELECT id, order_id, status, expires_at FROM dispatch_offers WHERE batch_id=$1 ORDER BY order_id FOR UPDATE", [batchId]);
    const pending = offers.rows.filter((offer) => offer.status === "PENDING");
    if (pending.length === 0) return { kind: "ignored" as const, expired: [] as string[] };
    const nextExpiry = new Date(Math.min(...pending.map((offer) => new Date(offer.expires_at).getTime())));
    if (nextExpiry.getTime() > Date.now()) {
      await enqueueOfferExpiry(client, pending[0]!.id, pending[0]!.order_id, nextExpiry);
      return { kind: "rescheduled" as const, expired: [] as string[] };
    }
    const expiredOrderIds = pending.map((offer) => offer.order_id as string);
    await client.query("UPDATE dispatch_offers SET status='EXPIRED' WHERE batch_id=$1 AND status='PENDING'", [batchId]);
    for (const offer of pending) {
      await setOrderEvent(client, offer.order_id, "OFFER_EXPIRED", { offer_id: offer.id, batch_id: batchId });
    }
    for (const order of orders.rows) {
      if (expiredOrderIds.includes(order.id) && order.status === "READY" && !order.assigned_rider_id) {
        await enqueueDispatch(client, order.id);
      }
    }
    return { kind: "expired" as const, expired: expiredOrderIds };
  });
  if (action.kind === "expired") {
    await Promise.all(action.expired.map((expiredOrderId) => publishTrackEvent({
      type: "offer.expired", order_id: expiredOrderId, at: new Date().toISOString(), data: { batch_id: batchId }
    })));
  }
}

async function process(job: Job): Promise<void> {
  if (job.kind === "dispatch") await handleDispatch(job);
  else await handleOfferExpiry(job);
}

let busy = false;
async function drain(): Promise<void> {
  if (busy) return;
  busy = true;
  try {
    const claimed = await db.query(
      `WITH selected AS (
         SELECT id FROM dispatch_jobs
          WHERE (state = 'PENDING' AND run_at <= now())
             OR (state = 'RUNNING' AND locked_until < now())
          ORDER BY run_at, created_at
          LIMIT 200 FOR UPDATE SKIP LOCKED
       )
       UPDATE dispatch_jobs j
          SET state = 'RUNNING', attempts = j.attempts + 1, locked_until = now() + interval '90 seconds'
         FROM selected s WHERE j.id = s.id
       RETURNING j.id, j.kind, j.payload, j.attempts`
    );
    await Promise.all(claimed.rows.map(async (job: Job) => {
      try {
        await process(job);
        await db.query("UPDATE dispatch_jobs SET state = 'DONE', completed_at = now(), locked_until = NULL WHERE id = $1", [job.id]);
      } catch (error) {
        const message = error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : "Unknown worker error";
        await db.query(
          `UPDATE dispatch_jobs
              SET state = CASE WHEN attempts >= 10 THEN 'FAILED' ELSE 'PENDING' END,
                  run_at = now() + interval '2 seconds', locked_until = NULL, last_error = $2
            WHERE id = $1`, [job.id, message]
        );
        console.error("Dispatch job failed", { id: job.id, kind: job.kind, error: message });
      }
    }));
  } catch (error) {
    console.error("Dispatch queue poll failed", error);
  } finally {
    busy = false;
  }
}

export function startDispatchWorker(): () => void {
  void drain();
  const timer = setInterval(() => void drain(), 250);
  return () => clearInterval(timer);
}
