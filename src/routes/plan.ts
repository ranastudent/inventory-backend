import { Router, type NextFunction, type Request, type Response } from "express";
import { prisma } from "../lib/prisma";
import { HttpError } from "../lib/errors";
import { bid } from "../middleware/auth";
import { PLANS, aiLimitFor, effectivePlan, usageOf } from "../services/plans";
import { bdDateKey } from "../lib/time";

/** Public: plan catalogue for the pricing page */
export const publicPlansRouter = Router();
publicPlansRouter.get("/", (_req, res) => {
  res.json(Object.entries(PLANS).map(([id, p]) => ({ id, ...p })));
});

/** Current business's plan, limits and usage */
export const planRouter = Router();
planRouter.get("/", async (req, res) => {
  const businessId = bid(req);
  const b = await prisma.business.findUniqueOrThrow({ where: { id: businessId }, select: { plan: true, planExpiresAt: true } });
  const eff = effectivePlan(b);
  const [usage, aiLimit, ai] = await Promise.all([
    usageOf(prisma, businessId),
    aiLimitFor(businessId),
    prisma.aiUsage.findUnique({ where: { businessId_day: { businessId, day: bdDateKey(new Date()) } } })
  ]);
  res.json({
    plan: b.plan,
    effectivePlan: eff,
    planExpiresAt: b.planExpiresAt,
    expired: eff !== b.plan,
    limits: { ...PLANS[eff].limits, aiPerDay: aiLimit },
    features: PLANS[eff].features,
    usage: { ...usage, aiToday: ai?.count ?? 0 },
    upgradeContact: process.env.UPGRADE_CONTACT ?? null
  });
});

/** Blocks every business route of a suspended business (login and /api/auth/me still work). */
export async function blockSuspended(req: Request, _res: Response, next: NextFunction) {
  try {
    const suspended = req.user?.suspended ?? (await prisma.business.findUnique({ where: { id: bid(req) }, select: { suspended: true } }))?.suspended;
    if (suspended === undefined) return next(new HttpError(401, "Business not found"));
    if (suspended) return next(new HttpError(403, "This business account is suspended. Please contact support."));
    next();
  } catch (e) {
    next(e);
  }
}
