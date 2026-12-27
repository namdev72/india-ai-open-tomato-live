import { randomUUID } from "node:crypto";
import { config } from "./config.js";
import { db, inTransaction, redis } from "./db.js";
import { publishTrackEvent } from "./events.js";
import { enqueueDispatch, enqueueOfferExpiry } from "./queue.js";

type Job = { id: string; kind: "dispatch" | "expire_offer"; payload: { order_id: string; offer_id?: string }; attempts: number };
type Candidate = { id: string; distanceM: number };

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

async function offerNextRider(orderId: string): Promise<"offered" | "already_handled" | "no_rider"> {
  const orderResult = await db.query(
    `SELECT o.id, o.status, o.assigned_rider_id, o.total_minor,
            rp.lat, rp.lng
       FROM orders o JOIN restaurant_profiles rp ON rp.user_id = o.restaurant_id
      WHERE o.id = $1`, [orderId]
  );
  const order = orderResult.rows[0];
  if (!order || order.status !== "READY" || order.assigned_rider_id) return "already_handled";
  const candidates = await candidatesNear(Number(order.lng), Number(order.lat));
  if (candidates.length === 0) return "no_rider";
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
      const lockedOrder = await client.query("SELECT status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
      const current = lockedOrder.rows[0];
      if (!current || current.status !== "READY" || current.assigned_rider_id) return "already_handled" as const;
      const activeOffer = await client.query(
        "SELECT 1 FROM dispatch_offers WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now() LIMIT 1", [orderId]
      );
      if (activeOffer.rowCount) return "already_handled" as const;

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
      if (Number(load.rows[0]?.reserved ?? 0) >= Number(rider.rows[0].capacity)) return "skip" as const;
      const offerId = randomUUID();
      const expires = new Date(Date.now() + config.OFFER_TTL_SECONDS * 1000);
      await client.query(
        `INSERT INTO dispatch_offers(id, order_id, rider_id, distance_m, surge_multiplier, surge_bonus_minor, status, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7)`,
        [offerId, orderId, candidate.id, candidate.distanceM, surgeMultiplier, surgeBonusMinor, expires]
      );
      await setOrderEvent(client, orderId, "OFFER_CREATED", {
        offer_id: offerId, rider_id: candidate.id, distance_m: candidate.distanceM,
        expires_at: expires.toISOString(), surge_multiplier: surgeMultiplier, surge_bonus_minor: surgeBonusMinor
      });
      await enqueueOfferExpiry(client, offerId, orderId, expires);
      return { kind: "offered" as const, offerId, expires };
    });
    if (result === "already_handled") return result;
    if (result !== "skip") {
      await publishTrackEvent({ type: "offer.created", order_id: orderId, at: new Date().toISOString(), data: { offer_id: result.offerId, expires_at: result.expires.toISOString() } });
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
  const action = await inTransaction(async (client) => {
    const order = await client.query("SELECT status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE", [orderId]);
    if (!order.rows[0]) return "ignored";
    const offer = await client.query("SELECT status, expires_at FROM dispatch_offers WHERE id = $1 FOR UPDATE", [offerId]);
    if (!offer.rows[0] || offer.rows[0].status !== "PENDING") return "ignored";
    if (new Date(offer.rows[0].expires_at).getTime() > Date.now()) {
      await enqueueOfferExpiry(client, offerId, orderId, new Date(offer.rows[0].expires_at));
      return "rescheduled";
    }
    await client.query("UPDATE dispatch_offers SET status = 'EXPIRED' WHERE id = $1 AND status = 'PENDING'", [offerId]);
    await setOrderEvent(client, orderId, "OFFER_EXPIRED", { offer_id: offerId });
    if (order.rows[0].status === "READY" && !order.rows[0].assigned_rider_id) await enqueueDispatch(client, orderId);
    return "expired";
  });
  if (action === "expired") {
    await publishTrackEvent({ type: "offer.expired", order_id: orderId, at: new Date().toISOString(), data: { offer_id: offerId } });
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
