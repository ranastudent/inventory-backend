// Advanced reports (BASIC/PRO): busy hours, staff performance and commission, product margins,
// ABC analysis and the VAT report.
import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { bid, requireRole } from "../middleware/auth";
import { dec, money } from "../lib/decimal";
import { requireFeature } from "../services/plans";
import { range } from "./reports";

export const advancedReportsRouter = Router();
advancedReportsRouter.use(requireRole("OWNER", "MANAGER"));
advancedReportsRouter.use(requireFeature("advancedReports"));

const D = (v: unknown) => dec((v ?? 0) as Prisma.Decimal.Value);
const pct = (a: Prisma.Decimal, b: Prisma.Decimal) => (b.isZero() ? null : Number(a.div(b).mul(100).toFixed(1)));
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Sales by Bangladesh hour of day, and a weekday x hour heatmap
advancedReportsRouter.get("/hourly", async (req, res) => {
  const { from, to } = range(req.query);
  const rows = await prisma.$queryRaw<{ dow: number; hour: number; sales: bigint; revenue: Prisma.Decimal; profit: Prisma.Decimal }[]>`
    SELECT EXTRACT(DOW FROM ("date" + interval '6 hours'))::int AS dow, EXTRACT(HOUR FROM ("date" + interval '6 hours'))::int AS hour,
           COUNT(*) AS sales, SUM("total") AS revenue, SUM("total" - "vat" - "costTotal") AS profit
    FROM "Sale" WHERE "businessId" = ${bid(req)} AND "date" >= ${from} AND "date" < ${to}
    GROUP BY 1, 2`;
  const hours = Array.from({ length: 24 }, (_, h) => ({ hour: h, sales: 0, revenue: dec(0), profit: dec(0) }));
  const heatmap = DAYS.map((day) => ({ day, hours: Array.from({ length: 24 }, () => 0), revenue: dec(0) }));
  for (const r of rows) {
    const h = hours[r.hour];
    h.sales += Number(r.sales);
    h.revenue = h.revenue.add(D(r.revenue));
    h.profit = h.profit.add(D(r.profit));
    heatmap[r.dow].hours[r.hour] += Number(r.sales);
    heatmap[r.dow].revenue = heatmap[r.dow].revenue.add(D(r.revenue));
  }
  const busiest = [...hours].sort((a, b) => b.sales - a.sales).filter((h) => h.sales > 0).slice(0, 3).map((h) => h.hour);
  const bestDay = [...heatmap].sort((a, b) => b.revenue.comparedTo(a.revenue))[0];
  res.json({
    from,
    to,
    hours: hours.map((h) => ({ ...h, revenue: money(h.revenue), profit: money(h.profit) })),
    heatmap: heatmap.map((d) => ({ ...d, revenue: money(d.revenue) })),
    busiestHours: busiest,
    bestDay: bestDay && !bestDay.revenue.isZero() ? bestDay.day : null
  });
});

// Sales per staff member with commission (User.commissionPercent, set via PATCH /api/users/:id)
advancedReportsRouter.get("/staff", async (req, res) => {
  const { from, to } = range(req.query);
  const businessId = bid(req);
  const [sales, returns, users] = await Promise.all([
    prisma.$queryRaw<{ userId: string | null; sales: bigint; revenue: Prisma.Decimal; vat: Prisma.Decimal; cost: Prisma.Decimal; discount: Prisma.Decimal; due: Prisma.Decimal }[]>`
      SELECT "userId", COUNT(*) AS sales, SUM("total") AS revenue, SUM("vat") AS vat, SUM("costTotal") AS cost, SUM("discount") AS discount, SUM("due") AS due
      FROM "Sale" WHERE "businessId" = ${businessId} AND "date" >= ${from} AND "date" < ${to} GROUP BY "userId"`,
    prisma.$queryRaw<{ userId: string | null; amount: Prisma.Decimal; vat: Prisma.Decimal; cost: Prisma.Decimal }[]>`
      SELECT s."userId", SUM(r."amount") AS amount, SUM(r."vatAmount") AS vat, SUM(r."costTotal") AS cost
      FROM "SaleReturn" r JOIN "Sale" s ON s."id" = r."saleId"
      WHERE r."businessId" = ${businessId} AND r."date" >= ${from} AND r."date" < ${to} GROUP BY s."userId"`,
    prisma.user.findMany({ where: { businessId }, select: { id: true, name: true, role: true, active: true, commissionPercent: true } })
  ]);
  const ret = new Map(returns.map((r) => [r.userId, r]));
  const uById = new Map(users.map((u) => [u.id, u]));
  const items = sales
    .map((s) => {
      const u = s.userId ? uById.get(s.userId) : undefined;
      const r = ret.get(s.userId);
      const netRevenue = D(s.revenue).sub(D(r?.amount));
      const netSales = netRevenue.sub(D(s.vat).sub(D(r?.vat)));
      const profit = netSales.sub(D(s.cost).sub(D(r?.cost)));
      const rate = u?.commissionPercent ?? dec(0);
      return {
        user: u ?? { id: s.userId, name: s.userId ? "Deleted user" : "Unknown", role: null, active: false, commissionPercent: dec(0) },
        sales: Number(s.sales),
        revenue: money(D(s.revenue)),
        returns: money(D(r?.amount)),
        netRevenue: money(netRevenue),
        discountGiven: money(D(s.discount)),
        dueGiven: money(D(s.due)),
        averageSale: money(Number(s.sales) ? D(s.revenue).div(Number(s.sales)) : dec(0)),
        profit: money(profit),
        commissionPercent: rate,
        // Commission on sales excluding VAT, after returns
        commission: money(netSales.mul(rate).div(100))
      };
    })
    .sort((a, b) => b.netRevenue.comparedTo(a.netRevenue));
  const totalCommission = items.reduce((s, i) => s.add(i.commission), dec(0));
  res.json({ from, to, items, totalCommission: money(totalCommission) });
});

type ProductRow = { productId: string; qty: Prisma.Decimal; revenue: Prisma.Decimal; cost: Prisma.Decimal };

async function productFigures(businessId: string, from: Date, to: Date) {
  const [sold, returned] = await Promise.all([
    prisma.$queryRaw<ProductRow[]>`
      SELECT si."productId", SUM(si."quantity") AS qty, SUM(si."total") AS revenue, SUM(si."quantity" * si."unitCost") AS cost
      FROM "SaleItem" si JOIN "Sale" s ON s."id" = si."saleId"
      WHERE s."businessId" = ${businessId} AND s."date" >= ${from} AND s."date" < ${to} GROUP BY si."productId"`,
    prisma.$queryRaw<ProductRow[]>`
      SELECT ri."productId", SUM(ri."quantity") AS qty, SUM(ri."total") AS revenue, SUM(ri."quantity" * ri."unitCost") AS cost
      FROM "SaleReturnItem" ri JOIN "SaleReturn" r ON r."id" = ri."returnId"
      WHERE r."businessId" = ${businessId} AND r."date" >= ${from} AND r."date" < ${to} GROUP BY ri."productId"`
  ]);
  const ret = new Map(returned.map((r) => [r.productId, r]));
  return sold.map((s) => {
    const r = ret.get(s.productId);
    const qty = D(s.qty).sub(D(r?.qty));
    const revenue = money(D(s.revenue).sub(D(r?.revenue)));
    const cost = money(D(s.cost).sub(D(r?.cost)));
    return { productId: s.productId, qty, revenue, cost, profit: money(revenue.sub(cost)) };
  });
}

// Margin per product (line totals before invoice-level discount/VAT, net of returns)
advancedReportsRouter.get("/margins", async (req, res) => {
  const { from, to } = range(req.query);
  const q = z.object({ categoryId: z.string().optional(), sort: z.enum(["profit", "margin", "revenue", "lowMargin"]).default("profit") }).parse(req.query);
  const businessId = bid(req);
  const figures = await productFigures(businessId, from, to);
  const products = await prisma.product.findMany({
    where: { businessId, id: { in: figures.map((f) => f.productId) }, ...(q.categoryId ? { categoryId: q.categoryId } : {}) },
    select: { id: true, name: true, sku: true, unit: true, costPrice: true, salePrice: true, category: { select: { id: true, name: true } } }
  });
  const pById = new Map(products.map((p) => [p.id, p]));
  const items = figures
    .filter((f) => pById.has(f.productId))
    .map((f) => {
      const p = pById.get(f.productId)!;
      return {
        product: p,
        quantitySold: f.qty,
        revenue: f.revenue,
        cost: f.cost,
        profit: f.profit,
        marginPercent: pct(f.profit, f.revenue),
        // At today's prices
        currentMarginPercent: pct(p.salePrice.sub(p.costPrice), p.salePrice),
        currentMarkupPercent: pct(p.salePrice.sub(p.costPrice), p.costPrice)
      };
    });
  const by = {
    profit: (a: (typeof items)[0], b: (typeof items)[0]) => b.profit.comparedTo(a.profit),
    revenue: (a: (typeof items)[0], b: (typeof items)[0]) => b.revenue.comparedTo(a.revenue),
    margin: (a: (typeof items)[0], b: (typeof items)[0]) => (b.marginPercent ?? -1e9) - (a.marginPercent ?? -1e9),
    lowMargin: (a: (typeof items)[0], b: (typeof items)[0]) => (a.marginPercent ?? 1e9) - (b.marginPercent ?? 1e9)
  }[q.sort];
  items.sort(by);
  const revenue = items.reduce((s, i) => s.add(i.revenue), dec(0));
  const profit = items.reduce((s, i) => s.add(i.profit), dec(0));
  res.json({
    from,
    to,
    items,
    totals: { revenue: money(revenue), profit: money(profit), marginPercent: pct(profit, revenue) },
    lossMaking: items.filter((i) => i.profit.isNegative()).map((i) => ({ productId: i.product.id, name: i.product.name, profit: i.profit }))
  });
});

// ABC analysis: A = products making the first 80% of revenue (or profit), B = next 15%, C = the rest
advancedReportsRouter.get("/abc", async (req, res) => {
  const { from, to } = range(req.query, 90);
  const q = z.object({ by: z.enum(["revenue", "profit"]).default("revenue"), a: z.coerce.number().min(50).max(95).default(80), b: z.coerce.number().min(1).max(45).default(15) }).parse(req.query);
  const businessId = bid(req);
  const [figures, products] = await Promise.all([
    productFigures(businessId, from, to),
    prisma.product.findMany({ where: { businessId, active: true, variants: { none: {} } }, select: { id: true, name: true, sku: true, unit: true, stock: true, costPrice: true } })
  ]);
  const fById = new Map(figures.map((f) => [f.productId, f]));
  const rows = products.map((p) => {
    const f = fById.get(p.id);
    return { product: p, quantitySold: f?.qty ?? dec(0), revenue: f?.revenue ?? dec(0), profit: f?.profit ?? dec(0), stockValue: money(Prisma.Decimal.max(p.stock, 0).mul(p.costPrice)) };
  });
  const value = (r: (typeof rows)[0]) => (q.by === "revenue" ? r.revenue : Prisma.Decimal.max(r.profit, 0));
  rows.sort((x, y) => value(y).comparedTo(value(x)));
  const total = rows.reduce((s, r) => s.add(value(r)), dec(0));
  let cum = dec(0);
  const items = rows.map((r) => {
    const before = total.isZero() ? 100 : Number(cum.div(total).mul(100));
    cum = cum.add(value(r));
    const share = total.isZero() ? 0 : Number(value(r).div(total).mul(100).toFixed(2));
    const cls = value(r).isZero() ? "C" : before < q.a ? "A" : before < q.a + q.b ? "B" : "C";
    return { ...r, class: cls, sharePercent: share, cumulativePercent: total.isZero() ? 0 : Number(cum.div(total).mul(100).toFixed(2)) };
  });
  const summary = (["A", "B", "C"] as const).map((c) => {
    const xs = items.filter((i) => i.class === c);
    return {
      class: c,
      products: xs.length,
      productSharePercent: items.length ? Number(((xs.length / items.length) * 100).toFixed(1)) : 0,
      value: money(xs.reduce((s, i) => s.add(value(i)), dec(0))),
      stockValue: money(xs.reduce((s, i) => s.add(i.stockValue), dec(0)))
    };
  });
  res.json({
    from,
    to,
    by: q.by,
    thresholds: { A: q.a, B: q.b, C: 100 - q.a - q.b },
    summary,
    items,
    advice: "Keep class A always in stock and count it often; review C items with high stock value for clearance."
  });
});

// VAT collected on sales, less VAT refunded on returns
advancedReportsRouter.get("/vat", async (req, res) => {
  const { from, to } = range(req.query);
  const businessId = bid(req);
  const [byMonth, byRate, returns, business] = await Promise.all([
    prisma.$queryRaw<{ month: string; sales: bigint; gross: Prisma.Decimal; vat: Prisma.Decimal }[]>`
      SELECT to_char("date" + interval '6 hours', 'YYYY-MM') AS month, COUNT(*) AS sales, SUM("total") AS gross, SUM("vat") AS vat
      FROM "Sale" WHERE "businessId" = ${businessId} AND "date" >= ${from} AND "date" < ${to} GROUP BY 1 ORDER BY 1`,
    prisma.$queryRaw<{ taxed: boolean; sales: bigint; gross: Prisma.Decimal; vat: Prisma.Decimal }[]>`
      SELECT ("vat" > 0) AS taxed, COUNT(*) AS sales, SUM("total") AS gross, SUM("vat") AS vat
      FROM "Sale" WHERE "businessId" = ${businessId} AND "date" >= ${from} AND "date" < ${to} GROUP BY 1`,
    prisma.$queryRaw<{ month: string; amount: Prisma.Decimal; vat: Prisma.Decimal }[]>`
      SELECT to_char("date" + interval '6 hours', 'YYYY-MM') AS month, SUM("amount") AS amount, SUM("vatAmount") AS vat
      FROM "SaleReturn" WHERE "businessId" = ${businessId} AND "date" >= ${from} AND "date" < ${to} GROUP BY 1`,
    prisma.business.findUniqueOrThrow({ where: { id: businessId }, select: { name: true, vatPercent: true } })
  ]);
  const retByMonth = new Map(returns.map((r) => [r.month, r]));
  const months = byMonth.map((m) => {
    const r = retByMonth.get(m.month);
    const vat = D(m.vat).sub(D(r?.vat));
    const gross = D(m.gross).sub(D(r?.amount));
    return { month: m.month, sales: Number(m.sales), grossSales: money(gross), taxableValue: money(gross.sub(vat)), vatCollected: money(D(m.vat)), vatRefunded: money(D(r?.vat)), netVat: money(vat) };
  });
  const sum = (k: "grossSales" | "taxableValue" | "vatCollected" | "vatRefunded" | "netVat") => money(months.reduce((s, m) => s.add(m[k]), dec(0)));
  const taxed = byRate.find((r) => r.taxed);
  const exempt = byRate.find((r) => !r.taxed);
  res.json({
    from,
    to,
    business: business.name,
    currentVatPercent: business.vatPercent,
    months,
    totals: { grossSales: sum("grossSales"), taxableValue: sum("taxableValue"), vatCollected: sum("vatCollected"), vatRefunded: sum("vatRefunded"), netVatPayable: sum("netVat") },
    split: {
      withVat: { sales: Number(taxed?.sales ?? 0), gross: money(D(taxed?.gross)), vat: money(D(taxed?.vat)) },
      withoutVat: { sales: Number(exempt?.sales ?? 0), gross: money(D(exempt?.gross)) }
    },
    note: "For your own records. Confirm figures with your VAT consultant before filing the Mushak return."
  });
});
