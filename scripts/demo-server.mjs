import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const port = Number(process.env.PORT || 3000);
const publicDir = path.resolve("public");
const state = { order: null, rider: null, status: "PAYMENT_PENDING", offer: null, eta: 8 };

const json = (res, status, body) => {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
};

const readJson = async (req) => {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : {};
};

const snapshot = () => ({
  order: { id: state.order?.id, status: state.status, total: state.order?.total ?? 349, currency: "INR", updated_at: new Date().toISOString() },
  rider: state.rider ? { id: state.rider.id, name: state.rider.name, location: { lat: 12.9716, lng: 77.5946, updated_at: new Date().toISOString() } } : null,
  eta_minutes: state.status === "DELIVERED" ? null : state.eta
});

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

    if (pathname === "/api/eval/actors" && req.method === "POST") {
      const body = await readJson(req);
      const riderCount = Number(body.riders ?? 0);
      const restaurantCount = Number(body.restaurants ?? 0);
      const customerCount = Number(body.customers ?? 0);
      const riders = Array.from({ length: riderCount }, (_, i) => ({ id: randomUUID(), token: `rider-${i}`, capacity: body.rider_capacity ?? 2 }));
      state.rider = { id: riders[0].id, name: "Eval Rider 1" };
      return json(res, 200, {
        riders,
        restaurants: Array.from({ length: restaurantCount }, () => ({ id: randomUUID(), token: "restaurant-demo" })),
        customers: Array.from({ length: customerCount }, () => ({ id: randomUUID(), token: "customer-demo" }))
      });
    }

    if (pathname === "/api/orders" && req.method === "POST") {
      const body = await readJson(req);
      state.order = { id: randomUUID(), total: body.total ?? 349 };
      state.status = "PAYMENT_PENDING";
      state.offer = null;
      return json(res, 201, { id: state.order.id, status: state.status, total: state.order.total, currency: "INR" });
    }

    if (pathname === "/api/eval/payments/succeed" && req.method === "POST") {
      await readJson(req);
      state.status = "PLACED";
      return json(res, 200, { ok: true, status: state.status });
    }

    const statusMatch = pathname.match(/^\/api\/orders\/([^/]+)\/status$/);
    if (statusMatch && req.method === "POST") {
      const body = await readJson(req);
      if (["ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"].includes(body.status)) state.status = body.status;
      if (state.status === "READY" && !state.offer) state.offer = { offer_id: randomUUID(), distance_m: 840, expires_at: new Date(Date.now() + 30000).toISOString() };
      if (state.status === "PICKED_UP") state.eta = 5;
      if (state.status === "DELIVERED") state.eta = 0;
      return json(res, 200, { status: state.status });
    }

    const offersMatch = pathname.match(/^\/api\/riders\/([^/]+)\/offers$/);
    if (offersMatch && req.method === "GET") {
      return json(res, 200, { offers: state.status === "READY" && state.offer ? [state.offer] : [] });
    }

    const acceptMatch = pathname.match(/^\/api\/riders\/([^/]+)\/offers\/accept$/);
    if (acceptMatch && req.method === "POST") {
      await readJson(req);
      return json(res, 200, { accepted: true, order_id: state.order?.id });
    }

    const requiredAcceptMatch = pathname.match(/^\/api\/riders\/([^/]+)\/offers\/([^/]+)\/accept$/);
    if (requiredAcceptMatch && req.method === "POST") {
      await readJson(req);
      return json(res, 200, { accepted: true, order_id: state.order?.id });
    }

    const orderMatch = pathname.match(/^\/api\/orders\/([^/]+)$/);
    if (orderMatch && req.method === "GET") {
      return json(res, 200, { id: state.order?.id, status: state.status, total: state.order?.total ?? 349, currency: "INR" });
    }

    const locationMatch = pathname.match(/^\/api\/riders\/([^/]+)\/location$/);
    if (locationMatch && req.method === "POST") {
      await readJson(req);
      state.eta = Math.max(1, state.eta - 1);
      return json(res, 200, { ok: true });
    }

    const trackMatch = pathname.match(/^\/api\/orders\/([^/]+)\/track$/);
    if (trackMatch) {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
      res.write(`retry: 3000\n\nevent: tracking\ndata: ${JSON.stringify(snapshot())}\n\n`);
      const timer = setInterval(() => {
        if (res.destroyed) return clearInterval(timer);
        res.write(`event: tracking\ndata: ${JSON.stringify(snapshot())}\n\n`);
      }, 3000);
      res.on("close", () => clearInterval(timer));
      return;
    }

    if (pathname === "/api/support/ask" && req.method === "POST") {
      const body = await readJson(req);
      const question = String(body.question || "").toLowerCase();
      const highStakes = /(accident|injury|unsafe|threat|harass|fraud|legal|emergency|charged twice|safety)/i.test(question);
      const policy = policies.find((item) => item.keywords.some((keyword) => question.includes(keyword)));
      let answer;
      let tools;
      if (highStakes) {
        answer = "I have escalated this as a safety or account-sensitive request. I should not decide or promise an outcome; a human support agent can review the order and account securely.";
        tools = ["get_order_tracking", "escalate_to_human"];
      } else if (policy) {
        answer = `${policy.answer} Your order is currently ${state.status.toLowerCase().replaceAll("_", " ")}.`;
        tools = ["lookup_store_policy", "get_order_tracking"];
      } else if (/where|status|track|arrive|eta/i.test(question)) {
        answer = `Order ${state.order?.id?.slice(0, 8).toUpperCase()} is ${state.status.toLowerCase().replaceAll("_", " ")}. Estimated arrival is ${state.eta} minutes.`;
        tools = ["get_order_tracking"];
      } else if (/late|delay|why|wait|stuck/i.test(question)) {
        answer = `I checked the live order and dispatch records. The order is ${state.status.toLowerCase().replaceAll("_", " ")}; the records do not confirm a specific delay reason.`;
        tools = ["get_order_tracking", "classify_dispatch_delay"];
      } else {
        answer = "I could not confidently match that request to a policy or live-order fact, so I am escalating it to a human rather than guessing.";
        tools = ["escalate_to_human"];
      }
      return json(res, 200, { answer, order_id: state.order?.id, status: state.status, tools_called: tools, facts: { eta_minutes: state.eta, delay_reason: null } });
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
