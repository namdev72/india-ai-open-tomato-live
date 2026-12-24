import "dotenv/config";
import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default("0.0.0.0"),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  WEBHOOK_SECRET: z.string().min(1),
  EVAL_MODE: z.string().default("false").transform((v) => v.toLowerCase() === "true"),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  OFFER_TTL_SECONDS: z.coerce.number().int().positive().default(30),
  LOCATION_TTL_SECONDS: z.coerce.number().int().positive().default(60),
  ALLOWED_ORIGIN: z.string().default("*")
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const config = parsed.data;
