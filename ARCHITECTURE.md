# Architecture

The deployed product is API-first. The root page is an optional dispatch walkthrough: it creates two nearby evaluation orders, shows their shared rider offer on a map, and follows server-sent tracking updates. The support panel demonstrates M7 against the same order records.

## Runtime shape

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider clients] --> API[Fastify API + JWT + rate limits]
  API --> PG[(PostgreSQL)]
  API --> GEO[(Redis GEO + TTL heartbeats)]
  API --> BUS[Redis Pub/Sub]
  API --> SSE[SSE tracking gateway]
  PG --> Q[(Transactional dispatch_jobs queue)]
  Q --> W[Async dispatch worker]
  W --> GEO
  W --> PG
  W --> BUS
  BUS --> SSE
```

The API and queue worker are modules in one deployable process. The worker polls PostgreSQL and never runs the dispatch search inside an order HTTP handler. If the app is scaled to multiple processes, PostgreSQL `FOR UPDATE SKIP LOCKED` partitions job claims and Redis Pub/Sub fans tracking changes to every gateway process.

## Console and simulation presentation

The optional web console has two separate flows:

- **Real dispatch walkthrough:** local/demo or deployed API actors and orders may enter the production API flow when explicitly started. This flow depends on the Fastify API, PostgreSQL, Redis, the dispatch worker and SSE/tracking routes.
- **Browser-only scale model:** an opt-in 100-rider/200–300-order visualization is a presentation aid, not a backend load test. Starting it makes no API request and creates no backend/test data. It advances modeled ready, assigned/in-transit and delivered states in the browser and shows modeled assigned/delivered, duplicate-assignment and capacity-violation counters.

The model map uses the existing Web Mercator projection approach and can display OSM tiles. Tiles are optional presentation data: loading, tile failure and timeout states are handled as a clearly labeled modeled schematic fallback rather than as real tile coverage or backend observations. The model may sample up to 90 order markers and rider/order overlap can make individual markers indistinguishable. Sampling and overlap must be interpreted as display limitations, not as evidence about the 300 modeled counts or real rider assignments.

This browser model does not implement the PostgreSQL queue, Redis GEO/heartbeats, HTTP worker leases, 30-second offer timeout, or real concurrent locking. The offline CLI model and browser model also do not verify the real 100-rider/300-order integration. Real load evidence requires a separate, isolated PostgreSQL/Redis/API/worker run with `scripts/simulate.mjs` or equivalent and must be documented separately.

## Order and payment lifecycle

```mermaid
stateDiagram-v2
  [*] --> PAYMENT_PENDING
  PAYMENT_PENDING --> PLACED: valid signed payment.succeeded
  PAYMENT_PENDING --> CANCELLED: customer cancel
  PLACED --> ACCEPTED: restaurant accepts
  PLACED --> CANCELLED: customer or restaurant cancels
  ACCEPTED --> READY: restaurant marks ready
  ACCEPTED --> CANCELLED: restaurant cancels
  READY --> PICKED_UP: assigned rider confirms pickup
  READY --> CANCELLED: restaurant cancels before rider accepts
  PICKED_UP --> DELIVERED: assigned rider confirms delivery
```

`POST /api/orders` records an idempotency key and fingerprint under a unique `(customer_id, idempotency_key)` constraint. It creates `PAYMENT_PENDING`, so the restaurant cannot accept an unpaid order. The webhook verifies the timestamped HMAC before writing the payment event. `payment_events.event_id` is a primary key; a replay with altered body content fails. The payment transition and order event are in one transaction.

## Dispatch sequence

1. Restaurant moves an already-paid order to READY. The same SQL transaction inserts a durable queue job scheduled two seconds later so a second ready order can join the route.
2. A worker claims jobs with `FOR UPDATE SKIP LOCKED`, reads the restaurant coordinates, searches Redis GEO inside the configured radius, and discards riders whose TTL heartbeat expired.
3. The worker may pair the order with one other READY order from the same restaurant when both drop-offs are within 1 km and both orders became ready within five minutes. It locks the order rows in ID order and then the candidate rider profile. It counts active deliveries plus unexpired offers under that lock. If capacity remains, it creates one 30-second route offer (one or two order rows) and a batch expiry job in the same transaction.
4. Acceptance locks all order rows in ID order, then the route offers and rider. It checks the offer deadline, every order state, and current reserved capacity again before assigning the route together. Decline and expiry also move all still-open orders in the route back to dispatch together.
5. Expiry or decline releases that rider's reservation and queues the next nearest untried rider. A stale accept at the deadline gets `409 OFFER_EXPIRED`.

### Invariants

- One partial unique index allows one PENDING offer per order.
- A rider row lock serializes capacity reservations across concurrent orders.
- Pending offers count against rider capacity before they are accepted.
- A route batch has at most two orders, shares one restaurant pickup, and reserves both rider capacity slots as one offer.
- An accepted delivery counts against capacity until the order reaches DELIVERED or CANCELLED.
- An offer cannot be accepted once the server-side expiry has passed.
- Queue writes share a transaction with the order transition that requires them.

## Location and ETA

Rider pings overwrite a single GEO member and a TTL heartbeat every five seconds. The API avoids writing a growing SQL location history. Missing heartbeat keys mean offline after 60 seconds; stale GEO members are removed during candidate search. The Redis sorted GEO structure holds current coordinates and enables radius + nearest sorting.

ETA is recalculated from the latest live ping. Before pickup it estimates rider-to-restaurant plus restaurant-to-customer; after pickup it estimates rider-to-customer. Distance uses the Haversine formula, multiplied by a 1.3 urban detour factor and divided by an 18 km/h assumed average city speed. Responses label this `urban_straight_line_estimate`. A road routing adapter can replace this calculation if a provider is available.

## Realtime and support

The track endpoint authorizes the customer, restaurant, assigned rider, or admin, then streams an initial snapshot and later events over SSE. Rider pings publish only for active orders assigned to that rider. The gateway refreshes the authoritative order snapshot and ETA for each event; it does not trust client state.

Support is a small tool-driven service, not a free-form status generator. `get_order_tracking` reads the actual order and live rider state. `classify_dispatch_delay` reads offer expiries, dispatch state, order age, and rider heartbeat. The final answer uses only these values; unknown reasons are stated as unknown. Tool names are saved to `support_audit`.

## Surge and load shedding

For each match attempt, the worker compares recent READY demand with live nearby rider supply. It applies a bounded `1.00x–2.50x` multiplier and surfaces a bonus amount in the offer. This is a dispatch incentive signal; payment to riders is not transferred by this backend. Rate limiting uses Redis and scopes authenticated requests to actor + IP so a 100-rider simulator is not collapsed into one shared IP quota.

## Trade-offs and next step

- PostgreSQL is both the system of record and the durable work queue. This removes a second queue service and preserves the order-to-job commit guarantee. At much higher queue throughput, the same job contract can move to a dedicated broker.
- Redis is the ephemeral location and tracking bus. It is not the order source of truth. If Redis restarts, riders become offline until they send their next heartbeat.
- The console focuses on service health, route assignment, order progress, live ETA, and grounded support. Evaluation actors and orders are created only when the sandbox is started.
- The payment processor is mock-only. Webhook verification and idempotency are real; settlement/refund integrations require a provider account and its credentials.
