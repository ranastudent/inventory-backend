import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { bid, requireRole } from "../middleware/auth";
import { pageQuery, paging } from "../lib/validate";

export const activityRouter = Router();
activityRouter.use(requireRole("OWNER", "MANAGER"));

activityRouter.get("/", async (req, res) => {
  const q = pageQuery.extend({ entity: z.string().optional(), userId: z.string().optional() }).parse(req.query);
  const businessId = bid(req);
  const where: Prisma.ActivityLogWhereInput = { businessId };
  if (q.entity) where.entity = q.entity;
  if (q.userId) where.userId = q.userId;
  const [rows, total] = await Promise.all([
    prisma.activityLog.findMany({ where, orderBy: { createdAt: "desc" }, ...paging(q) }),
    prisma.activityLog.count({ where })
  ]);
  const users = await prisma.user.findMany({
    where: { businessId, id: { in: [...new Set(rows.map((r) => r.userId).filter((x): x is string => !!x))] } },
    select: { id: true, name: true }
  });
  const names = new Map(users.map((u) => [u.id, u.name]));
  res.json({ items: rows.map((r) => ({ ...r, userName: r.userId ? (names.get(r.userId) ?? null) : null })), total, page: q.page, pageSize: q.pageSize });
});
