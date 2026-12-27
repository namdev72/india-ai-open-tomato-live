import test from "node:test";
import assert from "node:assert/strict";

const baseUrl = process.env.API_URL ?? "http://127.0.0.1:3000";
const enabled = process.env.RUN_INTEGRATION === "true";

async function call(path: string, options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers: { ...(options.body === undefined ? {} : { "content-type": "application/json" }), ...(options.token ? { authorization: `Bearer ${options.token}` } : {}), ...options.headers },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) })
  });
  const payload = await response.json() as Record<string, unknown>;
  return { status: response.status, payload };
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (index < items.length) {
      const current = index++;
      await fn(items[current]!, current);
    }
  }));
}

test("concurrent READY orders cannot reserve one rider beyond capacity", { skip: !enabled }, async () => {
  const actors = await call("/api/eval/actors", { method: "POST", body: { riders: 1, restaurants: 6, customers: 6, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 1 } });
  assert.equal(actors.status, 201);
  const riders = actors.payload.riders as Array<{ id: string; token: string; capacity: number }>;
  const restaurants = actors.payload.restaurants as Array<{ id: string; token: string }>;
  const customers = actors.payload.customers as Array<{ id: string; token: string }>;
  const orderIds: string[] = [];

  for (let i = 0; i < 6; i++) {
    const created = await call("/api/orders", {
      method: "POST", token: customers[i]!.token, headers: { "Idempotency-Key": `race-${crypto.randomUUID()}` },
      body: { restaurant_id: restaurants[i]!.id, items: [{ name: "test", quantity: 1, unit_price: 99 }], total: 99, delivery: { lat: 12.98, lng: 77.6 } }
    });
    assert.equal(created.status, 201);
    const orderId = created.payload.id as string;
    orderIds.push(orderId);
    const paid = await call("/api/eval/payments/succeed", { method: "POST", token: customers[i]!.token, body: { order_id: orderId } });
    assert.equal(paid.status, 200);
    assert.equal((await call(`/api/orders/${orderId}/status`, { method: "POST", token: restaurants[i]!.token, body: { status: "ACCEPTED" } })).status, 200);
  }
  await Promise.all(orderIds.map((id, i) => call(`/api/orders/${id}/status`, { method: "POST", token: restaurants[i]!.token, body: { status: "READY" } })));
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const offers = await call(`/api/riders/${riders[0]!.id}/offers`, { token: riders[0]!.token });
  const pending = (offers.payload.offers as Array<{ order_id: string }>);
  assert.ok(pending.length <= riders[0]!.capacity, `received ${pending.length} offers for capacity ${riders[0]!.capacity}`);
  assert.equal(new Set(pending.map((offer) => offer.order_id)).size, pending.length);
  assert.ok(pending.every((offer) => orderIds.includes(offer.order_id)));
});

test("100 riders can process 300 READY orders without duplicate order or rider assignment", { skip: !enabled }, async () => {
  const actors = await call("/api/eval/actors", {
    method: "POST",
    body: { riders: 100, restaurants: 10, customers: 300, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 }
  });
  assert.equal(actors.status, 201);
  const riders = actors.payload.riders as Array<{ id: string; token: string; capacity: number }>;
  const restaurants = actors.payload.restaurants as Array<{ id: string; token: string }>;
  const customers = actors.payload.customers as Array<{ id: string; token: string }>;
  assert.equal(riders.length, 100);
  assert.equal(restaurants.length, 10);
  assert.equal(customers.length, 300);

  const orderIds: string[] = [];
  await mapLimit(customers, 30, async (customer, i) => {
    const created = await call("/api/orders", {
      method: "POST", token: customers[i]!.token, headers: { "Idempotency-Key": `load-${crypto.randomUUID()}` },
      body: { restaurant_id: restaurants[i % 10]!.id, items: [{ name: "load", quantity: 1, unit_price: 199 }], total: 199, delivery: { lat: 12.98, lng: 77.6 } }
    });
    assert.equal(created.status, 201);
    const orderId = created.payload.id as string;
    orderIds[i] = orderId;
    assert.equal((await call("/api/eval/payments/succeed", { method: "POST", token: customer.token, body: { order_id: orderId } })).status, 200);
    assert.equal((await call(`/api/orders/${orderId}/status`, { method: "POST", token: restaurants[i % 10]!.token, body: { status: "ACCEPTED" } })).status, 200);
  });
  await mapLimit(orderIds, 30, async (orderId, i) => {
    assert.equal((await call(`/api/orders/${orderId}/status`, { method: "POST", token: restaurants[i % 10]!.token, body: { status: "READY" } })).status, 200);
  });

  await new Promise((resolve) => setTimeout(resolve, 1500));
  const acceptedByRider = new Map<string, number>();
  const acceptedOrders = new Set<string>();
  await mapLimit(riders, 25, async (rider) => {
    const offers = await call(`/api/riders/${rider.id}/offers`, { token: rider.token });
    assert.equal(offers.status, 200);
    const pending = offers.payload.offers as Array<{ offer_id: string; order_id: string }>;
    let count = 0;
    for (const offer of pending.slice(0, rider.capacity)) {
      const accepted = await call(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { method: "POST", token: rider.token });
      if (accepted.status === 200) {
        assert.ok(!acceptedOrders.has(offer.order_id), `order ${offer.order_id} was assigned twice`);
        acceptedOrders.add(offer.order_id);
        count++;
      }
    }
    acceptedByRider.set(rider.id, count);
  });
  for (const [riderId, count] of acceptedByRider) {
    const rider = riders.find((candidate) => candidate.id === riderId)!;
    assert.ok(count <= rider.capacity, `rider ${riderId} exceeded capacity`);
  }
});
