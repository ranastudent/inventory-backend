import type { NextFunction, Request, Response } from "express";
import { HttpError } from "./errors";

/**
 * Small in-memory fixed-window limiter per client IP (one Render instance, so memory is enough).
 * Used on the public login endpoints to slow down password guessing and token spraying.
 */
export function rateLimit(opts: { name: string; max: number; windowMs: number }) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    // Tests log in hundreds of times from one address
    if (process.env.NODE_ENV === "test" && !process.env.RATE_LIMIT_IN_TESTS) return next();
    const now = Date.now();
    const key = req.ip ?? "unknown";
    let h = hits.get(key);
    if (!h || h.resetAt <= now) {
      h = { count: 0, resetAt: now + opts.windowMs };
      hits.set(key, h);
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
    }
    h.count += 1;
    if (h.count > opts.max) {
      const minutes = Math.ceil((h.resetAt - now) / 60_000);
      return next(new HttpError(429, `Too many login attempts. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`));
    }
    next();
  };
}

/** Shared by POST /api/auth/login and POST /api/auth/google: 20 tries per IP per 10 minutes. */
export const loginLimiter = rateLimit({ name: "login", max: 20, windowMs: 10 * 60_000 });
