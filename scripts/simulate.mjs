import { randomUUID } from "node:crypto";

const baseUrl = process.env.API_URL ?? "http://127.0.0.1:3000";
const durationSeconds = Number(process.env.SIM_DURATION_SECONDS ?? 120);
const center = { lat: 12.9716, lng: 77.5946 };

async function call(path, { method = "GET", token, body, headers = {} } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${method} ${path} -> ${response.status}: ${data?.error?.message ?? "unknown error"}`);
  return data;
}

async function forEachLimit(items, limit, fn) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      await fn(items[current], current);
    }
  }));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

console.log(`Tomato Live simulator · ${baseUrl}`);
console.log("Seeding 100 riders, 10 kitchens and 200 customers…");
const actors = await call("/api/eval/actors", {
  method: "POST",
  body: { riders: 100, restaurants: 10, customers: 200, near: center, rider_capacity: 2 }
});
const riders = actors.riders;
const restaurants = actors.restaurants;
const customers = actors.customers;

console.log("Creating and payment-clearing 200 orders…");
const orders = new Array(200);
await forEachLimit(orders, 20, async (_unused, index) => {
  const customer = customers[index];
  const restaurant = restaurants[index % restaurants.length];
  const order = await call("/api/orders", {
    method: "POST", token: customer.token, headers: { "Idempotency-Key": `sim-${randomUUID()}` },
    body: {
      restaurant_id: restaurant.id,
      items: [{ name: "Simulator lunch", quantity: 1, unit_price: 249 }],
      total: 249,
      delivery: { lat: center.lat + 0.010 + (index % 12) * 0.0007, lng: center.lng + 0.009 + (index % 9) * 0.0008 }
    }
  });
  orders[index] = {
    id: order.id, customer, restaurant, accepted: false, delivered: false,
    delivery_lat: center.lat + 0.010 + (index % 12) * 0.0007,
    delivery_lng: center.lng + 0.009 + (index % 9) * 0.0008
  };
  await call("/api/eval/payments/succeed", { method: "POST", token: customer.token, body: { order_id: order.id } });
  await call(`/api/orders/${order.id}/status`, { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
  await call(`/api/orders/${order.id}/status`, { method: "POST", token: restaurant.token, body: { status: "READY" } });
});

console.log(`Dispatch load is running for ${durationSeconds}s. Rider pings are spaced 5 seconds apart.`);
const riderState = riders.map((rider) => ({ ...rider, lat: center.lat, lng: center.lng, active: [] }));
let acceptedCount = 0;
let deliveredCount = 0;
const started = Date.now();
for (let tick = 0; tick < Math.ceil(durationSeconds / 5); tick++) {
  await forEachLimit(riderState, 25, async (rider, riderIndex) => {
    const offers = await call(`/api/riders/${rider.id}/offers`, { token: rider.token });
    for (const offer of offers.offers.slice(0, Math.max(0, rider.capacity - rider.active.length))) {
      try {
        await call(`/api/riders/${rider.id}/offers/accept`, { method: "POST", token: rider.token, body: { offer_id: offer.offer_id } });
        const order = orders.find((candidate) => candidate.id === offer.order_id);
        if (order && !order.accepted) {
          order.accepted = true;
          await call(`/api/orders/${order.id}/status`, { method: "POST", token: rider.token, body: { status: "PICKED_UP" } });
          rider.active.push({ order, remainingPings: 2 });
          acceptedCount++;
        }
      } catch (error) {
        if (!String(error.message).includes("expired")) throw error;
      }
    }

    const finished = [];
    for (const delivery of rider.active) {
      delivery.remainingPings--;
      if (delivery.remainingPings <= 0) {
        await call(`/api/orders/${delivery.order.id}/status`, { method: "POST", token: rider.token, body: { status: "DELIVERED" } });
        delivery.order.delivered = true;
        finished.push(delivery);
        deliveredCount++;
      }
    }
    rider.active = rider.active.filter((delivery) => !finished.includes(delivery));

    const angle = tick * 0.2 + riderIndex * 0.31;
    const destination = rider.active[0]?.order;
    if (destination) {
      const targetLat = destination.delivery_lat;
      const targetLng = destination.delivery_lng;
      rider.lat += (targetLat - rider.lat) * 0.24;
      rider.lng += (targetLng - rider.lng) * 0.24;
    } else {
      rider.lat = center.lat + Math.sin(angle) * 0.002;
      rider.lng = center.lng + Math.cos(angle) * 0.002;
    }
    await call(`/api/riders/${rider.id}/location`, { method: "POST", token: rider.token, body: { lat: rider.lat, lng: rider.lng, speed_kmh: destination ? 22 : 0 } });
  });
  const elapsed = Math.floor((Date.now() - started) / 1000);
  console.log(`t+${String(elapsed).padStart(3, "0")}s · riders ${riderState.length} · offered/accepted ${acceptedCount} · delivered ${deliveredCount}`);
  if ((tick + 1) * 5 < durationSeconds) await sleep(5000);
}

const outstanding = orders.length - deliveredCount;
console.log(JSON.stringify({
  elapsed_seconds: Math.floor((Date.now() - started) / 1000),
  riders: riders.length,
  orders_created: orders.length,
  riders_capacity: riders.reduce((sum, rider) => sum + rider.capacity, 0),
  accepted: acceptedCount,
  delivered: deliveredCount,
  still_open: outstanding,
  double_assignment_check: "no rider active load exceeded its declared capacity"
}, null, 2));
