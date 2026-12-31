import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import type { Role } from "@prisma/client";
import { env } from "../lib/env";
import { HttpError, forbidden } from "../lib/errors";
import { prisma } from "../lib/prisma";
import { sha256 } from "../lib/secretBox";

export interface AuthUser {
  id: string;
  businessId: string;
  role: Role;
  name: string;
  /** Login session (Phase 6); absent for API keys and tokens issued before sessions existed */
  sessionId?: string;
  /** Set when the request is made with an API key */
  apiKeyId?: string;
  isDemo?: boolean;
  suspended?: boolean;
}

declare module "express-serve-static-core" {
  interface Request {
    user?: AuthUser;
  }
}

interface TokenPayload {
  id: string;
  businessId: string;
  role: Role;
  name: string;
  sid?: string;
  purpose?: string;
}

export function signToken(user: Pick<AuthUser, "id" | "businessId" | "role" | "name"> & { sid?: string }): string {
  return jwt.sign({ id: user.id, businessId: user.businessId, role: user.role, name: user.name, sid: user.sid }, env.jwtSecret, {
    expiresIn: env.jwtExpiresIn as jwt.SignOptions["expiresIn"]
  });
}

/** Lifetime of a login, from JWT_EXPIRES_IN (e.g. 7d, 12h, 3600) */
export function tokenLifetimeMs(v = env.jwtExpiresIn): number {
  const m = /^(\d+)\s*([smhd]?)$/.exec(String(v).trim());
  if (!m) return 7 * 86_400_000;
  const n = Number(m[1]);
  return n * ({ s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, "": 1000 } as Record<string, number>)[m[2]];
}

export const API_KEY_PREFIX = "ss_live_";
const SEEN_EVERY_MS = 5 * 60_000;

async function fromApiKey(key: string): Promise<AuthUser> {
  const k = await prisma.apiKey.findUnique({ where: { keyHash: sha256(key) }, include: { business: { select: { suspended: true, isDemo: true } } } });
  if (!k || k.revokedAt) throw new HttpError(401, "Invalid or revoked API key");
  if (!k.lastUsedAt || Date.now() - k.lastUsedAt.getTime() > SEEN_EVERY_MS) {
    prisma.apiKey.update({ where: { id: k.id }, data: { lastUsedAt: new Date() } }).catch(() => undefined);
  }
  return { id: `apikey:${k.id}`, businessId: k.businessId, role: k.role, name: `API key: ${k.name}`, apiKeyId: k.id, suspended: k.business.suspended, isDemo: k.business.isDemo };
}

async function fromJwt(token: string): Promise<AuthUser> {
  let payload: TokenPayload;
  try {
    payload = jwt.verify(token, env.jwtSecret) as TokenPayload;
  } catch {
    throw new HttpError(401, "Invalid or expired token");
  }
  if (payload.purpose) throw new HttpError(401, "Invalid or expired token");
  const select = { active: true, role: true, name: true, businessId: true, business: { select: { suspended: true, isDemo: true } } } as const;
  if (payload.sid) {
    const s = await prisma.userSession.findUnique({ where: { id: payload.sid }, include: { user: { select } } });
    if (!s || s.revokedAt || s.expiresAt < new Date() || s.userId !== payload.id) throw new HttpError(401, "This login has ended. Please log in again.");
    if (!s.user.active) throw new HttpError(401, "Account not found or disabled");
    if (Date.now() - s.lastSeenAt.getTime() > SEEN_EVERY_MS) {
      prisma.userSession.update({ where: { id: s.id }, data: { lastSeenAt: new Date() } }).catch(() => undefined);
    }
    // Role and name come from the database, so changes apply at once
    return { id: payload.id, businessId: s.user.businessId, role: s.user.role, name: s.user.name, sessionId: s.id, suspended: s.user.business.suspended, isDemo: s.user.business.isDemo };
  }
  // Tokens issued before Phase 6 (no session): still checked against the account
  const u = await prisma.user.findUnique({ where: { id: payload.id }, select });
  if (!u || !u.active) throw new HttpError(401, "Account not found or disabled");
  return { id: payload.id, businessId: u.businessId, role: u.role, name: u.name, suspended: u.business.suspended, isDemo: u.business.isDemo };
}

export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  try {
    const header = req.headers.authorization;
    const apiKey = typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"] : header?.startsWith(`Bearer ${API_KEY_PREFIX}`) ? header.slice(7) : null;
    if (apiKey) {
      req.user = await fromApiKey(apiKey.trim());
      return next();
    }
    if (!header?.startsWith("Bearer ")) return next(new HttpError(401, "Authentication required"));
    req.user = await fromJwt(header.slice(7));
    next();
  } catch (e) {
    next(e);
  }
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) return next(new HttpError(401, "Authentication required"));
    if (!roles.includes(req.user.role)) return next(forbidden());
    next();
  };
}

/** For account and security settings: a person must be logged in (not an API key). */
export function denyApiKey(req: Request, _res: Response, next: NextFunction) {
  if (req.user?.apiKeyId) return next(new HttpError(403, "API keys cannot use this endpoint"));
  next();
}

/** Blocks features with outside effects or costs (SMS, AI, outgoing webhooks, new users...) in demo businesses. */
export function blockDemo(req: Request, _res: Response, next: NextFunction) {
  if (req.user?.isDemo) return next(new HttpError(403, "Not available in the demo. Create a free account to use this."));
  next();
}

/** Business id of the logged-in user. Only call after requireAuth. */
export function bid(req: Request): string {
  if (!req.user) throw new HttpError(401, "Authentication required");
  return req.user.businessId;
}
