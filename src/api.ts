import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { config } from "./config.js";
import { db, inTransaction, redis } from "./db.js";
import { AppError } from "./domain/errors.js";
import { authenticate, parse, type Role } from "./auth.js";
import { publishTrackEvent, subscribeOrder } from "./events.js";
import { enqueueDispatch } from "./queue.js";
import { trackingSnapshot } from "./tracking.js";

const uuid = z.string().uuid();
const point = z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) });
const orderStatus = z.enum(["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]);
const isoNow = () => new Date().toISOString();

const supportPolicies = [
  { id: "cancellation", keywords: ["cancel", "cancellation"], answer: "Orders can be cancelled while they are in the PLACED state. Once a restaurant accepts preparation, cancellation and refund eligibility depend on the restaurant and order status; the app does not promise a refund automatically." },
  { id: "refund", keywords: ["refund", "money back", "charged"], answer: "Refunds are assessed against the order and payment records. Missing items, incorrect charges, and delivered-order issues require a support review rather than an automatic refund promise." },
  { id: "allergy", keywords: ["allergy", "allergic", "ingredient"], answer: "Allergen and ingredient questions should be confirmed directly with the restaurant before ordering. The app cannot guarantee allergen safety from menu text alone." },
  { id: "address", keywords: ["address", "change address", "location"], answer: "An address change may be possible before a rider is assigned. After pickup, changing the drop-off should be handled through support and rider safety procedures." }
];

function sendToken(app: FastifyInstance, user: { id: string; role: Role; email: string }) {
  const token = app.jwt.sign({ sub: user.id, role: user.role, email: user.email }, { expiresIn: "24h" });
  return { token, token_type: "Bearer", expires_in: 86_400, user: { id: user.id, name: (user as { name?: string }).name, email: user.email, role: user.role } };
}

async function getOrderForUser(orderId: string, user: { sub: string; role: Role }) {
  const result = await db.query(
    `SELECT o.id, o.customer_id, o.restaurant_id, o.assigned_rider_id, o.status,
            o.total_minor, o.currency, o.created_at, o.updated_at
       FROM orders o WHERE o.id = $1`, [orderId]
  );
  const order = result.rows[0];
  if (!order) throw new AppError("ORDER_NOT_FOUND", "That order does not exist.", 404);
  const allowed = user.role === "admin" || order.customer_id === user.sub || order.restaurant_id === user.sub || order.assigned_rider_id === user.sub;
  if (!allowed) throw new AppError("FORBIDDEN", "You do not have access to this order.", 403);
  return order;
}

async function insertStatusEvent(client: import("pg").PoolClient, orderId: string, status: string, actorId: string): Promise<void> {
  await client.query(
    "INSERT INTO order_events(order_id, type, status, data) VALUES ($1, 'STATUS_CHANGED', $2, $3::jsonb)",
    [orderId, status, JSON.stringify({ actor_id: actorId })]
  );
}

const paymentEventSchema = z.object({ id: z.string().min(1).max(200), type: z.literal("payment.succeeded"), data: z.object({ order_id: uuid, amount: z.number().positive().max(1_000_000) }) });
async function acceptPaymentEvent(body: z.infer<typeof paymentEventSchema>, rawBody: string) {
  const amountMinor = Math.round(body.data.amount * 100);
  const result = await inTransaction(async (client) => {
    const orderResult = await client.query("SELECT id,status,total_minor FROM orders WHERE id=$1 FOR UPDATE", [body.data.order_id]);
    const order = orderResult.rows[0];
    if (!order) throw new AppError("ORDER_NOT_FOUND", "The payment references an unknown order.", 404);
    if (Number(order.total_minor) !== amountMinor) throw new AppError("PAYMENT_AMOUNT_MISMATCH", "Payment amount does not match the order total.", 409);
    const inserted = await client.query(
      `INSERT INTO payment_events(event_id,order_id,event_type,amount_minor,payload_hash)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
      [body.id, body.data.order_id, body.type, amountMinor, createHash("sha256").update(rawBody).digest("hex")]
    );
    if (!inserted.rowCount) {
      const prior = await client.query("SELECT order_id,payload_hash FROM payment_events WHERE event_id=$1", [body.id]);
      if (prior.rows[0]?.order_id !== body.data.order_id || prior.rows[0]?.payload_hash !== createHash("sha256").update(rawBody).digest("hex")) {
        throw new AppError("PAYMENT_EVENT_CONFLICT", "This payment event ID was replayed with different content.", 409);
      }
      return { duplicate: true, order_id: order.id, status: order.status };
    }
    if (order.status === "PAYMENT_PENDING") {
      await client.query("UPDATE orders SET status='PLACED', paid_at=now(), updated_at=now() WHERE id=$1", [order.id]);
      await insertStatusEvent(client, order.id, "PLACED", "payment-webhook");
      return { duplicate: false, order_id: order.id, status: "PLACED" };
    }
    if (order.status === "CANCELLED") {
      await client.query("INSERT INTO order_events(order_id,type,data) VALUES ($1,'PAYMENT_AFTER_CANCEL',$2::jsonb)", [order.id, JSON.stringify({ payment_event_id: body.id, amount_minor: amountMinor })]);
      return { duplicate: false, order_id: order.id, status: "CANCELLED", refund_required: true };
    }
    return { duplicate: true, order_id: order.id, status: order.status };
  });
  if (result.status === "PLACED" && !result.duplicate) await publishTrackEvent({ type: "order.status", order_id: result.order_id, at: isoNow(), data: { status: "PLACED" } });
  return result;
}

export async function registerApi(app: FastifyInstance): Promise<void> {
  app.get("/health", { schema: { tags: ["system"], summary: "Readiness check", security: [] } }, async (_request, reply) => {
    try {
      await db.query("SELECT 1");
      await redis.ping();
      return { status: "ok", services: { postgres: "up", redis: "up" }, time: isoNow() };
    } catch {
      return reply.code(503).send({ status: "degraded", services: { postgres: "unknown", redis: "unknown" } });
    }
  });

  app.post("/api/auth/register", {
    schema: {
      tags: ["auth"], summary: "Create a customer, restaurant, or rider account", security: [],
      body: {
        oneOf: [
          { type: "object", required: ["name", "email", "password", "role"], properties: { name: { type: "string" }, email: { type: "string", format: "email" }, password: { type: "string", minLength: 8 }, role: { const: "customer" } } },
          { type: "object", required: ["name", "email", "password", "role", "lat", "lng"], properties: { name: { type: "string" }, email: { type: "string", format: "email" }, password: { type: "string", minLength: 8 }, role: { const: "restaurant" }, lat: { type: "number" }, lng: { type: "number" } } },
          { type: "object", required: ["name", "email", "password", "role"], properties: { name: { type: "string" }, email: { type: "string", format: "email" }, password: { type: "string", minLength: 8 }, role: { const: "rider" }, capacity: { type: "integer", minimum: 1, maximum: 10 } } }
        ]
      },
      response: { 201: { type: "object", properties: { token: { type: "string" }, token_type: { type: "string" }, user: { type: "object" } } } }
    }
  }, async (request, reply) => {
    const body = parse(z.discriminatedUnion("role", [
      z.object({ role: z.literal("customer"), name: z.string().trim().min(1).max(100), email: z.string().email().max(254), password: z.string().min(8).max(128) }),
      z.object({ role: z.literal("restaurant"), name: z.string().trim().min(1).max(100), email: z.string().email().max(254), password: z.string().min(8).max(128), ...point.shape }),
      z.object({ role: z.literal("rider"), name: z.string().trim().min(1).max(100), email: z.string().email().max(254), password: z.string().min(8).max(128), capacity: z.number().int().min(1).max(10).default(1) })
    ]), request.body);
    const email = body.email.toLowerCase();
    const passwordHash = await bcrypt.hash(body.password, 12);
    try {
      const user = await inTransaction(async (client) => {
        const created = await client.query(
          "INSERT INTO users(role, name, email, password_hash) VALUES ($1, $2, $3, $4) RETURNING id, role, name, email",
          [body.role, body.name, email, passwordHash]
        );
        const row = created.rows[0];
        if (body.role === "restaurant") await client.query("INSERT INTO restaurant_profiles(user_id, lat, lng) VALUES ($1, $2, $3)", [row.id, body.lat, body.lng]);
        if (body.role === "rider") await client.query("INSERT INTO rider_profiles(user_id, capacity) VALUES ($1, $2)", [row.id, body.capacity]);
        return row;
      });
      return reply.code(201).send(sendToken(app, user));
    } catch (error) {
      if ((error as { code?: string }).code === "23505") throw new AppError("EMAIL_IN_USE", "An account with that email already exists.", 409);
      throw error;
    }
  });

  app.post("/api/auth/login", {
    schema: {
      tags: ["auth"], summary: "Sign in and receive a JWT", security: [],
      body: { type: "object", required: ["email", "password"], properties: { email: { type: "string", format: "email" }, password: { type: "string" } } }
    }
  }, async (request) => {
    const body = parse(z.object({ email: z.string().email(), password: z.string().min(1).max(128) }), request.body);
    const result = await db.query("SELECT id, role, name, email, password_hash FROM users WHERE email = $1", [body.email.toLowerCase()]);
    const user = result.rows[0];
    if (!user || !(await bcrypt.compare(body.password, user.password_hash))) throw new AppError("INVALID_CREDENTIALS", "Email or password is incorrect.", 401);
    return sendToken(app, user);
  });

  app.post("/api/eval/actors", {
    schema: {
      tags: ["evaluation"], summary: "Create isolated test actors (enabled only with EVAL_MODE=true)", security: [],
      body: { type: "object", required: ["riders", "restaurants", "customers", "near", "rider_capacity"], properties: {
        riders: { type: "integer", minimum: 0, maximum: 500 }, restaurants: { type: "integer", minimum: 0, maximum: 100 }, customers: { type: "integer", minimum: 0, maximum: 500 },
        near: { type: "object", required: ["lat", "lng"], properties: { lat: { type: "number" }, lng: { type: "number" } } }, rider_capacity: { type: "integer", minimum: 1, maximum: 10 }
      } }
    }
  }, async (request, reply) => {
    if (!config.EVAL_MODE) throw new AppError("NOT_FOUND", "Not found.", 404);
    const body = parse(z.object({
      riders: z.number().int().min(0).max(500), restaurants: z.number().int().min(0).max(100), customers: z.number().int().min(0).max(500), near: point, rider_capacity: z.number().int().min(1).max(10)
    }), request.body);
    const actors: { riders: Array<{ id: string; token: string; capacity: number }>; restaurants: Array<{ id: string; token: string }>; customers: Array<{ id: string; token: string }> } = { riders: [], restaurants: [], customers: [] };
    const seedPassword = await bcrypt.hash(randomUUID(), 4);
    const stamp = randomUUID().slice(0, 8);
    await inTransaction(async (client) => {
      for (let i = 0; i < body.riders; i++) {
        const user = (await client.query("INSERT INTO users(role,name,email,password_hash) VALUES ('rider',$1,$2,$3) RETURNING id,email", [`Eval Rider ${i + 1}`, `eval-${stamp}-rider-${i}@tomato.invalid`, seedPassword])).rows[0];
        await client.query("INSERT INTO rider_profiles(user_id,capacity) VALUES ($1,$2)", [user.id, body.rider_capacity]);
        actors.riders.push({ id: user.id, token: app.jwt.sign({ sub: user.id, role: "rider", email: user.email }, { expiresIn: "24h" }), capacity: body.rider_capacity });
      }
      for (let i = 0; i < body.restaurants; i++) {
        const user = (await client.query("INSERT INTO users(role,name,email,password_hash) VALUES ('restaurant',$1,$2,$3) RETURNING id,email", [`Eval Kitchen ${i + 1}`, `eval-${stamp}-restaurant-${i}@tomato.invalid`, seedPassword])).rows[0];
        await client.query("INSERT INTO restaurant_profiles(user_id,lat,lng) VALUES ($1,$2,$3)", [user.id, body.near.lat + i * 0.0002, body.near.lng + i * 0.0002]);
        actors.restaurants.push({ id: user.id, token: app.jwt.sign({ sub: user.id, role: "restaurant", email: user.email }, { expiresIn: "24h" }) });
      }
      for (let i = 0; i < body.customers; i++) {
        const user = (await client.query("INSERT INTO users(role,name,email,password_hash) VALUES ('customer',$1,$2,$3) RETURNING id,email", [`Eval Customer ${i + 1}`, `eval-${stamp}-customer-${i}@tomato.invalid`, seedPassword])).rows[0];
        actors.customers.push({ id: user.id, token: app.jwt.sign({ sub: user.id, role: "customer", email: user.email }, { expiresIn: "24h" }) });
      }
    });
    if (actors.riders.length) {
      const pipeline = redis.pipeline();
      actors.riders.forEach((rider, i) => {
        const angle = i * 2.399963;
        const offset = Math.sqrt(i) * 0.00025;
        const lat = body.near.lat + Math.sin(angle) * offset;
        const lng = body.near.lng + Math.cos(angle) * offset;
        pipeline.geoadd("riders:geo", lng, lat, rider.id);
        pipeline.set(`rider:live:${rider.id}`, JSON.stringify({ lat, lng, updated_at: isoNow() }), "EX", config.LOCATION_TTL_SECONDS);
      });
      await pipeline.exec();
    }
    return reply.code(201).send(actors);
  });

  app.post("/api/orders", {
    schema: {
      tags: ["orders"], summary: "Create an idempotent order; payment is required before it is placed",
      headers: { type: "object", required: ["idempotency-key"], properties: { "idempotency-key": { type: "string", minLength: 1, maxLength: 200 } } },
      body: { type: "object", required: ["restaurant_id", "total", "delivery"], properties: {
        restaurant_id: { type: "string", format: "uuid" }, items: { type: "array", minItems: 1, items: { type: "object" } }, total: { type: "number", exclusiveMinimum: 0 },
        delivery: { type: "object", required: ["lat", "lng"], properties: { lat: { type: "number" }, lng: { type: "number" } } }, notes: { type: "string" }
      } },
      response: { 201: { type: "object", properties: { id: { type: "string" }, status: { type: "string" }, total: { type: "number" } } } }
    }
  }, async (request, reply) => {
    const user = await authenticate(request, reply, ["customer"]);
    const body = parse(z.object({
      restaurant_id: uuid, items: z.array(z.object({ name: z.string().min(1).max(120), quantity: z.number().int().min(1).max(100), unit_price: z.number().nonnegative() }).passthrough()).max(100).default([]),
      total: z.number().positive().max(1_000_000).refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, "Use at most two decimal places."),
      delivery: point, notes: z.string().max(500).optional()
    }), request.body);
    const idempotencyKey = request.headers["idempotency-key"];
    if (typeof idempotencyKey !== "string" || idempotencyKey.length < 1 || idempotencyKey.length > 200) throw new AppError("VALIDATION_ERROR", "A valid Idempotency-Key header is required.", 400);
    const restaurant = await db.query("SELECT 1 FROM users WHERE id = $1 AND role = 'restaurant'", [body.restaurant_id]);
    if (!restaurant.rowCount) throw new AppError("RESTAURANT_NOT_FOUND", "That restaurant does not exist.", 404);
    const totalMinor = Math.round(body.total * 100);
    const fingerprint = createHash("sha256").update(JSON.stringify({ ...body, total: totalMinor })).digest("hex");
    const result = await inTransaction(async (client) => {
      const inserted = await client.query(
        `INSERT INTO orders(customer_id,restaurant_id,status,total_minor,items,notes,delivery_lat,delivery_lng,idempotency_key,idempotency_fingerprint)
         VALUES ($1,$2,'PAYMENT_PENDING',$3,$4::jsonb,$5,$6,$7,$8,$9)
         ON CONFLICT (customer_id,idempotency_key) DO NOTHING
         RETURNING id,status,total_minor,currency,updated_at`,
        [user.sub, body.restaurant_id, totalMinor, JSON.stringify(body.items), body.notes ?? null, body.delivery.lat, body.delivery.lng, idempotencyKey, fingerprint]
      );
      let row = inserted.rows[0];
      if (!row) {
        const existing = await client.query("SELECT id,status,total_minor,currency,updated_at,idempotency_fingerprint FROM orders WHERE customer_id=$1 AND idempotency_key=$2", [user.sub, idempotencyKey]);
        row = existing.rows[0];
        if (row.idempotency_fingerprint !== fingerprint) throw new AppError("IDEMPOTENCY_CONFLICT", "This idempotency key was already used with different order details.", 409);
      } else {
        await insertStatusEvent(client, row.id, "PAYMENT_PENDING", user.sub);
      }
      return row;
    });
    return reply.code(201).send({ id: result.id, status: result.status, total: Number(result.total_minor) / 100, currency: result.currency, updated_at: new Date(result.updated_at).toISOString() });
  });

  app.get("/api/orders/:id/status", {
    schema: { tags: ["orders"], summary: "Read order status", params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } }
  }, async (request, reply) => {
    const user = await authenticate(request, reply);
    const { id } = parse(z.object({ id: uuid }), request.params);
    const order = await getOrderForUser(id, user);
    return { id: order.id, status: order.status, total: Number(order.total_minor) / 100, currency: order.currency, assigned_rider_id: order.assigned_rider_id, updated_at: new Date(order.updated_at).toISOString() };
  });

  app.get("/api/orders/:id", {
    schema: { tags: ["orders"], summary: "Read the required order summary contract", params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } }
  }, async (request, reply) => {
    const response = await app.inject({
      method: "GET",
      url: `/api/orders/${(request.params as { id: string }).id}/status`,
      headers: request.headers.authorization ? { authorization: request.headers.authorization } : {}
    });
    reply.code(response.statusCode);
    return response.json();
  });

  app.post("/api/orders/:id/status", {
    schema: { tags: ["orders"], summary: "Advance an order through its legal state machine", params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } }, body: { type: "object", required: ["status"], properties: { status: { type: "string", enum: ["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"] } } } }
  }, async (request, reply) => {
    const user = await authenticate(request, reply);
    const { id } = parse(z.object({ id: uuid }), request.params);
    const body = parse(z.object({ status: orderStatus }), request.body);
    const updated = await inTransaction(async (client) => {
      const result = await client.query("SELECT * FROM orders WHERE id=$1 FOR UPDATE", [id]);
      const order = result.rows[0];
      if (!order) throw new AppError("ORDER_NOT_FOUND", "That order does not exist.", 404);
      const ownsCustomer = user.role === "customer" && order.customer_id === user.sub;
      const ownsRestaurant = user.role === "restaurant" && order.restaurant_id === user.sub;
      const assignedRider = user.role === "rider" && order.assigned_rider_id === user.sub;
      if (!(user.role === "admin" || ownsCustomer || ownsRestaurant || assignedRider)) throw new AppError("FORBIDDEN", "You do not have access to this order.", 403);
      if (ownsCustomer && body.status !== "CANCELLED") throw new AppError("FORBIDDEN", "Customers can only cancel their own order.", 403);
      if (ownsCustomer && !["PAYMENT_PENDING", "PLACED"].includes(order.status)) throw new AppError("CANCELLATION_CLOSED", "Customers can cancel only before the restaurant accepts.", 409);
      if (ownsRestaurant && !["ACCEPTED", "READY", "CANCELLED"].includes(body.status)) throw new AppError("FORBIDDEN", "Restaurants can accept, mark ready, or cancel orders.", 403);
      if (ownsRestaurant && body.status === "CANCELLED" && order.assigned_rider_id) throw new AppError("CANCELLATION_CLOSED", "The rider has accepted this delivery; contact dispatch to resolve it.", 409);
      if (assignedRider && !["PICKED_UP", "DELIVERED"].includes(body.status)) throw new AppError("FORBIDDEN", "Riders can only confirm pickup and delivery.", 403);
      const { canTransition } = await import("./domain/order-state.js");
      if (!canTransition(order.status, body.status)) throw new AppError("INVALID_ORDER_TRANSITION", `Cannot move an order from ${order.status} to ${body.status}.`, 409);
      if (body.status === "PICKED_UP" && !order.assigned_rider_id) throw new AppError("RIDER_NOT_ASSIGNED", "A rider must accept the offer before pickup.", 409);
      await client.query("UPDATE orders SET status=$2, updated_at=now() WHERE id=$1", [id, body.status]);
      await insertStatusEvent(client, id, body.status, user.sub);
      if (body.status === "READY") await enqueueDispatch(client, id, 2);
      if (body.status === "CANCELLED") await client.query("UPDATE dispatch_offers SET status='EXPIRED',responded_at=now() WHERE order_id=$1 AND status='PENDING'", [id]);
      return { id, status: body.status, total: Number(order.total_minor) / 100, currency: order.currency };
    });
    await publishTrackEvent({ type: "order.status", order_id: id, at: isoNow(), data: { status: updated.status } });
    if (updated.status === "DELIVERED" || updated.status === "CANCELLED") {
      if (updated.status === "DELIVERED") await redis.srem(`rider:orders:${user.sub}`, id);
    }
    return updated;
  });

  app.post("/api/payments/webhook", {
    schema: { tags: ["payments"], summary: "Verify and process a signed payment.succeeded event", security: [], headers: { type: "object", properties: { "x-signature": { type: "string" } } }, body: { type: "object" } }
  }, async (request) => {
    const signature = request.headers["x-signature"];
    const parsedSignature = typeof signature === "string" ? /^t=(\d+),v1=([a-f0-9]{64})$/i.exec(signature.trim()) : null;
    if (!parsedSignature || !request.rawBody) throw new AppError("INVALID_WEBHOOK_SIGNATURE", "Webhook signature is missing or invalid.", 401);
    const timestamp = Number(parsedSignature[1]);
    if (!Number.isFinite(timestamp) || Math.abs(Date.now() / 1000 - timestamp) > 300) throw new AppError("WEBHOOK_EXPIRED", "Webhook timestamp is outside the accepted five minute window.", 401);
    const expected = createHmac("sha256", config.WEBHOOK_SECRET).update(`${parsedSignature[1]}.${request.rawBody}`).digest();
    const received = Buffer.from(parsedSignature[2]!, "hex");
    if (received.length !== expected.length || !timingSafeEqual(received, expected)) throw new AppError("INVALID_WEBHOOK_SIGNATURE", "Webhook signature did not match.", 401);
    const body = parse(paymentEventSchema, request.body);
    const result = await acceptPaymentEvent(body, request.rawBody);
    return { received: true, duplicate: result.duplicate, order_id: result.order_id, status: result.status, ...(result.refund_required ? { refund_required: true } : {}) };
  });

  app.post("/api/eval/payments/succeed", {
    schema: { tags: ["evaluation"], summary: "Complete the mock payment in the browser sandbox", description: "Only available when EVAL_MODE=true. The route is customer authenticated and calls the same idempotent payment processor as the signed webhook.", body: { type: "object", required: ["order_id"], properties: { order_id: { type: "string", format: "uuid" } } } }
  }, async (request, reply) => {
    if (!config.EVAL_MODE) throw new AppError("NOT_FOUND", "Not found.", 404);
    const user = await authenticate(request, reply, ["customer"]);
    const { order_id: orderId } = parse(z.object({ order_id: uuid }), request.body);
    const order = await db.query("SELECT id,customer_id,total_minor FROM orders WHERE id=$1", [orderId]);
    if (!order.rows[0] || order.rows[0].customer_id !== user.sub) throw new AppError("ORDER_NOT_FOUND", "That order does not exist for this account.", 404);
    const event = { id: `sandbox_${randomUUID()}`, type: "payment.succeeded" as const, data: { order_id: orderId, amount: Number(order.rows[0].total_minor) / 100 } };
    const result = await acceptPaymentEvent(event, JSON.stringify(event));
    return { received: true, mock: true, order_id: result.order_id, status: result.status };
  });

  app.post("/api/riders/:id/location", {
    schema: { tags: ["riders"], summary: "Write a rider heartbeat and current position", params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } }, body: { type: "object", required: ["lat", "lng"], properties: { lat: { type: "number" }, lng: { type: "number" }, heading: { type: "number", minimum: 0, maximum: 360 }, speed_kmh: { type: "number", minimum: 0, maximum: 200 } } } }
  }, async (request, reply) => {
    const user = await authenticate(request, reply, ["rider", "admin"]);
    const { id } = parse(z.object({ id: uuid }), request.params);
    const body = parse(point.extend({ heading: z.number().min(0).max(360).optional(), speed_kmh: z.number().min(0).max(200).optional() }), request.body);
    if (user.role !== "admin" && user.sub !== id) throw new AppError("FORBIDDEN", "A rider can only update their own location.", 403);
    const rider = await db.query("SELECT 1 FROM rider_profiles WHERE user_id=$1 AND active=true", [id]);
    if (!rider.rowCount) throw new AppError("RIDER_NOT_FOUND", "That active rider does not exist.", 404);
    const location = { lat: body.lat, lng: body.lng, updated_at: isoNow(), heading: body.heading ?? null, speed_kmh: body.speed_kmh ?? null };
    const pipeline = redis.pipeline();
    pipeline.geoadd("riders:geo", body.lng, body.lat, id);
    pipeline.set(`rider:live:${id}`, JSON.stringify(location), "EX", config.LOCATION_TTL_SECONDS);
    await pipeline.exec();
    const orders = await db.query("SELECT id FROM orders WHERE assigned_rider_id=$1 AND status IN ('READY','PICKED_UP')", [id]);
    await Promise.all(orders.rows.map((row) => publishTrackEvent({ type: "rider.location", order_id: row.id, at: location.updated_at, data: { rider_id: id } })));
    return { rider_id: id, location, online_until: new Date(Date.now() + config.LOCATION_TTL_SECONDS * 1000).toISOString() };
  });

  app.get("/api/riders/:id/offers", {
    schema: { tags: ["riders"], summary: "List unexpired route offers for a rider (each route contains one or two orders)", params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } }
  }, async (request, reply) => {
    const user = await authenticate(request, reply, ["rider", "admin"]);
    const { id } = parse(z.object({ id: uuid }), request.params);
    if (user.role !== "admin" && user.sub !== id) throw new AppError("FORBIDDEN", "You can only read your own offers.", 403);
    const result = await db.query(
      `SELECT f.id AS offer_id, f.batch_id, f.order_id, f.distance_m, f.surge_multiplier, f.surge_bonus_minor, f.expires_at,
              o.total_minor, o.status AS order_status, o.items, o.delivery_lat, o.delivery_lng,
              u.name AS restaurant_name
         FROM dispatch_offers f JOIN orders o ON o.id=f.order_id JOIN users u ON u.id=o.restaurant_id
        WHERE f.rider_id=$1 AND f.status='PENDING' AND f.expires_at>now()
        ORDER BY f.created_at ASC`, [id]
    );
    const groups = new Map<string, typeof result.rows>();
    for (const row of result.rows) {
      const group = groups.get(row.batch_id) ?? [];
      group.push(row);
      groups.set(row.batch_id, group);
    }
    return { offers: [...groups.entries()].map(([batchId, rows]) => {
      const mapped = rows.map((row) => ({
        offer_id: row.offer_id, order_id: row.order_id, expires_at: new Date(row.expires_at).toISOString(),
        distance_m: Number(row.distance_m), surge_multiplier: Number(row.surge_multiplier), surge_bonus: Number(row.surge_bonus_minor) / 100,
        order: { status: row.order_status, total: Number(row.total_minor) / 100, restaurant_name: row.restaurant_name, items: row.items, delivery: { lat: row.delivery_lat, lng: row.delivery_lng } }
      }));
      const first = mapped[0]!;
      return {
        ...first, batch_id: batchId, batch_size: mapped.length,
        order_ids: mapped.map((offer) => offer.order_id),
        orders: mapped.map((offer) => ({ order_id: offer.order_id, ...offer.order }))
      };
    }) };
  });

  app.post("/api/riders/:id/offers/accept", {
    schema: { tags: ["riders"], summary: "Accept an offer within its 30 second reservation", params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } }, body: { type: "object", required: ["offer_id"], properties: { offer_id: { type: "string", format: "uuid" } } } }
  }, async (request, reply) => {
    const user = await authenticate(request, reply, ["rider", "admin"]);
    const { id } = parse(z.object({ id: uuid }), request.params);
    const { offer_id } = parse(z.object({ offer_id: uuid }), request.body);
    if (user.role !== "admin" && user.sub !== id) throw new AppError("FORBIDDEN", "You can only accept your own offers.", 403);
    const result = await inTransaction(async (client) => {
      const reference = await client.query("SELECT batch_id FROM dispatch_offers WHERE id=$1 AND rider_id=$2", [offer_id, id]);
      if (!reference.rows[0]) throw new AppError("OFFER_NOT_FOUND", "That offer does not exist for this rider.", 404);
      const batchId = reference.rows[0].batch_id as string;
      const referenceOrders = await client.query("SELECT order_id FROM dispatch_offers WHERE batch_id=$1 AND rider_id=$2 ORDER BY order_id", [batchId, id]);
      const batchOrderIds = referenceOrders.rows.map((row) => row.order_id as string);
      const orderResult = await client.query("SELECT * FROM orders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", [batchOrderIds]);
      if (orderResult.rowCount !== batchOrderIds.length) throw new AppError("OFFER_NOT_FOUND", "That offer is no longer available.", 404);
      const offerResult = await client.query("SELECT * FROM dispatch_offers WHERE batch_id=$1 AND rider_id=$2 ORDER BY order_id FOR UPDATE", [batchId, id]);
      const offers = offerResult.rows;
      const offer = offers.find((row) => row.id === offer_id);
      if (!offer) throw new AppError("OFFER_NOT_FOUND", "That offer is no longer available.", 404);
      const ordersById = new Map<string, typeof orderResult.rows[number]>(orderResult.rows.map((row) => [row.id, row]));
      const pendingOffers = offers.filter((row) => row.status === "PENDING");
      const activeOrderIds = pendingOffers.map((row) => row.order_id as string);
      const acceptedOrderIds = offers.filter((row) => row.status === "ACCEPTED").map((row) => row.order_id as string);
      if (offer.status === "ACCEPTED" && acceptedOrderIds.length > 0 && acceptedOrderIds.every((orderId) => ordersById.get(orderId)?.assigned_rider_id === id)) {
        return { accepted: true, order_id: offer.order_id, order_ids: acceptedOrderIds, expires: false, surge_bonus: Number(offer.surge_bonus_minor) / 100 };
      }
      if (offer.status !== "PENDING" || new Date(offer.expires_at).getTime() <= Date.now()) {
        if (pendingOffers.length) {
          await client.query("UPDATE dispatch_offers SET status='EXPIRED',responded_at=now() WHERE batch_id=$1 AND status='PENDING'", [batchId]);
          for (const pending of pendingOffers) {
            const order = ordersById.get(pending.order_id);
            if (order?.status === "READY" && !order.assigned_rider_id) await enqueueDispatch(client, pending.order_id);
          }
        }
        return { accepted: false, order_id: offer.order_id, order_ids: activeOrderIds, expires: true, surge_bonus: 0 };
      }
      if (activeOrderIds.some((orderId) => {
        const order = ordersById.get(orderId);
        return !order || order.status !== "READY" || order.assigned_rider_id;
      })) throw new AppError("ORDER_UNAVAILABLE", "One or more orders in this batch are no longer available.", 409);
      const rider = await client.query("SELECT capacity,active FROM rider_profiles WHERE user_id=$1 FOR UPDATE", [id]);
      if (!rider.rows[0]?.active) throw new AppError("RIDER_INACTIVE", "This rider account is inactive.", 409);
      const reserved = await client.query(
        `SELECT (SELECT count(*) FROM orders WHERE assigned_rider_id=$1 AND status IN ('READY','PICKED_UP'))::int
              + (SELECT count(*) FROM dispatch_offers WHERE rider_id=$1 AND status='PENDING' AND expires_at>now())::int AS count`, [id]
      );
      if (Number(reserved.rows[0]?.count) > Number(rider.rows[0].capacity)) throw new AppError("RIDER_CAPACITY_REACHED", "This rider has no remaining delivery capacity.", 409);
      await client.query("UPDATE dispatch_offers SET status='ACCEPTED',responded_at=now() WHERE batch_id=$1 AND status='PENDING'", [batchId]);
      await client.query("UPDATE orders SET assigned_rider_id=$2,updated_at=now() WHERE id=ANY($1::uuid[])", [activeOrderIds, id]);
      for (const orderId of activeOrderIds) {
        await client.query("INSERT INTO order_events(order_id,type,data) VALUES ($1,'RIDER_ASSIGNED',$2::jsonb)", [orderId, JSON.stringify({ rider_id: id, offer_id, batch_id: batchId, batch_size: activeOrderIds.length })]);
      }
      return { accepted: true, order_id: offer.order_id, order_ids: activeOrderIds, expires: false, surge_bonus: Number(offer.surge_bonus_minor) / 100 };
    });
    if (!result.accepted) throw new AppError("OFFER_EXPIRED", "This offer expired or was no longer available; dispatch is moving to the next rider.", 409);
    await redis.sadd(`rider:orders:${id}`, ...result.order_ids);
    await Promise.all(result.order_ids.map((orderId) => publishTrackEvent({ type: "rider.assigned", order_id: orderId, at: isoNow(), data: { rider_id: id, batch_size: result.order_ids.length } })));
    return { accepted: true, order_id: result.order_id, order_ids: result.order_ids, surge_bonus: result.surge_bonus };
  });

  app.post("/api/riders/:id/offers/:offerId/accept", {
    schema: { tags: ["riders"], summary: "Accept every order in a route offer together", params: { type: "object", required: ["id", "offerId"], properties: { id: { type: "string", format: "uuid" }, offerId: { type: "string", format: "uuid" } } } }
  }, async (request, reply) => {
    const { id, offerId } = request.params as { id: string; offerId: string };
    const response = await app.inject({
      method: "POST",
      url: `/api/riders/${id}/offers/accept`,
      headers: {
        "content-type": "application/json",
        ...(request.headers.authorization ? { authorization: request.headers.authorization } : {})
      },
      payload: { offer_id: offerId }
    });
    reply.code(response.statusCode);
    return response.json();
  });

  app.post("/api/riders/:id/offers/:offerId/decline", {
    schema: { tags: ["riders"], summary: "Decline every order in a route offer and move dispatch forward", params: { type: "object", required: ["id", "offerId"], properties: { id: { type: "string", format: "uuid" }, offerId: { type: "string", format: "uuid" } } } }
  }, async (request, reply) => {
    const user = await authenticate(request, reply, ["rider", "admin"]);
    const { id, offerId } = parse(z.object({ id: uuid, offerId: uuid }), request.params);
    if (user.role !== "admin" && user.sub !== id) throw new AppError("FORBIDDEN", "You can only decline your own offers.", 403);
    const result = await inTransaction(async (client) => {
      const reference = await client.query("SELECT batch_id,order_id FROM dispatch_offers WHERE id=$1 AND rider_id=$2", [offerId, id]);
      if (!reference.rows[0]) throw new AppError("OFFER_NOT_FOUND", "That offer does not exist for this rider.", 404);
      const batchId = reference.rows[0].batch_id as string;
      const referenceOrders = await client.query("SELECT order_id FROM dispatch_offers WHERE batch_id=$1 AND rider_id=$2 ORDER BY order_id", [batchId, id]);
      const orderIds = referenceOrders.rows.map((row) => row.order_id as string);
      const orders = await client.query("SELECT id,status,assigned_rider_id FROM orders WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", [orderIds]);
      const offers = await client.query("SELECT id,order_id,status FROM dispatch_offers WHERE batch_id=$1 AND rider_id=$2 ORDER BY order_id FOR UPDATE", [batchId, id]);
      const offer = offers.rows.find((row) => row.id === offerId);
      if (orders.rowCount !== orderIds.length || !offer) throw new AppError("OFFER_NOT_FOUND", "That offer is no longer available.", 404);
      const pending = offers.rows.filter((row) => row.status === "PENDING");
      if (offer.status === "PENDING") {
        await client.query("UPDATE dispatch_offers SET status='DECLINED',responded_at=now() WHERE batch_id=$1 AND status='PENDING'", [batchId]);
        const ordersById = new Map<string, typeof orders.rows[number]>(orders.rows.map((row) => [row.id, row]));
        for (const pendingOffer of pending) {
          const order = ordersById.get(pendingOffer.order_id);
          if (order?.status === "READY" && !order.assigned_rider_id) await enqueueDispatch(client, pendingOffer.order_id);
        }
      }
      return { order_id: reference.rows[0].order_id as string, order_ids: pending.map((row) => row.order_id as string) };
    });
    await Promise.all(result.order_ids.map((orderId) => publishTrackEvent({ type: "offer.declined", order_id: orderId, at: isoNow(), data: { rider_id: id, batch_size: result.order_ids.length } })));
    return { declined: true, order_id: result.order_id, order_ids: result.order_ids };
  });

  app.get("/api/orders/:id/track", {
    schema: { tags: ["tracking"], summary: "Subscribe to order and rider changes using Server-Sent Events", description: "Send Authorization: Bearer <JWT>. Events include a refreshed order snapshot and ETA.", params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } } }
  }, async (request, reply) => {
    const user = await authenticate(request, reply);
    const { id } = parse(z.object({ id: uuid }), request.params);
    await getOrderForUser(id, user);
    reply.hijack();
    reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    reply.raw.write("retry: 3000\n\n");
    const send = (eventName: string, payload: unknown) => {
      if (!reply.raw.destroyed) reply.raw.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    const unsubscribe = subscribeOrder(id, async (event) => {
      try {
        const snapshot = await trackingSnapshot(id);
        if (snapshot) send("tracking", { ...snapshot, event: event.type, event_at: event.at });
      } catch (error) {
        console.error("SSE snapshot refresh failed", error);
      }
    });
    const initial = await trackingSnapshot(id);
    if (initial) send("tracking", { ...initial, event: "snapshot", event_at: isoNow() });
    const heartbeat = setInterval(() => { if (!reply.raw.destroyed) reply.raw.write(": heartbeat\n\n"); }, 15_000);
    reply.raw.on("close", () => { clearInterval(heartbeat); unsubscribe(); });
  });

  app.post("/api/support/ask", {
    schema: { tags: ["support"], summary: "Answer delivery questions from live order and dispatch tools", body: { type: "object", required: ["question"], properties: { question: { type: "string", minLength: 2, maxLength: 500 }, order_id: { type: "string", format: "uuid" } } } }
  }, async (request, reply) => {
    const user = await authenticate(request, reply, ["customer", "admin"]);
    const body = parse(z.object({ question: z.string().trim().min(2).max(500), order_id: uuid.optional() }), request.body);
    const question = body.question.toLowerCase();
    const highStakes = /(accident|injury|unsafe|threat|harass|fraud|legal|emergency|charged twice|safety)/i.test(question);
    const policyMatch = supportPolicies.find((policy) => policy.keywords.some((keyword) => question.includes(keyword)));
    const intent = highStakes
      ? "handoff"
      : /late|delay|why|wait|stuck/i.test(question)
        ? "delay"
        : policyMatch
          ? "policy"
          : /what did i order|items? in (my )?order|order details|order items|what (?:food|dish|item) did|(?:price|cost|total) of (?:my )?order|how much (?:was|is) (?:my )?order/i.test(question)
            ? "order_details"
            : /where|status|track|arrive|eta/i.test(question)
            ? "tracking"
            : "handoff";
    const orderResult = body.order_id
      ? await db.query("SELECT id FROM orders WHERE id=$1 AND customer_id=$2", [body.order_id, user.sub])
      : await db.query("SELECT id FROM orders WHERE customer_id=$1 ORDER BY created_at DESC LIMIT 1", [user.sub]);
    const orderId = orderResult.rows[0]?.id as string | undefined;
    if (!orderId) throw new AppError("ORDER_NOT_FOUND", "I could not find an order for your account. Include the order ID or place an order first.", 404);

    // Explicit tool registry: each response fact comes from one of these data reads.
    const toolsCalled: string[] = [];
    const lookupOrder = async () => {
      toolsCalled.push("get_order_tracking");
      const value = await trackingSnapshot(orderId);
      if (!value) throw new AppError("ORDER_NOT_FOUND", "That order no longer exists.", 404);
      return value;
    };
    const lookupPolicy = async () => {
      toolsCalled.push("lookup_store_policy");
      return policyMatch ?? null;
    };
    const lookupOrderDetails = async () => {
      toolsCalled.push("get_order_details");
      const result = await db.query("SELECT items,total_minor,currency FROM orders WHERE id=$1 AND customer_id=$2", [orderId, user.sub]);
      return result.rows[0] as { items: unknown; total_minor: number; currency: string } | undefined;
    };
    const diagnoseDelay = async () => {
      toolsCalled.push("classify_dispatch_delay");
      const data = await db.query(
        `SELECT o.status,o.created_at,o.updated_at,o.assigned_rider_id,
                (SELECT count(*)::int FROM dispatch_offers f WHERE f.order_id=o.id AND f.status IN ('EXPIRED','DECLINED')) AS missed_offers,
                (SELECT max(created_at) FROM dispatch_offers f WHERE f.order_id=o.id) AS last_offer_at
           FROM orders o WHERE o.id=$1`, [orderId]
      );
      const row = data.rows[0];
      const ageMinutes = Math.floor((Date.now() - new Date(row.created_at).getTime()) / 60_000);
      if (row.status === "READY" && !row.assigned_rider_id) return { reason: "NO_RIDER_ACCEPTED", age_minutes: ageMinutes, missed_offers: Number(row.missed_offers), last_offer_at: row.last_offer_at };
      if (row.status === "ACCEPTED" && ageMinutes > 25) return { reason: "RESTAURANT_PREPARATION", age_minutes: ageMinutes, missed_offers: Number(row.missed_offers) };
      if (row.assigned_rider_id) {
        const online = await redis.exists(`rider:live:${row.assigned_rider_id}`);
        if (!online) return { reason: "RIDER_LOCATION_STALE", age_minutes: ageMinutes, missed_offers: Number(row.missed_offers) };
      }
      return { reason: "NO_CONFIRMED_DELAY", age_minutes: ageMinutes, missed_offers: Number(row.missed_offers) };
    };
    const snapshot = await lookupOrder();
    const policy = intent === "policy" ? await lookupPolicy() : null;
    const orderDetails = intent === "order_details" ? await lookupOrderDetails() : null;
    let diagnosis: Awaited<ReturnType<typeof diagnoseDelay>> | null = null;
    if (intent === "delay") diagnosis = await diagnoseDelay();
    if (intent === "handoff") toolsCalled.push("escalate_to_human");
    if (diagnosis?.reason === "NO_CONFIRMED_DELAY" || diagnosis?.reason === "RIDER_LOCATION_STALE") toolsCalled.push("escalate_to_human");
    let answer: string;
    if (intent === "handoff") {
      answer = `I have escalated this as a safety or account-sensitive request. I should not decide or promise an outcome for this case; a human support agent can review the order and account securely.`;
    } else if (intent === "policy" && policy) {
      answer = `${policy.answer} Your order ${snapshot.order.id} is currently ${snapshot.order.status.toLowerCase().replaceAll("_", " ")}.`;
    } else if (intent === "policy") {
      answer = `I could not confidently match that question to a store policy. A human agent should review it rather than guessing.`;
    } else if (intent === "tracking") {
      const eta = snapshot.eta_minutes === null ? "I do not have a live rider ETA yet." : `The estimated arrival is about ${snapshot.eta_minutes} minute${snapshot.eta_minutes === 1 ? "" : "s"}.`;
      const rider = snapshot.rider ? ` Your rider is ${snapshot.rider.name}.` : " A rider has not accepted the delivery yet.";
      answer = `Order ${snapshot.order.id} is ${snapshot.order.status.toLowerCase().replaceAll("_", " ")}.${rider} ${eta}`;
    } else if (intent === "order_details" && orderDetails) {
      const items = Array.isArray(orderDetails.items) ? orderDetails.items as Array<{ name?: string; quantity?: number; unit_price?: number }> : [];
      if (items.length) {
        const itemText = items.map((item) => `${Number(item.quantity ?? 1)} × ${item.name ?? "unnamed item"}`).join(", ");
        answer = `The order record lists ${itemText}. The recorded total is ${orderDetails.currency} ${(Number(orderDetails.total_minor) / 100).toFixed(2)}.`;
      } else {
        toolsCalled.push("escalate_to_human");
        answer = "The order record does not contain item details, so I cannot verify what was purchased. I have handed this to a human support agent.";
      }
    } else if (diagnosis?.reason === "NO_RIDER_ACCEPTED") {
      answer = `Order ${snapshot.order.id} is ready, but no rider has accepted it yet. Dispatch has recorded ${diagnosis.missed_offers} expired or declined offer${diagnosis.missed_offers === 1 ? "" : "s"}; it is still searching nearby.`;
    } else if (diagnosis?.reason === "RESTAURANT_PREPARATION") {
      answer = `Order ${snapshot.order.id} is still being prepared by the restaurant and has been open for about ${diagnosis.age_minutes} minutes. I cannot confirm a new preparation time from the order data.`;
    } else if (diagnosis?.reason === "RIDER_LOCATION_STALE") {
      answer = `Order ${snapshot.order.id} has a rider assigned, but the rider's location ping is more than 60 seconds old. The current ETA cannot be confirmed, so I have asked a human support agent to review it.`;
    } else if (diagnosis?.reason === "NO_CONFIRMED_DELAY") {
      answer = `I checked the order and dispatch records for ${snapshot.order.id}, but they do not confirm a specific reason for the delay. I have asked a human support agent to review it.`;
    } else {
      answer = `I checked the order and dispatch records for ${snapshot.order.id}. The order is ${snapshot.order.status.toLowerCase().replaceAll("_", " ")}; the recorded events do not confirm a specific delay reason.`;
    }
    const handoffRequested = toolsCalled.includes("escalate_to_human");
    let handoffId: string | undefined;
    if (handoffRequested) {
      const reason = highStakes ? "SAFETY_OR_ACCOUNT_SENSITIVE" : intent === "order_details" ? "ORDER_DETAILS_UNAVAILABLE" : "INSUFFICIENT_INFORMATION";
      const handoff = await db.query(
        "INSERT INTO support_handoffs(user_id,order_id,question,reason) VALUES ($1,$2,$3,$4) RETURNING id",
        [user.sub, orderId, body.question, reason]
      );
      handoffId = handoff.rows[0].id as string;
    }
    await db.query("INSERT INTO support_audit(user_id,order_id,tools_called,intent) VALUES ($1,$2,$3,$4)", [user.sub, orderId, toolsCalled, intent]);
    return { answer, order_id: orderId, status: snapshot.order.status, tools_called: toolsCalled, facts: { eta_minutes: snapshot.eta_minutes, delay_reason: diagnosis?.reason ?? null }, handoff_requested: handoffRequested, ...(handoffId ? { handoff_id: handoffId, handoff_status: "OPEN" } : {}) };
  });

  app.get("/api/support/handoffs", { schema: { tags: ["support"], summary: "List open human support handoffs for an admin", security: [{ bearerAuth: [] }] } }, async (request, reply) => {
    await authenticate(request, reply, ["admin"]);
    const result = await db.query(
      "SELECT id,order_id,question,reason,status,created_at FROM support_handoffs WHERE status='OPEN' ORDER BY created_at DESC LIMIT 100"
    );
    return { handoffs: result.rows };
  });

  app.post("/api/support/handoffs/:id/resolve", { schema: { tags: ["support"], summary: "Resolve a human support handoff", params: { type: "object", required: ["id"], properties: { id: { type: "string", format: "uuid" } } }, body: { type: "object", properties: { resolution: { type: "string", maxLength: 1000 } } }, security: [{ bearerAuth: [] }] } }, async (request, reply) => {
    const user = await authenticate(request, reply, ["admin"]);
    const { id } = parse(z.object({ id: uuid }), request.params);
    const body = parse(z.object({ resolution: z.string().trim().max(1000).optional() }).default({}), request.body ?? {});
    const result = await db.query(
      "UPDATE support_handoffs SET status='RESOLVED',resolved_at=now(),resolved_by=$2,resolution=$3 WHERE id=$1 AND status='OPEN' RETURNING id,status,resolved_at,resolved_by,resolution",
      [id, user.sub, body.resolution ?? null]
    );
    if (!result.rowCount) throw new AppError("HANDOFF_NOT_FOUND", "That open handoff was not found.", 404);
    return result.rows[0];
  });
}
