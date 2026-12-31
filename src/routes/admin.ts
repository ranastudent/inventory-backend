// Super-admin (platform operator) endpoints. Super admins are the users whose e-mail is listed in
// SUPERADMIN_EMAILS (comma separated). Without that variable nobody is a super admin.
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Plan, Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError, notFound } from "../lib/errors";
import { denyApiKey, requireAuth } from "../middleware/auth";
import { pageQuery, paging } from "../lib/validate";
import { PLANS, effectivePlan, usageOf } from "../services/plans";
import { startOfBdMonth, addDays } from "../lib/time";

export function superAdminEmails() {
  return (process.env.SUPERADMIN_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export async function isSuperAdmin(userId: string) {
  const list = superAdminEmails();
  if (!list.length) return false;
  const u = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  return !!u && list.includes(u.email.toLowerCase());
}

async function requireSuperAdmin(req: Request, _res: Response, next: NextFunction) {
  try {
    if (!(await isSuperAdmin(req.user!.id))) return next(new HttpError(403, "Super-admin access required"));
    next();
  } catch (e) {
    next(e);
  }
}

export const adminRouter = Router();
adminRouter.use(requireAuth, denyApiKey, requireSuperAdmin);

function planView(b: { plan: Plan; planExpiresAt: Date | null }) {
  const eff = effectivePlan(b);
  return { plan: b.plan, effectivePlan: eff, planExpiresAt: b.planExpiresAt, limits: PLANS[eff].limits };
}

adminRouter.get("/stats", async (_req, res) => {
  const month = startOfBdMonth();
  const [byPlan, businesses, suspended, users, salesThisMonth, active, all] = await Promise.all([
    prisma.business.groupBy({ by: ["plan"], _count: { _all: true } }),
    prisma.business.count(),
    prisma.business.count({ where: { suspended: true } }),
    prisma.user.count(),
    prisma.sale.count({ where: { createdAt: { gte: month } } }),
    prisma.sale.groupBy({ by: ["businessId"], where: { createdAt: { gte: addDays(new Date(), -7) } } }),
    prisma.business.findMany({ select: { plan: true, planExpiresAt: true, suspended: true } })
  ]);
  const paying = all.filter((b) => !b.suspended && effectivePlan(b) !== "FREE");
  res.json({
    businesses,
    suspended,
    users,
    salesThisMonth,
    activeLast7Days: active.length,
    byPlan: Object.fromEntries((["FREE", "BASIC", "PRO"] as Plan[]).map((p) => [p, byPlan.find((x) => x.plan === p)?._count._all ?? 0])),
    payingBusinesses: paying.length,
    estimatedMrrBdt: paying.reduce((s, b) => s + PLANS[effectivePlan(b)].priceBdtPerMonth, 0)
  });
});

adminRouter.get("/businesses", async (req, res) => {
  const q = pageQuery
    .extend({ q: z.string().trim().max(100).optional(), plan: z.enum(["FREE", "BASIC", "PRO"]).optional(), suspended: z.enum(["true", "false"]).optional() })
    .parse(req.query);
  const where: Prisma.BusinessWhereInput = {};
  if (q.plan) where.plan = q.plan;
  if (q.suspended) where.suspended = q.suspended === "true";
  if (q.q) where.OR = [{ name: { contains: q.q, mode: "insensitive" } }, { users: { some: { email: { contains: q.q, mode: "insensitive" } } } }];
  const [items, total] = await Promise.all([
    prisma.business.findMany({
      where,
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        name: true,
        phone: true,
        plan: true,
        planExpiresAt: true,
        suspended: true,
        createdAt: true,
        users: { where: { role: "OWNER" }, select: { name: true, email: true }, take: 1 },
        _count: { select: { users: true, products: true, sales: true } }
      },
      ...paging(q)
    }),
    prisma.business.count({ where })
  ]);
  res.json({
    items: items.map(({ users, _count, ...b }) => ({ ...b, effectivePlan: effectivePlan(b), owner: users[0] ?? null, counts: _count })),
    total,
    page: q.page,
    pageSize: q.pageSize
  });
});

adminRouter.get("/businesses/:id", async (req, res) => {
  const b = await prisma.business.findUnique({
    where: { id: String(req.params.id) },
    select: { id: true, name: true, phone: true, address: true, plan: true, planExpiresAt: true, suspended: true, aiDailyLimit: true, createdAt: true, users: { select: { id: true, name: true, email: true, role: true } } }
  });
  if (!b) throw notFound("Business");
  res.json({ ...b, ...planView(b), usage: await usageOf(prisma, b.id) });
});

const updateSchema = z.object({
  plan: z.enum(["FREE", "BASIC", "PRO"]).optional(),
  planExpiresAt: z.coerce.date().nullable().optional(),
  suspended: z.boolean().optional(),
  aiDailyLimit: z.number().int().min(0).max(10000).optional()
});

adminRouter.put("/businesses/:id", async (req, res) => {
  const data = updateSchema.parse(req.body);
  const existing = await prisma.business.findUnique({ where: { id: String(req.params.id) } });
  if (!existing) throw notFound("Business");
  const b = await prisma.business.update({
    where: { id: existing.id },
    data,
    select: { id: true, name: true, plan: true, planExpiresAt: true, suspended: true, aiDailyLimit: true }
  });
  await prisma.activityLog.create({
    data: { businessId: b.id, userId: req.user!.id, action: "admin_update", entity: "business", entityId: b.id, meta: JSON.parse(JSON.stringify(data)) }
  });
  res.json({ ...b, ...planView(b) });
});
