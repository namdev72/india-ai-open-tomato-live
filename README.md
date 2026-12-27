# Tomato Live Dispatch OS

Tomato Live is a race-safe order dispatch and live-tracking backend for a single city. It includes a compact operations console that runs a full sandbox order against the real API.

For the India AI Open backend challenge, the support copilot combines grounded order tracking, dispatch delay diagnostics, and explicit tool readouts instead of inventing a status.

**Core idea:** payment-gated state transitions feed a durable PostgreSQL queue. A background worker offers each READY order to the nearest online rider who has reserved capacity. A 30 second lease moves timed-out offers forward automatically. Redis GEO handles live proximity while expiring heartbeats make quiet riders go offline without location-table write churn.

## Local product screenshots

The screenshots below are from the locally deployed demo. They are included so evaluators can review the built operator experience without installing or running the project.

### Dispatch operations overview

![Tomato Live dispatch operations overview](docs/screenshots/01-dispatch-overview.png)

The console shows service health, dispatch metrics, the city map, queue state, order journey, live ETA, and the support copilot entry point.

### Live sandbox dispatch

![Tomato Live live sandbox dispatch](docs/screenshots/02-live-dispatch.png)

The live sandbox creates evaluation actors, submits and pays an order, moves it through legal restaurant states, finds and accepts a rider offer, opens live tracking, and exposes the pickup/delivery controls.

### Grounded support copilot

![Tomato Live grounded support copilot](docs/screenshots/03-support-copilot.png)

The copilot combines suggested questions and free-text input with tool readouts. Answers are based on store-policy lookup, live order tracking, dispatch diagnostics, and conservative escalation rather than invented status.

To run the same local visual demo:

```powershell
npm install
npm run demo
```

Then open `http://localhost:3000`. The local demo server is intentionally isolated and does not require PostgreSQL, Redis, Docker, or secrets. The production backend is started with `npm run dev` after configuring PostgreSQL and Redis as described below.

## Run locally

Requirements: Node.js 22+, Docker, and npm.

```powershell
Copy-Item .env.example .env
docker compose up -d
npm install
npm run dev
```

The API starts at `http://localhost:3000`, the dispatch console is `/`, and OpenAPI is at `/docs`. The server applies the database migration on startup. To use the actual payment webhook locally, set `WEBHOOK_SECRET` in `.env` to the value used by your mock provider. Keep `.env` out of Git.

The console's **Run a live sandbox** button creates isolated evaluation actors, creates an order with an idempotency key, runs the evaluation-only mock payment, advances the restaurant state, lets the queue worker find and reserve a rider, accepts the offer, and opens an SSE tracker. Confirm pickup to start simulated 5 second rider pings; confirm delivery to release rider capacity. The evaluation payment helper is only registered when `EVAL_MODE=true` and uses the same idempotent payment processor as the signature-verified webhook.

For the 100-rider / 300-order load scenario, run `npm run simulate` after starting the API with `EVAL_MODE=true`. It creates 100 capacity-2 riders, 10 kitchens, and 300 paid READY orders, then drives rider offer acceptance and moving 5 second location pings for two minutes. Set `API_URL` and optionally `SIM_DURATION_SECONDS` to change the target and run time.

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
| `POST /api/support/ask` | Tool-backed answers for “where is my order?” and “why is it late?”. |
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

`render.yaml` defines a Docker web service, PostgreSQL, and Redis. Create a public GitHub repository, push this project, then create a Render Blueprint from that repository. Set the challenge webhook fixture in Render's secret environment settings and keep `EVAL_MODE=true` for evaluation. Render provides the final live URL after deployment; open `/health` and `/docs` from that URL to check readiness. The console and API share one deployable service; the worker runs as a separate module in that service and claims durable queue rows with `FOR UPDATE SKIP LOCKED`.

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
| Grounded AI support tools | Implemented |
| 100-rider / 300-order simulator | Included |
| Surge-aware assignment and rate limiting | Implemented |
| Batching 2 orders on one route | Not implemented |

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
- `public/` — responsive dispatch console.
- `ARCHITECTURE.md` — component and data-flow diagram, invariants, and trade-offs.
