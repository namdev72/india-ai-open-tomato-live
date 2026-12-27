import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const port = Number(process.env.PORT || 3000);
const publicDir = path.resolve("public");
const state = { orders: new Map(), currentOrderId: null, rider: null, riders: new Map(), riderLocation: null, offer: null, eta: 8, handoffs: [] };

const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};

const readJson = async (req) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
};

const currentOrder = () => state.orders.get(state.currentOrderId);

const snapshot = (orderId = state.currentOrderId) => {
  const order = state.orders.get(orderId);
  return {
    order: order ? {
      id: order.id, status: order.status, total: order.total, currency: "INR", items: order.items || [],
      restaurant: order.restaurant_location, delivery: order.delivery, updated_at: order.updated_at
    } : null,
    rider: order?.rider ? { ...order.rider, location: state.riderLocation || order.rider.location || null } : null,
    eta_minutes: order?.status === "DELIVERED" ? null : order?.eta_minutes ?? null
  };
};

function seedDemoOrders() {
  state.orders.clear();
  state.handoffs = [];
  state.offer = null;
  state.rider = null;
  state.riderLocation = null;
  state.eta = 8;
  const examples = [
    { restaurant: "Saffron Kitchen", item: "Paneer tikka bowl", total: 642, status: "PICKED_UP", eta_minutes: 9, area: "Indiranagar, Bengaluru", delivery: { lat: 12.9784, lng: 77.6408 }, rider: { id: "sample-rider-1", name: "Maya R." }, minutesAgo: 23 },
    { restaurant: "Bangalore Bites", item: "Masala dosa combo", total: 349, status: "ACCEPTED", eta_minutes: null, area: "Koramangala, Bengaluru", delivery: { lat: 12.9352, lng: 77.6245 }, rider: null, minutesAgo: 14 },
    { restaurant: "Green Leaf Cafe", item: "South Indian breakfast", total: 278, status: "DELIVERED", eta_minutes: null, area: "HSR Layout, Bengaluru", delivery: { lat: 12.9116, lng: 77.6474 }, rider: { id: "sample-rider-2", name: "Arjun K." }, minutesAgo: 52 }
  ];
  const orders = examples.map((example) => {
    const createdAt = new Date(Date.now() - example.minutesAgo * 60_000).toISOString();
    const order = {
      id: randomUUID(), total: example.total, status: example.status, item: example.item,
      items: [{ name: example.item, quantity: 1, unit_price: example.total }],
      restaurant: example.restaurant, area: example.area, rider: example.rider,
      restaurant_location: { lat: 12.9716, lng: 77.5946 }, delivery: example.delivery,
      eta_minutes: example.eta_minutes, created_at: createdAt, updated_at: new Date().toISOString()
    };
    state.orders.set(order.id, order);
    return { ...order, currency: "INR" };
  });
  state.currentOrderId = orders[0]?.id ?? null;
  return orders;
}

const policies = [
  { keywords: ["cancel", "cancellation"], answer: "Orders can be cancelled while they are in PLACED status. Once preparation is accepted, cancellation and refund eligibility depend on the restaurant and order status." },
  { keywords: ["refund", "charged", "money back"], answer: "Refunds are assessed against payment and order records. Missing items or incorrect charges require support review rather than an automatic promise." },
  { keywords: ["allergy", "allergic", "ingredient"], answer: "Allergen and ingredient questions should be confirmed directly with the restaurant; the app cannot guarantee allergen safety from menu text alone." },
  { keywords: ["address", "location"], answer: "An address change may be possible before rider assignment. After pickup, changes should go through support and rider safety procedures." }
];

const mime = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml" };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host}`);
  const pathname = url.pathname;

  try {
    if (pathname === "/health") return json(res, 200, { status: "ok", mode: "local-demo" });

    if (pathname === "/api/demo/orders" && req.method === "POST") {
      await readJson(req);
      return json(res, 200, { orders: seedDemoOrders(), sample_data: true });
    }

    if (pathname === "/api/eval/actors" && req.method === "POST") {
      const body = await readJson(req);
      // Each evaluation run gets an isolated in-memory dataset. Reusing READY
      // orders from an earlier run can otherwise produce an offer for stale IDs.
      state.orders.clear();
      state.currentOrderId = null;
      state.offer = null;
      state.rider = null;
      state.riders.clear();
      state.riderLocation = null;
      state.eta = 8;
      const riderCount = Number(body.riders ?? 0);
      const restaurantCount = Number(body.restaurants ?? 0);
      const customerCount = Number(body.customers ?? 0);
      const riders = Array.from({ length: riderCount }, (_, i) => ({ id: randomUUID(), token: `rider-${i}`, capacity: body.rider_capacity ?? 2 }));
      state.riders = new Map(riders.map((rider, i) => [rider.id, { id: rider.id, name: `Eval Rider ${i + 1}` }]));
      return json(res, 200, {
        riders,
        restaurants: Array.from({ length: restaurantCount }, () => ({ id: randomUUID(), token: "restaurant-demo" })),
        customers: Array.from({ length: customerCount }, () => ({ id: randomUUID(), token: "customer-demo" }))
      });
    }

    if (pathname === "/api/orders" && req.method === "POST") {
      const body = await readJson(req);
      const order = {
        id: randomUUID(), total: body.total ?? 349, status: "PAYMENT_PENDING", items: body.items || [],
        item: body.items?.[0]?.name || "Order item", restaurant: "Eval Kitchen", area: "Bengaluru",
        restaurant_location: { lat: 12.9716, lng: 77.5946 }, delivery: body.delivery || { lat: 12.9896, lng: 77.6086 },
        rider: null, eta_minutes: null, updated_at: new Date().toISOString()
      };
      const prior = currentOrder();
      if (!prior || ["DELIVERED", "CANCELLED"].includes(prior.status)) {
        state.currentOrderId = order.id;
        state.offer = null;
        state.rider = null;
        state.eta = 8;
      }
      state.orders.set(order.id, order);
      return json(res, 201, { id: order.id, status: order.status, total: order.total, currency: "INR" });
    }

    if (pathname === "/api/eval/payments/succeed" && req.method === "POST") {
      const body = await readJson(req);
      const order = state.orders.get(body.order_id);
      if (!order) return json(res, 404, { error: { message: "Order not found" } });
      order.status = "PLACED";
      return json(res, 200, { ok: true, status: order.status });
    }

    const statusMatch = pathname.match(/^\/api\/orders\/([^/]+)\/status$/);
    if (statusMatch && req.method === "POST") {
      const body = await readJson(req);
      const order = state.orders.get(statusMatch[1]);
      if (!order) return json(res, 404, { error: { message: "Order not found" } });
      if (["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"].includes(body.status)) order.status = body.status;
      if (order.status === "READY" && !state.offer) {
        const readyOrders = [...state.orders.values()].filter((candidate) => candidate.status === "READY").slice(0, 2);
        if (readyOrders.length === 2) {
          const batchId = randomUUID();
          state.offer = {
            offer_id: randomUUID(), batch_id: batchId, order_id: readyOrders[0].id,
            order_ids: readyOrders.map((candidate) => candidate.id), batch_size: readyOrders.length,
            distance_m: 840, expires_at: new Date(Date.now() + 30000).toISOString()
          };
        }
      }
      if (order.status === "PICKED_UP") state.eta = 5;
      if (order.status === "DELIVERED") state.eta = 0;
      if (order.rider && ["READY", "PICKED_UP"].includes(order.status)) order.eta_minutes = state.eta;
      order.updated_at = new Date().toISOString();
      return json(res, 200, { status: order.status });
    }

    const offersMatch = pathname.match(/^\/api\/riders\/([^/]+)\/offers$/);
    if (offersMatch && req.method === "GET") {
      return json(res, 200, { offers: state.offer ? [state.offer] : [] });
    }

    const acceptMatch = pathname.match(/^\/api\/riders\/([^/]+)\/offers\/accept$/);
    if (acceptMatch && req.method === "POST") {
      await readJson(req);
      state.rider = state.riders.get(acceptMatch[1]) || { id: acceptMatch[1], name: "Eval Rider 1" };
      state.riderLocation = { lat: 12.9716, lng: 77.5946, updated_at: new Date().toISOString() };
      for (const orderId of state.offer?.order_ids || []) {
        const order = state.orders.get(orderId);
        if (order) {
          order.rider = state.rider;
          order.eta_minutes = state.eta;
        }
      }
      return json(res, 200, { accepted: true, order_id: state.offer?.order_id, order_ids: state.offer?.order_ids ?? [] });
    }

    const requiredAcceptMatch = pathname.match(/^\/api\/riders\/([^/]+)\/offers\/([^/]+)\/accept$/);
    if (requiredAcceptMatch && req.method === "POST") {
      await readJson(req);
      state.rider = state.riders.get(requiredAcceptMatch[1]) || { id: requiredAcceptMatch[1], name: "Eval Rider 1" };
      state.riderLocation = { lat: 12.9716, lng: 77.5946, updated_at: new Date().toISOString() };
      for (const orderId of state.offer?.order_ids || []) {
        const order = state.orders.get(orderId);
        if (order) {
          order.rider = state.rider;
          order.eta_minutes = state.eta;
        }
      }
      return json(res, 200, { accepted: true, order_id: state.offer?.order_id, order_ids: state.offer?.order_ids ?? [] });
    }

    const orderMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
    if (orderMatch && req.method === "GET") {
      const order = state.orders.get(orderMatch[1]);
      return order
        ? json(res, 200, { ...order, currency: "INR" })
        : json(res, 404, { error: { message: "Order not found" } });
    }

    const locationMatch = pathname.match(/^\/api\/riders\/([^/]+)\/location$/);
    if (locationMatch && req.method === "POST") {
      const body = await readJson(req);
      state.riderLocation = { lat: Number(body.lat), lng: Number(body.lng), updated_at: new Date().toISOString() };
      state.eta = Math.max(1, state.eta - 1);
      for (const order of state.orders.values()) {
        if (order.rider?.id === locationMatch[1]) {
          order.rider.location = state.riderLocation;
          order.eta_minutes = state.eta;
          order.updated_at = state.riderLocation.updated_at;
        }
      }
      return json(res, 200, { ok: true });
    }

    const trackMatch = pathname.match(/^\/api\/orders\/([^/]+)\/track$/);
    if (trackMatch) {
      const orderId = trackMatch[1];
      if (!state.orders.has(orderId)) return json(res, 404, { error: { message: "Order not found" } });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(`retry: 3000\n\nevent: tracking\ndata: ${JSON.stringify(snapshot(orderId))}\n\n`);
      const timer = setInterval(() => {
        if (res.destroyed) return clearInterval(timer);
        res.write(`event: tracking\ndata: ${JSON.stringify(snapshot(orderId))}\n\n`);
      }, 3000);
      res.on("close", () => clearInterval(timer));
      return;
    }

    if (pathname === "/api/support/ask" && req.method === "POST") {
      const body = await readJson(req);
      const question = String(body.question || "").toLowerCase();
      const order = state.orders.get(body.order_id) || (!body.order_id ? currentOrder() : null);
      if (!order) return json(res, 404, { error: { message: "Order not found. Select an order from the sample inbox and try again." } });
      const status = order.status;
      const highStakes = /(accident|injury|unsafe|threat|harass|fraud|legal|emergency|charged twice|safety|allerg|ingredient|contamination)/i.test(question);
      const policy = policies.find((item) => item.keywords.some((keyword) => question.includes(keyword)));
      let answer;
      let tools;
      if (highStakes) {
        answer = "I have escalated this as a safety or account-sensitive request. I should not decide or promise an outcome; a human support agent can review the order and account securely.";
        tools = ["get_order_tracking", "escalate_to_human"];
      } else if (policy) {
        answer = `${policy.answer} Order ${order.id.slice(0, 8).toUpperCase()} is currently ${status.toLowerCase().replaceAll("_", " ")}.`;
        tools = ["lookup_store_policy", "get_order_tracking"];
      } else if (/where|status|track|arrive|eta/i.test(question)) {
        const riderText = order.rider ? ` ${order.rider.name} is assigned.` : " No rider is assigned yet.";
        const etaText = order.eta_minutes === null || order.eta_minutes === undefined ? " A live arrival estimate is not available yet." : ` The current estimate is about ${order.eta_minutes} minutes.`;
        answer = `Order ${order.id.slice(0, 8).toUpperCase()} is ${status.toLowerCase().replaceAll("_", " ")}.${riderText}${etaText}`;
        tools = ["get_order_tracking"];
      } else if (/late|delay|why|wait|stuck/i.test(question)) {
        answer = `I checked the live order and dispatch records. Order ${order.id.slice(0, 8).toUpperCase()} is ${status.toLowerCase().replaceAll("_", " ")}; the records do not confirm a specific delay reason, so I have asked a human support agent to review it.`;
        tools = ["get_order_tracking", "classify_dispatch_delay", "escalate_to_human"];
      } else if (/what did i order|items? in my order|order details|order items|what (food|dish|item) did|(?:price|cost|total) of (?:my )?order|how much (?:was|is) (?:my )?order/i.test(question)) {
        answer = `This order contains ${order.item || "the listed order items"} from ${order.restaurant || "the restaurant"}, totaling ₹${Number(order.total).toFixed(2)}.`;
        tools = ["get_order_details"];
      } else {
        answer = "I could not confidently match that request to a policy or live-order fact, so I am escalating it to a human rather than guessing.";
        tools = ["escalate_to_human"];
      }
      const handoffRequested = tools.includes("escalate_to_human");
      const handoff = handoffRequested ? {
        id: randomUUID(), order_id: order.id, question: String(body.question || ""),
        reason: highStakes ? "SAFETY_OR_ACCOUNT_SENSITIVE" : "INSUFFICIENT_INFORMATION",
        status: "OPEN", created_at: new Date().toISOString()
      } : null;
      if (handoff) state.handoffs.unshift(handoff);
      return json(res, 200, { answer, order_id: order.id, status, tools_called: tools, facts: { eta_minutes: order.eta_minutes, delay_reason: null }, handoff_requested: handoffRequested, ...(handoff ? { handoff_id: handoff.id, handoff_status: handoff.status } : {}) });
    }

    if (pathname === "/docs") {
      res.writeHead(302, { Location: "http://localhost:" + port + "/" });
      return res.end();
    }

    const relative = pathname === "/" ? "/index.html" : pathname;
    const filePath = path.resolve(publicDir, "." + relative);
    if (!filePath.startsWith(publicDir)) return json(res, 403, { error: "Forbidden" });
    const info = await stat(filePath);
    if (!info.isFile()) throw new Error("Not found");
    const body = await readFile(filePath);
    res.writeHead(200, { "Content-Type": mime[path.extname(filePath)] || "application/octet-stream" });
    res.end(body);
  } catch (error) {
    json(res, error.code === "ENOENT" ? 404 : 500, { error: { message: error.code === "ENOENT" ? "Not found" : error.message } });
  }
});

server.listen(port, "0.0.0.0", () => {
  console.log(`Tomato Live local demo running at http://localhost:${port}`);
});
