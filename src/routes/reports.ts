import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { addDays, parseRange } from "../lib/time";
import { dailySales, salesTotals, stockValue } from "../services/analytics";
import { reorderSuggestions } from "../services/reorder";
import { dec } from "../lib/decimal";

export const reportsRouter = Router();
reportsRouter.use(requireRole("OWNER", "MANAGER"));

const rangeQuery = z.object({ from: z.string().optional(), to: z.string().optional() });

export function range(query: unknown, defaultDays = 30) {
  const q = rangeQuery.parse(query);
  try {
    const r = parseRange(q.from, q.to, defaultDays);
    if (r.from >= r.to) throw new Error();
    if (r.to.getTime() - r.from.getTime() > 3700 * 86400000) throw badRequest("Date range is too large (max 10 years)");
    return r;
  } catch (e) {
    if (e instanceof Error && "status" in e) throw e;
    throw badRequest("Invalid from/to date. Use YYYY-MM-DD.");
  }
}

export async function salesReport(businessId: string, from: Date, to: Date) {
  const [totals, days] = await Promise.all([salesTotals(businessId, from, to), dailySales(businessId, from, to)]);
  return { from, to, totals, days };
}

reportsRouter.get("/sales", async (req, res) => {
  const { from, to } = range(req.query);
  res.json(await salesReport(bid(req), from, to));
});

export async function stockReport(businessId: string, categoryId?: string) {
  const products = await prisma.product.findMany({
    where: { businessId, active: true, ...(categoryId ? { categoryId } : {}) },
    orderBy: { name: "asc" },
    include: { category: { select: { id: true, name: true } } }
  });
  const items = products.map((p) => ({
    id: p.id,
    name: p.name,
    sku: p.sku,
    unit: p.unit,
    category: p.category,
    stock: p.stock,
    reorderLevel: p.reorderLevel,
    costPrice: p.costPrice,
    salePrice: p.salePrice,
    stockValue: dec(Prisma.Decimal.max(p.stock, 0)).mul(p.costPrice).toDecimalPlaces(2),
    retailValue: dec(Prisma.Decimal.max(p.stock, 0)).mul(p.salePrice).toDecimalPlaces(2),
    lowStock: p.stock.lessThanOrEqualTo(p.reorderLevel)
  }));
  const totals = await stockValue(businessId);
  return {
    items,
    totals: {
      products: items.length,
      stockValue: categoryId ? items.reduce((a, i) => a.add(i.stockValue), dec(0)) : totals.cost,
      retailValue: categoryId ? items.reduce((a, i) => a.add(i.retailValue), dec(0)) : totals.retail,
      lowStockCount: items.filter((i) => i.lowStock).length
    }
  };
}

reportsRouter.get("/stock", async (req, res) => {
  const { categoryId } = z.object({ categoryId: z.string().optional() }).parse(req.query);
  res.json(await stockReport(bid(req), categoryId));
});

export async function topProducts(businessId: string, from: Date, to: Date, limit: number) {
  const rows = await prisma.$queryRaw<
    { productId: string; name: string; sku: string; unit: string; quantity: Prisma.Decimal; revenue: Prisma.Decimal; cost: Prisma.Decimal }[]
  >`
    SELECT si."productId", p."name", p."sku", p."unit",
           SUM(si."quantity") AS quantity, SUM(si."total") AS revenue, SUM(si."quantity" * si."unitCost") AS cost
    FROM "SaleItem" si
    JOIN "Sale" s ON s."id" = si."saleId"
    JOIN "Product" p ON p."id" = si."productId"
    WHERE s."businessId" = ${businessId} AND s."date" >= ${from} AND s."date" < ${to}
    GROUP BY si."productId", p."name", p."sku", p."unit"
    ORDER BY revenue DESC
    LIMIT ${limit}`;
  return rows.map((r) => ({
    productId: r.productId,
    name: r.name,
    sku: r.sku,
    unit: r.unit,
    quantity: dec(r.quantity),
    revenue: dec(r.revenue),
    totalCost: dec(r.cost).toDecimalPlaces(2),
    profit: dec(r.revenue).sub(dec(r.cost)).toDecimalPlaces(2)
  }));
}

reportsRouter.get("/top-products", async (req, res) => {
  const { from, to } = range(req.query);
  const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(10) }).parse(req.query);
  res.json({ from, to, items: await topProducts(bid(req), from, to, limit) });
});

export async function deadStock(businessId: string, days: number) {
  const since = addDays(new Date(), -days);
  const rows = await prisma.$queryRaw<
    { id: string; name: string; sku: string; unit: string; stock: Prisma.Decimal; costPrice: Prisma.Decimal; lastSaleAt: Date | null }[]
  >`
    SELECT p."id", p."name", p."sku", p."unit", p."stock", p."costPrice",
           (SELECT MAX(m."createdAt") FROM "StockMovement" m WHERE m."productId" = p."id" AND m."type" = 'SALE') AS "lastSaleAt"
    FROM "Product" p
    WHERE p."businessId" = ${businessId} AND p."active" = true AND p."stock" > 0
      AND NOT EXISTS (
        SELECT 1 FROM "StockMovement" m
        WHERE m."productId" = p."id" AND m."type" = 'SALE' AND m."createdAt" >= ${since}
      )
    ORDER BY p."stock" * p."costPrice" DESC`;
  const items = rows.map((r) => ({ ...r, stockValue: dec(r.stock).mul(r.costPrice).toDecimalPlaces(2) }));
  return { days, since, items, totalValue: items.reduce((a, i) => a.add(i.stockValue), dec(0)) };
}

reportsRouter.get("/dead-stock", async (req, res) => {
  const { days } = z.object({ days: z.coerce.number().int().min(1).max(3650).default(30) }).parse(req.query);
  res.json(await deadStock(bid(req), days));
});

export async function profitLoss(businessId: string, from: Date, to: Date) {
  const [sales, expenseRows] = await Promise.all([
    salesTotals(businessId, from, to),
    prisma.expense.groupBy({ by: ["categoryId"], where: { businessId, date: { gte: from, lt: to } }, _sum: { amount: true } })
  ]);
  const cats = await prisma.expenseCategory.findMany({ where: { businessId, id: { in: expenseRows.map((r) => r.categoryId).filter((x): x is string => !!x) } } });
  const names = new Map(cats.map((c) => [c.id, c.name]));
  const expenses = expenseRows
    .map((r) => ({ categoryId: r.categoryId, category: r.categoryId ? (names.get(r.categoryId) ?? "Unknown") : "Uncategorized", amount: dec(r._sum.amount) }))
    .sort((a, b) => b.amount.comparedTo(a.amount));
  const totalExpenses = expenses.reduce((a, e) => a.add(e.amount), dec(0));
  // Revenue excludes VAT (collected for the government) and is net of customer returns
  const revenue = sales.netTotal.sub(sales.vat);
  const grossProfit = sales.profit;
  return {
    from,
    to,
    grossSales: sales.total,
    returns: sales.returnsTotal,
    discount: sales.discount,
    vat: sales.vat,
    revenue,
    costOfGoodsSold: sales.costTotal,
    grossProfit,
    expenses,
    totalExpenses,
    netProfit: grossProfit.sub(totalExpenses)
  };
}

reportsRouter.get("/profit-loss", async (req, res) => {
  const { from, to } = range(req.query);
  res.json(await profitLoss(bid(req), from, to));
});

reportsRouter.get("/reorder", async (req, res) => {
  const q = z
    .object({ days: z.coerce.number().int().min(7).max(365).default(30), coverDays: z.coerce.number().int().min(1).max(180).default(14) })
    .parse(req.query);
  res.json(await reorderSuggestions(bid(req), q));
});
