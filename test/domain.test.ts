import test from "node:test";
import assert from "node:assert/strict";
import { canTransition } from "../src/domain/order-state.js";
import { distanceKm, etaMinutes } from "../src/domain/geo.js";

test("the payment gate and order state machine reject skipped stages", () => {
  assert.equal(canTransition("PAYMENT_PENDING", "ACCEPTED"), false);
  assert.equal(canTransition("PAYMENT_PENDING", "PLACED"), true);
  assert.equal(canTransition("PLACED", "READY"), false);
  assert.equal(canTransition("PLACED", "ACCEPTED"), true);
  assert.equal(canTransition("READY", "PICKED_UP"), true);
  assert.equal(canTransition("PICKED_UP", "CANCELLED"), false);
  assert.equal(canTransition("DELIVERED", "CANCELLED"), false);
});

test("Haversine distance and urban ETA remain positive and directionally sensible", () => {
  const kitchen = { lat: 12.9716, lng: 77.5946 };
  const nearDoor = { lat: 12.9806, lng: 77.6046 };
  const farDoor = { lat: 13.0116, lng: 77.6346 };
  assert.equal(distanceKm(kitchen, kitchen), 0);
  assert.ok(distanceKm(kitchen, nearDoor) > 0.5);
  assert.ok(etaMinutes(kitchen, kitchen, farDoor, false) > etaMinutes(kitchen, kitchen, nearDoor, false));
  assert.ok(etaMinutes(kitchen, kitchen, nearDoor, true) >= 1);
});
