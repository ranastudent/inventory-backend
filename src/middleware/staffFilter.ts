import type { NextFunction, Request, Response } from "express";

/**
 * STAFF must not see purchase costs or profit. Instead of remembering this in every handler,
 * strip these keys from every JSON response sent to a STAFF user.
 */
export { strip as stripSensitive };
export const SENSITIVE_KEYS = new Set([
  "costPrice",
  "unitCost",
  "costTotal",
  "profit",
  "grossProfit",
  "netProfit",
  "monthProfit",
  "todayProfit",
  "stockValue",
  "stockValueCost",
  "margin",
  "totalCost"
]);

function strip(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(strip);
  if (v && typeof v === "object" && !(v instanceof Date)) {
    // Prisma.Decimal and other value objects serialize themselves
    if (typeof (v as { toJSON?: unknown }).toJSON === "function" && !(v.constructor === Object)) return v;
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (SENSITIVE_KEYS.has(k)) continue;
      out[k] = strip(val);
    }
    return out;
  }
  return v;
}

export function staffFilter(req: Request, res: Response, next: NextFunction) {
  if (req.user?.role !== "STAFF") return next();
  const json = res.json.bind(res);
  res.json = (body?: unknown) => json(strip(body));
  next();
}
