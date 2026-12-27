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
  const customerByOrder = new Map<string, { token: string }>();
  await mapLimit(customers, 30, async (customer, i) => {
    const created = await call("/api/orders", {
      method: "POST", token: customers[i]!.token, headers: { "Idempotency-Key": `load-${crypto.randomUUID()}` },
      body: { restaurant_id: restaurants[i % 10]!.id, items: [{ name: "load", quantity: 1, unit_price: 199 }], total: 199, delivery: { lat: 12.98, lng: 77.6 } }
    });
    assert.equal(created.status, 201);
    const orderId = created.payload.id as string;
    orderIds[i] = orderId;
    customerByOrder.set(orderId, customer);
    assert.equal((await call("/api/eval/payments/succeed", { method: "POST", token: customer.token, body: { order_id: orderId } })).status, 200);
    assert.equal((await call(`/api/orders/${orderId}/status`, { method: "POST", token: restaurants[i % 10]!.token, body: { status: "ACCEPTED" } })).status, 200);
  });
  await mapLimit(orderIds, 30, async (orderId, i) => {
    assert.equal((await call(`/api/orders/${orderId}/status`, { method: "POST", token: restaurants[i % 10]!.token, body: { status: "READY" } })).status, 200);
  });

  const acceptedByRider = new Map<string, number>(riders.map((rider) => [rider.id, 0]));
  const acceptedAssignments = new Map<string, string>();
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && acceptedAssignments.size < riders.reduce((sum, rider) => sum + rider.capacity, 0)) {
    let acceptedThisRound = 0;
    await mapLimit(riders, 25, async (rider) => {
      const offers = await call(`/api/riders/${rider.id}/offers`, { token: rider.token });
      assert.equal(offers.status, 200);
      const pending = offers.payload.offers as Array<{ offer_id: string; order_id: string; order_ids?: string[] }>;
      let currentLoad = acceptedByRider.get(rider.id) ?? 0;
      for (const offer of pending) {
        const routeOrderIds = offer.order_ids ?? [offer.order_id];
        if (currentLoad + routeOrderIds.length > rider.capacity) continue;
        const accepted = await call(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { method: "POST", token: rider.token });
        if (accepted.status !== 200 || accepted.payload.accepted !== true) continue;
        const acceptedOrderIds = (accepted.payload.order_ids as string[] | undefined)?.length
          ? accepted.payload.order_ids as string[]
          : routeOrderIds;
        for (const orderId of acceptedOrderIds) {
          assert.ok(orderIds.includes(orderId), `offer included an order outside this load run: ${orderId}`);
          assert.ok(!acceptedAssignments.has(orderId), `order ${orderId} was assigned twice`);
          acceptedAssignments.set(orderId, rider.id);
          acceptedThisRound++;
        }
        currentLoad += acceptedOrderIds.length;
        acceptedByRider.set(rider.id, currentLoad);
      }
    });
    if (acceptedThisRound === 0) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.ok(acceptedAssignments.size > 0, "the dispatch worker did not produce an accept-ready offer within 30 seconds");
  for (const [riderId, count] of acceptedByRider) {
    const rider = riders.find((candidate) => candidate.id === riderId)!;
    assert.ok(count <= rider.capacity, `rider ${riderId} exceeded capacity`);
  }
  await mapLimit(orderIds, 30, async (orderId) => {
    const customer = customerByOrder.get(orderId)!;
    const status = await call(`/api/orders/${orderId}/status`, { token: customer.token });
    const apiRiderId = status.payload.assigned_rider_id as string | null;
    assert.equal(apiRiderId ?? null, acceptedAssignments.get(orderId) ?? null, `order ${orderId} assignment did not match the API record`);
  });
});
