import { randomUUID } from "node:crypto";

const baseUrl = process.env.API_URL ?? "http://127.0.0.1:3000";
const durationSeconds = Number(process.env.SIM_DURATION_SECONDS ?? 120);
const riderCount = 100;
const restaurantCount = 10;
const orderCount = 300;
const center = { lat: 12.9716, lng: 77.5946 };

if (!Number.isFinite(durationSeconds) || durationSeconds < 5) {
  throw new Error("SIM_DURATION_SECONDS must be at least 5.");
}

async function call(path, { method = "GET", token, body, headers = {} } = {}) {
  const response = await fetch(baseUrl + path, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token ? { authorization: "Bearer " + token } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(30_000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(method + " " + path + " -> " + response.status + ": " + (data?.error?.message ?? "unknown error"));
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

const started = Date.now();
const deadline = started + durationSeconds * 1000;
console.log("Tomato Live simulator · " + baseUrl);
console.log("Seeding " + riderCount + " riders, " + restaurantCount + " kitchens and " + orderCount + " orders…");
const actors = await call("/api/eval/actors", {
  method: "POST",
  body: { riders: riderCount, restaurants: restaurantCount, customers: orderCount, near: center, rider_capacity: 2 }
});
const riders = actors.riders;
const restaurants = actors.restaurants;
const customers = actors.customers;
if (riders.length !== riderCount || restaurants.length !== restaurantCount || customers.length !== orderCount) {
  throw new Error("Evaluation actor counts did not match the requested scenario.");
}

console.log("Creating, paying and marking all 300 orders ready…");
const orderSlots = Array.from({ length: orderCount }, (_, index) => index);
const orders = new Array(orderCount);
await forEachLimit(orderSlots, 20, async (_unused, index) => {
  const customer = customers[index];
  const restaurant = restaurants[index % restaurants.length];
  const delivery = {
    lat: center.lat + 0.010 + (index % 12) * 0.0007,
    lng: center.lng + 0.009 + (index % 9) * 0.0008
  };
  const created = await call("/api/orders", {
    method: "POST",
    token: customer.token,
    headers: { "Idempotency-Key": "sim-" + randomUUID() },
    body: { restaurant_id: restaurant.id, items: [{ name: "Simulator lunch", quantity: 1, unit_price: 249 }], total: 249, delivery }
  });
  const order = { id: created.id, customer, restaurant, delivery, delivered: false };
  orders[index] = order;
  await call("/api/eval/payments/succeed", { method: "POST", token: customer.token, body: { order_id: order.id } });
  await call("/api/orders/" + order.id + "/status", { method: "POST", token: restaurant.token, body: { status: "ACCEPTED" } });
  await call("/api/orders/" + order.id + "/status", { method: "POST", token: restaurant.token, body: { status: "READY" } });
});
if (orders.filter(Boolean).length !== orderCount) throw new Error("Not all 300 orders were created.");
const ordersReadyAt = Date.now();
const seedWithinWindow = ordersReadyAt <= deadline;
console.log("All orders marked ready at t+" + Math.floor((ordersReadyAt - started) / 1000) + "s. Dispatch has " + Math.max(0, Math.floor((deadline - ordersReadyAt) / 1000)) + "s left in the scenario window.");

console.log("Dispatch and rider pings are running inside the " + durationSeconds + "s scenario window.");
const riderState = riders.map((rider) => ({ ...rider, lat: center.lat, lng: center.lng, active: [], peakLoad: 0 }));
const orderById = new Map(orders.map((order) => [order.id, order]));
const assignedRiderByOrder = new Map();
const duplicateAssignments = [];
const capacityViolations = [];
const reconciliationMismatches = [];
let deliveredCount = 0;
let tick = 0;

while (Date.now() < deadline) {
  await forEachLimit(riderState, 25, async (rider, riderIndex) => {
    const finished = [];
    for (const delivery of rider.active) {
      if (delivery.startedTick >= tick) continue;
      delivery.remainingPings--;
      if (delivery.remainingPings <= 0) {
        await call("/api/orders/" + delivery.order.id + "/status", { method: "POST", token: rider.token, body: { status: "DELIVERED" } });
        delivery.order.delivered = true;
        finished.push(delivery);
        deliveredCount++;
      }
    }
    rider.active = rider.active.filter((delivery) => !finished.includes(delivery));

    const offerResponse = await call("/api/riders/" + rider.id + "/offers", { token: rider.token });
    for (const offer of offerResponse.offers || []) {
      const routeOrderIds = offer.order_ids ?? [offer.order_id];
      if (routeOrderIds.length === 0) continue;
      if (new Set(routeOrderIds).size !== routeOrderIds.length) {
        duplicateAssignments.push({ offer_id: offer.offer_id, reason: "duplicate order IDs in one offer" });
        continue;
      }
      if (rider.active.length + routeOrderIds.length > rider.capacity) {
        capacityViolations.push({ rider_id: rider.id, load: rider.active.length, route_orders: routeOrderIds.length, capacity: rider.capacity });
        continue;
      }

      try {
        const accepted = await call("/api/riders/" + rider.id + "/offers/" + offer.offer_id + "/accept", {
          method: "POST",
          token: rider.token
        });
        if (!accepted.accepted) continue;
        const acceptedIds = accepted.order_ids?.length ? accepted.order_ids : routeOrderIds;
        if (rider.active.length + acceptedIds.length > rider.capacity) {
          capacityViolations.push({ rider_id: rider.id, load: rider.active.length, route_orders: acceptedIds.length, capacity: rider.capacity });
        }
        for (const orderId of acceptedIds) {
          const order = orderById.get(orderId);
          if (!order) {
            reconciliationMismatches.push({ order_id: orderId, reason: "accepted order was not created by this simulator" });
            continue;
          }
          const priorRiderId = assignedRiderByOrder.get(orderId);
          if (priorRiderId) {
            duplicateAssignments.push({ order_id: orderId, first_rider_id: priorRiderId, second_rider_id: rider.id });
            continue;
          }
          assignedRiderByOrder.set(orderId, rider.id);
          await call("/api/orders/" + orderId + "/status", { method: "POST", token: rider.token, body: { status: "PICKED_UP" } });
          rider.active.push({ order, remainingPings: 2, startedTick: tick });
        }
        rider.peakLoad = Math.max(rider.peakLoad, rider.active.length);
        if (rider.active.length > rider.capacity) {
          capacityViolations.push({ rider_id: rider.id, load: rider.active.length, capacity: rider.capacity });
        }
      } catch (error) {
        if (!String(error.message).toLowerCase().includes("expired")) throw error;
      }
    }

    const destination = rider.active[0]?.order;
    const angle = tick * 0.2 + riderIndex * 0.31;
    if (destination) {
      rider.lat += (destination.delivery.lat - rider.lat) * 0.24;
      rider.lng += (destination.delivery.lng - rider.lng) * 0.24;
    } else {
      rider.lat = center.lat + Math.sin(angle) * 0.002;
      rider.lng = center.lng + Math.cos(angle) * 0.002;
    }
    await call("/api/riders/" + rider.id + "/location", {
      method: "POST",
      token: rider.token,
      body: { lat: rider.lat, lng: rider.lng, speed_kmh: destination ? 22 : 0 }
    });
  });

  const elapsed = Math.floor((Date.now() - started) / 1000);
  console.log("t+" + String(elapsed).padStart(3, "0") + "s · riders " + riderState.length + " · assigned " + assignedRiderByOrder.size + " · delivered " + deliveredCount);
  tick++;
  const remaining = deadline - Date.now();
  if (remaining > 0) await sleep(Math.min(5000, remaining));
}

const scenarioWindowEndedAt = Date.now();
console.log("Reconciling all order assignments and final statuses with the API…");
let serverAssigned = 0;
let serverDelivered = 0;
await forEachLimit(orders, 30, async (order) => {
  const snapshot = await call("/api/orders/" + order.id + "/status", { token: order.customer.token });
  const assignedRiderId = snapshot.assigned_rider_id;
  const locallyRecordedRiderId = assignedRiderByOrder.get(order.id);
  if (assignedRiderId) serverAssigned++;
  if (snapshot.status === "DELIVERED") serverDelivered++;
  if (assignedRiderId !== locallyRecordedRiderId) {
    reconciliationMismatches.push({
      order_id: order.id,
      api_rider_id: assignedRiderId ?? null,
      simulator_rider_id: locallyRecordedRiderId ?? null
    });
  }
});

const duplicateAssignmentCheck = duplicateAssignments.length === 0 && reconciliationMismatches.length === 0;
const capacityCheck = capacityViolations.length === 0 && riderState.every((rider) => rider.peakLoad <= rider.capacity);
const dispatchCheck = assignedRiderByOrder.size > 0;
const scenarioWithinWindow = scenarioWindowEndedAt <= deadline + 1000;
const summary = {
  scenario_window_seconds: Math.floor((scenarioWindowEndedAt - started) / 1000),
  order_seed_seconds: Math.floor((ordersReadyAt - started) / 1000),
  dispatch_seconds: Math.floor((scenarioWindowEndedAt - ordersReadyAt) / 1000),
  reconciliation_seconds: Math.floor((Date.now() - scenarioWindowEndedAt) / 1000),
  riders: riders.length,
  orders_created: orders.length,
  rider_capacity_total: riders.reduce((sum, rider) => sum + rider.capacity, 0),
  orders_assigned: assignedRiderByOrder.size,
  orders_delivered_by_simulator: deliveredCount,
  orders_delivered_in_api: serverDelivered,
  orders_unassigned_in_api: orders.length - serverAssigned,
  duplicate_assignments: duplicateAssignments.length,
  capacity_violations: capacityViolations.length,
  reconciliation_mismatches: reconciliationMismatches.length,
  dispatch_check: dispatchCheck ? "PASS" : "FAIL",
  two_minute_window_check: scenarioWithinWindow ? "PASS" : "FAIL",
  double_assignment_check: duplicateAssignmentCheck ? "PASS" : "FAIL",
  rider_capacity_check: capacityCheck ? "PASS" : "FAIL"
};
console.log(JSON.stringify(summary, null, 2));
if (!seedWithinWindow || !dispatchCheck || !scenarioWithinWindow || !duplicateAssignmentCheck || !capacityCheck) process.exitCode = 1;

