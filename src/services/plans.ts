// SaaS plans: usage limits per business. null = unlimited.
import type { Plan, Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError } from "../lib/errors";
import { startOfBdMonth } from "../lib/time";

export interface PlanLimits {
  products: number | null;
  users: number | null;
  warehouses: number | null;
  salesPerMonth: number | null;
  aiPerDay: number;
  smsPerMonth: number | null;
  shipmentsPerMonth: number | null;
  chatMessagesPerMonth: number | null;
}

export const FEATURES = [
  "shareLinks",
  "stockCount",
  "cashbook",
  "labels",
  "purchaseOrders",
  "priceLists",
  "loyalty",
  "installments",
  "advancedReports",
  "apiAccess"
] as const;
export type Feature = (typeof FEATURES)[number];
const FREE_FEATURES: Feature[] = ["shareLinks", "stockCount", "cashbook", "labels"];
const BASIC_FEATURES: Feature[] = [...FREE_FEATURES, "purchaseOrders", "priceLists", "loyalty", "installments", "advancedReports"];

export const PLANS: Record<Plan, { name: string; priceBdtPerMonth: number; limits: PlanLimits; features: Feature[] }> = {
  FREE: {
    name: "Free",
    priceBdtPerMonth: 0,
    limits: { products: 200, users: 3, warehouses: 2, salesPerMonth: 500, aiPerDay: 10, smsPerMonth: 50, shipmentsPerMonth: 30, chatMessagesPerMonth: 300 },
    features: FREE_FEATURES
  },
  BASIC: {
    name: "Basic",
    priceBdtPerMonth: 499,
    limits: { products: 2000, users: 10, warehouses: 5, salesPerMonth: 5000, aiPerDay: 50, smsPerMonth: 500, shipmentsPerMonth: 500, chatMessagesPerMonth: 5000 },
    features: BASIC_FEATURES
  },
  PRO: {
    name: "Pro",
    priceBdtPerMonth: 1499,
    limits: { products: null, users: null, warehouses: null, salesPerMonth: null, aiPerDay: 200, smsPerMonth: 3000, shipmentsPerMonth: null, chatMessagesPerMonth: null },
    features: [...FEATURES]
  }
};

export type LimitKey = Exclude<keyof PlanLimits, "aiPerDay">;

/** Plan in force: an expired paid plan falls back to FREE. */
export function effectivePlan(b: { plan: Plan; planExpiresAt: Date | null }, now = new Date()): Plan {
  if (b.plan !== "FREE" && b.planExpiresAt && b.planExpiresAt < now) return "FREE";
  return b.plan;
}

type Db = Prisma.TransactionClient | typeof prisma;

export async function usageOf(db: Db, businessId: string, now = new Date()) {
  const month = startOfBdMonth(now);
  const [products, users, warehouses, salesPerMonth, smsPerMonth, shipmentsPerMonth, chatMessagesPerMonth] = await Promise.all([
    db.product.count({ where: { businessId, active: true } }),
    db.user.count({ where: { businessId } }),
    db.warehouse.count({ where: { businessId, active: true } }),
    db.sale.count({ where: { businessId, createdAt: { gte: month } } }),
    db.smsLog.count({ where: { businessId, delivered: true, createdAt: { gte: month } } }),
    db.shipment.count({ where: { businessId, createdAt: { gte: month } } }),
    db.chatMessage.count({ where: { conversation: { businessId }, direction: "IN", createdAt: { gte: month } } })
  ]);
  return { products, users, warehouses, salesPerMonth, smsPerMonth, shipmentsPerMonth, chatMessagesPerMonth };
}

const LABEL: Record<LimitKey, string> = {
  products: "products",
  users: "users",
  warehouses: "warehouses",
  salesPerMonth: "sales this month",
  smsPerMonth: "SMS this month",
  shipmentsPerMonth: "courier shipments this month",
  chatMessagesPerMonth: "chatbot messages this month"
};

/** Throws 402 when adding `adding` more of `key` would pass the plan's limit. */
export async function assertWithinLimit(db: Db, businessId: string, key: LimitKey, adding = 1) {
  const b = await db.business.findUniqueOrThrow({ where: { id: businessId }, select: { plan: true, planExpiresAt: true } });
  const plan = effectivePlan(b);
  const limit = PLANS[plan].limits[key];
  if (limit === null) return;
  const usage = (await usageOf(db, businessId))[key];
  if (usage + adding > limit) {
    throw new HttpError(402, `Your ${PLANS[plan].name} plan allows ${limit} ${LABEL[key]}. Upgrade the plan to add more.`, {
      plan,
      limit,
      used: usage,
      key
    });
  }
}

export async function aiLimitFor(businessId: string) {
  const b = await prisma.business.findUniqueOrThrow({ where: { id: businessId }, select: { plan: true, planExpiresAt: true, aiDailyLimit: true } });
  return Math.min(b.aiDailyLimit, PLANS[effectivePlan(b)].limits.aiPerDay);
}

const FEATURE_LABEL: Record<Feature, string> = {
  shareLinks: "Invoice and statement links",
  stockCount: "Stock counting",
  cashbook: "Cashbook and day closing",
  labels: "Barcode labels",
  purchaseOrders: "Purchase orders",
  priceLists: "Price lists",
  loyalty: "Loyalty points and coupons",
  installments: "Installments",
  advancedReports: "Advanced reports",
  apiAccess: "API keys and webhooks"
};

export async function hasFeature(db: Db, businessId: string, feature: Feature) {
  const b = await db.business.findUniqueOrThrow({ where: { id: businessId }, select: { plan: true, planExpiresAt: true } });
  return PLANS[effectivePlan(b)].features.includes(feature);
}

/** Throws 402 when the business's plan does not include the feature. */
export async function assertFeature(db: Db, businessId: string, feature: Feature) {
  const b = await db.business.findUniqueOrThrow({ where: { id: businessId }, select: { plan: true, planExpiresAt: true } });
  const plan = effectivePlan(b);
  if (PLANS[plan].features.includes(feature)) return;
  const needed = (["FREE", "BASIC", "PRO"] as Plan[]).find((p) => PLANS[p].features.includes(feature));
  throw new HttpError(402, `${FEATURE_LABEL[feature]} is not included in the ${PLANS[plan].name} plan. Upgrade to ${needed ? PLANS[needed].name : "a paid plan"}.`, {
    plan,
    feature,
    requiredPlan: needed
  });
}

/** Express middleware form of assertFeature */
export function requireFeature(feature: Feature) {
  return async (req: import("express").Request, _res: import("express").Response, next: import("express").NextFunction) => {
    try {
      await assertFeature(prisma, req.user!.businessId, feature);
      next();
    } catch (e) {
      next(e);
    }
  };
}
