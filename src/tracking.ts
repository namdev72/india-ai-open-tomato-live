import { db, redis } from "./db.js";
import { etaMinutes } from "./domain/geo.js";

export interface TrackingSnapshot {
  order: {
    id: string;
    status: string;
    total: number;
    currency: string;
    items: Array<{ name: string; quantity: number; unit_price: number }>;
    restaurant: { lat: number; lng: number };
    delivery: { lat: number; lng: number };
    updated_at: string;
  };
  rider: null | { id: string; name: string; location: { lat: number; lng: number; updated_at: string } | null };
  eta_minutes: number | null;
  eta_method: "urban_straight_line_estimate" | null;
}

export async function trackingSnapshot(orderId: string): Promise<TrackingSnapshot | null> {
  const result = await db.query(
    `SELECT o.id, o.status, o.total_minor, o.currency, o.items, o.updated_at,
            o.delivery_lat, o.delivery_lng, o.assigned_rider_id,
            rp.lat AS restaurant_lat, rp.lng AS restaurant_lng, u.name AS rider_name
       FROM orders o
       JOIN restaurant_profiles rp ON rp.user_id = o.restaurant_id
       LEFT JOIN users u ON u.id = o.assigned_rider_id
      WHERE o.id = $1`, [orderId]
  );
  const row = result.rows[0];
  if (!row) return null;
  let liveLocation: { lat: number; lng: number; updated_at: string } | null = null;
  if (row.assigned_rider_id) {
    const raw = await redis.get(`rider:live:${row.assigned_rider_id}`);
    if (raw) {
      try { liveLocation = JSON.parse(raw) as typeof liveLocation; } catch { liveLocation = null; }
    }
  }
  const eta = liveLocation && ["READY", "PICKED_UP"].includes(row.status)
    ? etaMinutes(
      liveLocation,
      { lat: Number(row.restaurant_lat), lng: Number(row.restaurant_lng) },
      { lat: Number(row.delivery_lat), lng: Number(row.delivery_lng) },
      row.status === "PICKED_UP"
    )
    : null;
  return {
    order: {
      id: row.id,
      status: row.status,
      total: Number(row.total_minor) / 100,
      currency: row.currency,
      items: Array.isArray(row.items) ? row.items : [],
      restaurant: { lat: Number(row.restaurant_lat), lng: Number(row.restaurant_lng) },
      delivery: { lat: Number(row.delivery_lat), lng: Number(row.delivery_lng) },
      updated_at: new Date(row.updated_at).toISOString()
    },
    rider: row.assigned_rider_id ? {
      id: row.assigned_rider_id,
      name: row.rider_name,
      location: liveLocation
    } : null,
    eta_minutes: eta,
    eta_method: eta === null ? null : "urban_straight_line_estimate"
  };
}
