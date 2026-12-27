# Tomato Live — order dispatch and live tracking backend

Tomato Live assigns ready orders to the nearest available rider, protects rider capacity during concurrent dispatch, and streams order status, rider location, and changing ETA to customers. The root page is a small dispatch walkthrough with a live map, a two-order route demo, and delivery controls. Grounded order support is included as a secondary feature.

**Core idea:** payment-gated state transitions feed a durable PostgreSQL queue. A background worker offers each READY order to the nearest online rider who has reserved capacity. A 30 second lease moves timed-out offers forward automatically. Redis GEO handles live proximity while expiring heartbeats make quiet riders go offline without location-table write churn.

## Dispatch walkthrough

The root page runs an evaluation flow: create disposable riders, restaurant and customers; create two nearby orders; process mock payment; mark both orders ready; wait for a shared rider offer; accept it; then stream the rider and ETA over SSE. Use **Confirm pickup** to start five-second moving location pings and **Confirm delivery** to finish the route. The map uses OpenStreetMap tiles and displays pickup, drop-offs, the rider, and the streamed position. The local demo server keeps its test data in memory; it is for trying the interface and is separate from the PostgreSQL/Redis production API.

To run the local walkthrough:

```powershell
npm install
npm run demo
```

Then open `http://localhost:3000`. The button should show **Local API connected**. The demo server is intentionally isolated and does not require PostgreSQL, Redis, or secrets. The production backend is started with `npm run dev` after configuring PostgreSQL and Redis as described below.

## Run locally

Requirements: Node.js 22.x and npm.

```powershell
npm ci
Copy-Item .env.example .env
# Set DATABASE_URL, REDIS_URL, JWT_SECRET, and WEBHOOK_SECRET in .env.
npm run dev
```

The API starts at `http://localhost:3000`, the dispatch walkthrough is `/`, and OpenAPI is at `/docs`. Use any accessible PostgreSQL and Redis services; Docker is not required. The server applies database migrations on startup. To use the payment webhook locally, set `WEBHOOK_SECRET` in `.env` to the value used by your mock provider. Keep `.env` out of Git.

The dispatch walkthrough uses the evaluation actor and payment hooks. Those production API hooks are registered only when `EVAL_MODE=true`; the payment helper uses the same idempotent processor as the signature-verified webhook.

Dispatch waits two seconds after an order becomes READY to catch a second order from the same restaurant. It can offer two orders as one route when their drop-offs are within 1 km and both became READY within five minutes. The rider must have room for both orders. The rider accepts or declines the route as a unit; each order then keeps its own status and tracking stream.

For the 100-rider / 300-order load scenario, run `npm run simulate` after starting the API with `EVAL_MODE=true`. Its two-minute clock includes actor and order seeding, then rider offer acceptance and moving 5 second location pings. At the end it reconciles every order's assigned rider with the API, measures capacity violations and duplicate assignments, and exits nonzero if the setup misses its window or a check fails. Set `API_URL` and optionally `SIM_DURATION_SECONDS` to change the target and run time.

Without PostgreSQL or Redis, `npm run simulate:offline` runs a fast in-memory concurrency model with 100 riders, 300 orders, duplicate queue jobs, capacity two, and virtual five-second pings. It checks single assignment and capacity invariants. Its PASS result is model-only; it does not validate the production worker, SQL locking, Redis GEO, or actual two-minute API throughput.
### Opt-in browser scale model

The console also includes a separate opt-in, browser-only 100-rider visualization for 200, 250, or 300 modeled orders. It starts only from the **Start 100-rider model** control and creates no API requests or backend/test data. Its modeled flow matches ready orders to nearby available riders, limits rider load to the model's capacity, advances assigned trips toward delivery, and reports modeled assigned/delivered, duplicate-assignment, and capacity-violation counts.

The browser model uses a responsive projected map. OSM tiles are optional display tiles: it first shows a loading state, can switch to a clearly labeled schematic fallback if tiles fail or time out, and otherwise projects the modeled points over loaded tiles using the same Web Mercator coordinate approach as the existing tracking map. Up to 90 order markers are sampled in the map, and rider/marker overlap is possible; these dots are not a claim that every counted order or rider has an individually distinguishable marker. The model has no PostgreSQL, Redis, dispatch worker, offer lease, or HTTP/queue concurrency semantics and must not be presented as backend load evidence. The real API runner is `scripts/simulate.mjs`; the real 100-rider/300-order integration/load run is not verified by this browser model.


## Required API contract

All application errors use `{ "error": { "code", "message", "details?", "request_id" } }`. Protected routes use `Authorization: Bearer <JWT>`; roles are `customer`, `restaurant`, `rider`, and `admin`.

| Method and path | Behavior |
| --- | --- |
| `POST /api/auth/register` | Create a customer, restaurant (include lat/lng), or rider (optional capacity) account. |
| `POST /api/auth/login` | Return a signed 24 hour JWT. |
| `POST /api/orders` | Customer order creation. Requires `Idempotency-Key`; creates `PAYMENT_PENDING`. |
| `GET /api/orders/:id/status` | Read the current order state and total. |
| `POST /api/orders/:id/status` | Legal state transition. Restaurant accepts/marks ready; the assigned rider confirms pickup/delivery. |
| `POST /api/riders/:id/location` | Rider heartbeat and coordinates. Send every 5 seconds. |
| `GET /api/riders/:id/offers` | Current unexpired offers for a rider. |
| `POST /api/riders/:id/offers/accept` | Accept `{ "offer_id": "..." }` before the 30 second lease expires. |
| `POST /api/riders/:id/offers/:offerId/decline` | Decline and immediately queue the next candidate. |
| `GET /api/orders/:id/track` | Server-Sent Events with an initial snapshot and refreshed order/ETA events. |
| `POST /api/payments/webhook` | HMAC-signed `payment.succeeded` event; requires matching order amount. |
| `POST /api/support/ask` | Order status, purchased-item and store-policy answers; uncertain or sensitive cases create an open handoff. |
| `GET /api/support/handoffs` | List open human review cases (admin role). |
| `POST /api/support/handoffs/:id/resolve` | Record an admin resolution for an open case. |
| `POST /api/eval/actors` | Evaluation actors, only when `EVAL_MODE=true`. |

Create order body example:

```json
{
  "restaurant_id": "<restaurant UUID>",
  "items": [{ "name": "Basil paneer bowl", "quantity": 1, "unit_price": 349 }],
  "total": 349,
  "delivery": { "lat": 12.99, "lng": 77.61 }
}
```

The response includes `id`, `status`, and `total`. A successful payment webhook moves the order to `PLACED`; the restaurant then moves it through `ACCEPTED` and `READY`. A READY order enters the queue. The order remains READY after rider acceptance; `assigned_rider_id` records the assignment, and only that rider can move it to `PICKED_UP` and `DELIVERED`.

### Payment webhook signing

The signature is `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>` where the HMAC message is `<t>.<exact raw request body>`. Timestamps older than five minutes, invalid signatures, amount mismatches, and event replays with changed content are rejected. Webhook event IDs are unique. A valid payment arriving after cancellation is acknowledged and returned with `refund_required: true`, while the order remains cancelled. Set `WEBHOOK_SECRET` in the deployment's secret manager; it is deliberately not stored in this repository.

Example event:

```json
{"id":"evt_123","type":"payment.succeeded","data":{"order_id":"<order UUID>","amount":349}}
```

Use `npm run sign:webhook -- <order-uuid> <amount-in-INR>` to print an exact raw body and signature header using the local `.env` secret.

## Evaluation hooks

`POST /api/eval/actors` accepts the exact hook shape:

```json
{"riders":7,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}
```

It returns `riders: [{id,token,capacity}]`, `restaurants: [{id,token}]`, and `customers: [{id,token}]`. Test deployment must set `EVAL_MODE=true`. To satisfy the brief's webhook fixture, configure `WEBHOOK_SECRET` in the host's secret settings to the challenge-provided value. Never put it in a committed `.env` file.

## Configuration

See [.env.example](.env.example). Required at startup: `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET` (at least 32 characters), and `WEBHOOK_SECRET`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | HTTP listener. |
| `EVAL_MODE` | `false` | Enables test actor and sandbox-payment hooks. |
| `DISPATCH_RADIUS_KM` | `5` | Redis GEO search radius. |
| `OFFER_TTL_SECONDS` | `30` | Rider offer lease duration. |
| `LOCATION_TTL_SECONDS` | `60` | Offline threshold for rider heartbeats. |
| `ALLOWED_ORIGIN` | `*` | CORS origin or comma-separated allowlist. |

## Deployment

`render.yaml` defines a native Node web service, managed PostgreSQL, and a private Render Key Value service for Redis. Docker is not required. The Blueprint builds with `npm ci --include=dev && npm run build` and starts with `npm start`. Create a public GitHub repository, push this project, then create a Render Blueprint from that repository. Set the challenge webhook fixture in Render's secret environment settings and keep `EVAL_MODE=true` for evaluation. Render provides the final live URL after deployment; open `/health` and `/docs` from that URL to check readiness. The dispatch console and API share one deployable service; the worker runs as a separate module in that service and claims durable queue rows with `FOR UPDATE SKIP LOCKED`.

For production use after evaluation, switch `EVAL_MODE=false`, restrict `ALLOWED_ORIGIN`, rotate both secrets, and provide a real payment provider. The current ETA uses a clearly labeled urban-adjusted straight-line estimate; a road-routing provider can be added behind the `etaMinutes` module without changing the order API.

## Tests

`npm test` runs the state-machine and ETA unit tests. The dispatch race integration test is opt-in and expects a running API with `EVAL_MODE=true`:

```powershell
$env:RUN_INTEGRATION = "true"
$env:API_URL = "http://localhost:3000"
npm test
```

## Submission readiness

### Test logins

The normal `/api/auth/register` and `/api/auth/login` routes create customer, restaurant, rider, and admin JWT sessions. Evaluation actors created by `POST /api/eval/actors` are isolated and disposable; their returned tokens are the test logins for the load run. No shared challenge credentials are stored in this repository.

### Feature status

| Area | Status |
| --- | --- |
| Auth and role enforcement | Implemented |
| Order state machine and idempotency | Implemented |
| Redis GEO and heartbeat offline detection | Implemented |
| Durable concurrent dispatch and 30-second offers | Implemented; requires PostgreSQL/Redis integration run |
| SSE tracking and ETA | Implemented |
| Signed, idempotent payment webhook | Implemented |
| Grounded support tools and durable human handoff queue | Implemented |
| 100-rider / 300-order simulator | Included; assignment and capacity checks are measured and reconciled with API state |
| Surge-aware assignment and rate limiting | Implemented |
| Batching 2 orders on one route | Implemented for same-restaurant orders with drop-offs within 1 km and a five-minute ready window |

### AI usage log

AI-assisted tools were used for implementation drafting, test scaffolding, documentation, and code review. Final architecture, state transitions, concurrency controls, and repository changes were inspected and edited in this project; the submitter is responsible for understanding and operating the deployed system.

## Engineering notes

- **Double assignment:** the worker locks the order row before creating an offer; it locks the rider profile before reserving capacity. A partial unique index permits only one pending offer per order. Acceptance and timeout processing serialize on the same order row.
- **Late accepts:** accept checks `expires_at` while holding the offer lock. At or after expiry it marks the offer expired, queues the next rider, and returns `409 OFFER_EXPIRED`.
- **Location scale:** each ping updates one Redis GEO member and one TTL heartbeat key. Rider coordinates are not appended to a SQL history table. GEO results are filtered against live heartbeat keys; stale candidates are removed as they are encountered.
- **Queue durability:** order READY transition and dispatch job insertion commit together in PostgreSQL. Worker claims use `SKIP LOCKED`, leases recover jobs after a process crash, and failures retry with a bounded attempt count.
- **Grounded support:** support calls `get_order_tracking` and (for delay questions) `classify_dispatch_delay`; those tool results are audited. The response never invents a status or ETA.
- **Surge:** local ready-order pressure relative to online nearby rider supply scales an offer multiplier up to 2.5x. Offers expose the multiplier and calculated bonus so an operator can explain why the dispatch incentive changed.
- **Rate limits:** Redis-backed per-actor limits protect high-volume routes while allowing every simulator rider its own request budget.

## Project map

- `src/api.ts` — auth, order, rider, payment, tracking, and support endpoints.
- `src/dispatch-worker.ts` — durable async dispatch queue and offer expiry worker.
- `src/domain/` — transition rules and ETA math.
- `src/schema.ts`, `migrations/` — startup schema and indexes.
- `public/` — dispatch console, live map, and secondary order support.
- `ARCHITECTURE.md` — component and data-flow diagram, invariants, and trade-offs.
