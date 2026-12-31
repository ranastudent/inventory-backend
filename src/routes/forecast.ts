import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { notFound } from "../lib/errors";
import { bid } from "../middleware/auth";
import { forecastProducts } from "../services/forecast";

export const forecastRouter = Router();

const q = z.object({
  history: z.coerce.number().int().min(14).max(365).default(56),
  horizon: z.coerce.number().int().min(1).max(90).default(14)
});

forecastRouter.get("/", async (req, res) => {
  const opts = q.extend({ limit: z.coerce.number().int().min(1).max(100).default(20) }).parse(req.query);
  const all = await forecastProducts(bid(req), { historyDays: opts.history, horizon: opts.horizon });
  const items = all
    .sort((a, b) => b.total - a.total)
    .slice(0, opts.limit)
    .map(({ history: _h, days: _d, ...rest }) => rest);
  res.json({ history: opts.history, horizon: opts.horizon, items, stockoutSoon: items.filter((i) => i.stockoutDate).map((i) => ({ productId: i.product.id, name: i.product.name, stockoutDate: i.stockoutDate })) });
});

forecastRouter.get("/products/:id", async (req, res) => {
  const opts = q.parse(req.query);
  const businessId = bid(req);
  const p = await prisma.product.findFirst({ where: { id: String(req.params.id), businessId }, select: { id: true } });
  if (!p) throw notFound("Product");
  const [f] = await forecastProducts(businessId, { productIds: [p.id], historyDays: opts.history, horizon: opts.horizon });
  res.json(f);
});
