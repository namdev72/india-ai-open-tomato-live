import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyJWT } from "@fastify/jwt";
import { z } from "zod";
import { AppError } from "./domain/errors.js";

export type Role = "customer" | "restaurant" | "rider" | "admin";
export type TokenUser = FastifyJWT["user"];

declare module "@fastify/jwt" {
  interface FastifyJWT {
    payload: { sub: string; role: Role; email?: string };
    user: { sub: string; role: Role; email?: string };
  }
}

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export async function authenticate(request: FastifyRequest, _reply?: FastifyReply, roles?: Role[]): Promise<TokenUser> {
  try {
    await request.jwtVerify();
  } catch {
    throw new AppError("UNAUTHORIZED", "Sign in to continue.", 401);
  }
  if (roles && !roles.includes(request.user.role)) {
    throw new AppError("FORBIDDEN", "Your account role cannot perform this action.", 403);
  }
  return request.user;
}

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw new AppError("VALIDATION_ERROR", "The request contains invalid fields.", 400, result.error.issues.map((issue) => ({
      field: issue.path.join("."), message: issue.message
    })));
  }
  return result.data;
}

export const uuidSchema = z.string().uuid();
