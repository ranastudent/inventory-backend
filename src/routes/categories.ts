import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";

export const categoriesRouter = Router();
const body = z.object({ name: z.string().trim().min(1).max(80) });

categoriesRouter.get("/", async (req, res) => {
  const items = await prisma.category.findMany({
    where: { businessId: bid(req) },
    orderBy: { name: "asc" },
    include: { _count: { select: { products: { where: { active: true } } } } }
  });
  res.json(items.map(({ _count, ...c }) => ({ ...c, productCount: _count.products })));
});

categoriesRouter.post("/", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = body.parse(req.body);
  const cat = await withTx(async (tx) => {
    const c = await tx.category.create({ data: { businessId: bid(req), name: data.name } });
    await logActivity(tx, req, "create", "category", c.id, { name: c.name });
    return c;
  });
  res.status(201).json(cat);
});

categoriesRouter.put("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = body.parse(req.body);
  const existing = await prisma.category.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!existing) throw notFound("Category");
  const cat = await prisma.category.update({ where: { id: existing.id }, data: { name: data.name } });
  res.json(cat);
});

categoriesRouter.delete("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const existing = await prisma.category.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!existing) throw notFound("Category");
  await withTx(async (tx) => {
    await tx.category.delete({ where: { id: existing.id } }); // products keep existing with categoryId = null
    await logActivity(tx, req, "delete", "category", existing.id, { name: existing.name });
  });
  res.status(204).end();
});
