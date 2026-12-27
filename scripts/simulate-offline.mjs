// Offline concurrency model for environments without PostgreSQL or Redis.
// This validates assignment/capacity invariants only; it does not exercise
// the production SQL locks, Redis GEO queries, or HTTP worker.

const riderCount = 100;
const orderCount = 300;
const riderCapacity = 2;
const scenarioSeconds = 120;
const pingSeconds = 5;
const seedSeconds = 20;

class Mutex {
  constructor() {
    this.locked = false;
    this.waiters = [];
  }

  async run(work) {
    await new Promise((resolve) => {
      if (!this.locked) {
        this.locked = true;
        resolve();
      } else {
        this.waiters.push(resolve);
      }
    });
    try {
      return await work();
    } finally {
      const next = this.waiters.shift();
      if (next) next();
      else this.locked = false;
    }
  }
}

function distanceKm(a, b) {
  const radians = (degrees) => degrees * Math.PI / 180;
  const dLat = radians(b.lat - a.lat);
  const dLng = radians(b.lng - a.lng);
  const lat1 = radians(a.lat);
  const lat2 = radians(b.lat);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

const center = { lat: 12.9716, lng: 77.5946 };
const riders = Array.from({ length: riderCount }, (_, id) => ({
  id: "rider-" + String(id + 1).padStart(3, "0"),
  idNumber: id,
  capacity: riderCapacity,
  location: {
    lat: center.lat + ((id % 10) - 4.5) * 0.0007,
    lng: center.lng + (Math.floor(id / 10) - 4.5) * 0.0007
  },
  active: new Map(),
  lock: new Mutex(),
  peakLoad: 0,
  pings: 0
}));

const orders = Array.from({ length: orderCount }, (_, id) => ({
  id: "order-" + String(id + 1).padStart(3, "0"),
  idNumber: id,
  readyAtTick: seedSeconds / pingSeconds,
  delivery: {
    lat: center.lat + ((id % 20) - 9.5) * 0.00065,
    lng: center.lng + (Math.floor(id / 20) - 7.5) * 0.00065
  },
  assignedRiderId: null,
  assignmentWrites: 0,
  deliveredAtTick: null,
  lock: new Mutex()
}));

let capacityViolations = 0;
let assignmentAttempts = 0;

async function dispatch(order, tick) {
  assignmentAttempts++;
  return order.lock.run(async () => {
    if (order.assignedRiderId) return false;
    const candidates = riders
      .map((rider) => ({ rider, distance: distanceKm(rider.location, order.delivery) }))
      .filter((item) => item.distance <= 5)
      .sort((left, right) => left.distance - right.distance);

    for (const { rider, distance } of candidates) {
      const accepted = await rider.lock.run(async () => {
        if (order.assignedRiderId || rider.active.size >= rider.capacity) return false;
        order.assignedRiderId = rider.id;
        order.assignmentWrites++;
        const tripPings = 4 + ((order.idNumber + rider.idNumber) % 4);
        rider.active.set(order.id, {
          order,
          startedAtTick: tick,
          finishesAtTick: tick + tripPings,
          distance
        });
        rider.peakLoad = Math.max(rider.peakLoad, rider.active.size);
        if (rider.active.size > rider.capacity) capacityViolations++;
        return true;
      });
      if (accepted) return true;
    }
    return false;
  });
}

const wallStarted = performance.now();
const ticks = scenarioSeconds / pingSeconds;
for (let tick = 0; tick <= ticks; tick++) {
  for (const rider of riders) {
    for (const [orderId, trip] of rider.active) {
      if (trip.finishesAtTick <= tick) {
        trip.order.deliveredAtTick = tick;
        rider.active.delete(orderId);
      } else {
        const progress = Math.min(1, (tick - trip.startedAtTick) / (trip.finishesAtTick - trip.startedAtTick));
        rider.location = {
          lat: center.lat + (trip.order.delivery.lat - center.lat) * progress,
          lng: center.lng + (trip.order.delivery.lng - center.lng) * progress
        };
      }
    }
    rider.pings++;
  }

  const readyOrders = orders.filter((order) => order.readyAtTick <= tick && !order.deliveredAtTick);
  // Duplicate queue jobs intentionally race for each order. The order lock
  // models the production invariant that only one assignment can win.
  await Promise.all(readyOrders.flatMap((order) => [dispatch(order, tick), dispatch(order, tick)]));
}

const wallMs = Math.round(performance.now() - wallStarted);
const assignedOrders = orders.filter((order) => order.assignedRiderId);
const deliveredOrders = orders.filter((order) => order.deliveredAtTick !== null);
const duplicateAssignments = orders.filter((order) => order.assignmentWrites > 1).length;
const overCapacityRiders = riders.filter((rider) => rider.peakLoad > rider.capacity).length;
const withinWindow = assignedOrders.length === orderCount && seedSeconds <= scenarioSeconds;

const summary = {
  mode: "offline-model-only",
  scenario_seconds: scenarioSeconds,
  ping_interval_seconds: pingSeconds,
  seed_seconds: seedSeconds,
  riders: riderCount,
  orders: orderCount,
  rider_capacity: riderCapacity,
  dispatch_attempts_including_duplicate_jobs: assignmentAttempts,
  orders_assigned: assignedOrders.length,
  orders_delivered: deliveredOrders.length,
  duplicate_assignments: duplicateAssignments,
  riders_over_capacity: overCapacityRiders,
  capacity_violations: capacityViolations,
  max_rider_load: Math.max(...riders.map((rider) => rider.peakLoad)),
  simulated_rider_location_pings: riders.reduce((sum, rider) => sum + rider.pings, 0),
  two_minute_assignment_check: withinWindow ? "PASS" : "FAIL",
  zero_double_assignment_check: duplicateAssignments === 0 ? "PASS" : "FAIL",
  capacity_check: overCapacityRiders === 0 && capacityViolations === 0 ? "PASS" : "FAIL",
  wall_clock_ms: wallMs,
  limitation: "Model-only result; PostgreSQL, Redis, HTTP API, and production worker were not exercised."
};

console.log(JSON.stringify(summary, null, 2));
if (!withinWindow || duplicateAssignments !== 0 || overCapacityRiders !== 0 || capacityViolations !== 0) {
  process.exitCode = 1;
}
