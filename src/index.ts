import Fastify from "fastify";
import cors from "@fastify/cors";
import jwt from "@fastify/jwt";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { readFile } from "node:fs/promises";
import { config } from "./config.js";
import { db, redis, closeConnections } from "./db.js";
import { AppError } from "./domain/errors.js";
import { registerApi } from "./api.js";
import { startDispatchWorker } from "./dispatch-worker.js";
import { startEventBus } from "./events.js";
import { migrateDatabase } from "./schema.js";

const app = Fastify({
  logger: {
    level: config.NODE_ENV === "production" ? "info" : "debug",
    redact: ["req.headers.authorization", "req.headers.x-signature", "req.body.password", "req.body.token"]
  },
  trustProxy: true,
  bodyLimit: 1_048_576
});

app.removeContentTypeParser("application/json");
app.addContentTypeParser("application/json", { parseAs: "string" }, (request, raw, done) => {
  const rawBody = typeof raw === "string" ? raw : raw.toString("utf8");
  request.rawBody = rawBody;
  try { done(null, JSON.parse(rawBody)); }
  catch (error) { done(error as Error); }
});

await app.register(cors, { origin: config.ALLOWED_ORIGIN === "*" ? true : config.ALLOWED_ORIGIN.split(",").map((value) => value.trim()) });
await app.register(jwt, { secret: config.JWT_SECRET });
await app.register(rateLimit, {
  global: true,
  max: 180,
  timeWindow: "1 minute",
  redis,
  keyGenerator: (request) => {
    const authorization = request.headers.authorization;
    if (authorization?.startsWith("Bearer ")) {
      try {
        const payload = app.jwt.verify(authorization.slice(7)) as { sub?: unknown };
        if (typeof payload.sub === "string" && /^[0-9a-f-]{36}$/i.test(payload.sub)) return `${request.ip}:actor:${payload.sub}`;
      } catch { /* invalid tokens share the IP bucket */ }
    }
    return request.ip;
  },
  errorResponseBuilder: (request, context) => ({ error: { code: "RATE_LIMITED", message: `Rate limit exceeded. Try again in ${Math.ceil(context.ttl / 1000)} seconds.`, request_id: request.id } })
});
await app.register(swagger, {
  openapi: {
    info: { title: "Tomato Live Dispatch API", version: "1.0.0", description: "Payment-gated ordering, race-safe rider dispatch, live ETA tracking, and grounded delivery support." },
    servers: [{ url: "/", description: "Current deployment" }],
    security: [{ bearerAuth: [] }],
    tags: [
      { name: "auth", description: "JWT authentication and role accounts" }, { name: "orders", description: "Payment-gated order state machine" },
      { name: "riders", description: "Rider location pings and dispatch offers" }, { name: "tracking", description: "Live customer tracking" },
      { name: "payments", description: "Signed payment provider webhook" }, { name: "support", description: "Grounded order support tools" },
      { name: "evaluation", description: "Competition evaluation hooks" }, { name: "system", description: "Readiness" }
    ],
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" } } }
  }
});
await app.register(swaggerUi, { routePrefix: "/docs", uiConfig: { docExpansion: "list", deepLinking: true } });

app.setErrorHandler((error, request, reply) => {
  if (error instanceof AppError) {
    return reply.code(error.statusCode).send({ error: { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}), request_id: request.id } });
  }
  if ((error as { validation?: unknown }).validation) {
    return reply.code(400).send({ error: { code: "VALIDATION_ERROR", message: "The request contains invalid fields.", details: (error as { validation: unknown }).validation, request_id: request.id } });
  }
  const status = (error as { statusCode?: number }).statusCode;
  if (status === 429) return reply.code(429).send({ error: { code: "RATE_LIMITED", message: (error as Error).message, request_id: request.id } });
  if (status && status < 500) return reply.code(status).send({ error: { code: "REQUEST_REJECTED", message: (error as Error).message, request_id: request.id } });
  request.log.error({ err: error }, "Unhandled request error");
  return reply.code(500).send({ error: { code: "INTERNAL_ERROR", message: "The request could not be completed.", request_id: request.id } });
});

await app.register(registerApi);
app.get("/", async (_request, reply) => reply.type("text/html; charset=utf-8").send(await readFile("public/index.html", "utf8")));
app.get("/app.css", async (_request, reply) => reply.type("text/css; charset=utf-8").send(await readFile("public/app.css", "utf8")));
app.get("/app.js", async (_request, reply) => reply.type("application/javascript; charset=utf-8").send(await readFile("public/app.js", "utf8")));
app.get("/support-overrides.css", async (_request, reply) => reply.type("text/css; charset=utf-8").send(await readFile("public/support-overrides.css", "utf8")));

let stopWorker: (() => void) | undefined;
let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "Shutting down Tomato Live");
  stopWorker?.();
  await app.close();
  await closeConnections();
  process.exit(0);
}

try {
  await migrateDatabase();
  await redis.ping();
  await startEventBus();
  stopWorker = startDispatchWorker();
  await app.listen({ port: config.PORT, host: config.HOST });
  app.log.info({ port: config.PORT }, "Tomato Live API ready");
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
} catch (error) {
  app.log.error({ err: error }, "Startup failed");
  await closeConnections();
  process.exit(1);
}
