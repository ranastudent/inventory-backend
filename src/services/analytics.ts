import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { addDays, bdDateKey, startOfBdDay, startOfBdMonth } from "../lib/time";
import { dec } from "../lib/decimal";

/** Value, VAT share and cost of goods returned by customers in [from, to) */
export async function saleReturnTotals(businessId: string, from: Date, to: Date) {
  const agg = await prisma.saleReturn.aggregate({
    where: { businessId, date: { gte: from, lt: to } },
    _sum: { amount: true, vatAmount: true, costTotal: true, refunded: true },
    _count: true
  });
  return {
    count: agg._count,
    amount: dec(agg._sum.amount),
    vat: dec(agg._sum.vatAmount),
    costTotal: dec(agg._sum.costTotal),
    refunded: dec(agg._sum.refunded)
  };
}

/**
 * Totals of sales in [from, to). `total` is gross invoiced; returns are reported separately and
 * `netTotal` / `profit` are net of returns. profit = (total - vat - cost) - (returns - returnVat - returnCost)
 */
export async function salesTotals(businessId: string, from: Date, to: Date) {
  const [agg, ret] = await Promise.all([
    prisma.sale.aggregate({
      where: { businessId, date: { gte: from, lt: to } },
      _sum: { total: true, vat: true, costTotal: true, due: true, paid: true, discount: true },
      _count: true
    }),
    saleReturnTotals(businessId, from, to)
  ]);
  const total = dec(agg._sum.total);
  const vat = dec(agg._sum.vat);
  const cost = dec(agg._sum.costTotal);
  const grossProfit = total.sub(vat).sub(cost);
  const returnProfit = ret.amount.sub(ret.vat).sub(ret.costTotal);
  return {
    count: agg._count,
    total,
    vat,
    discount: dec(agg._sum.discount),
    paid: dec(agg._sum.paid),
    due: dec(agg._sum.due),
    costTotal: cost.sub(ret.costTotal),
    returnsCount: ret.count,
    returnsTotal: ret.amount,
    netTotal: total.sub(ret.amount),
    profit: grossProfit.sub(returnProfit)
  };
}

export async function stockValue(businessId: string) {
  const rows = await prisma.$queryRaw<{ value: Prisma.Decimal | null; retail: Prisma.Decimal | null }[]>`
    SELECT SUM(GREATEST("stock", 0) * "costPrice") AS value, SUM(GREATEST("stock", 0) * "salePrice") AS retail
    FROM "Product" WHERE "businessId" = ${businessId} AND "active" = true`;
  return { cost: dec(rows[0]?.value ?? 0).toDecimalPlaces(2), retail: dec(rows[0]?.retail ?? 0).toDecimalPlaces(2) };
}

export async function lowStockProducts(businessId: string, take = 50) {
  const where: Prisma.ProductWhereInput = { businessId, active: true, stock: { lte: prisma.product.fields.reorderLevel } };
  const [items, count] = await Promise.all([
    prisma.product.findMany({
      where,
      orderBy: { stock: "asc" },
      take,
      select: { id: true, name: true, sku: true, unit: true, stock: true, reorderLevel: true, salePrice: true }
    }),
    prisma.product.count({ where })
  ]);
  return { items, count };
}

/** Daily sales totals in Bangladesh calendar days, including days with no sales. */
export async function dailySales(businessId: string, from: Date, to: Date) {
  const rows = await prisma.$queryRaw<
    { day: string; count: bigint; total: Prisma.Decimal; vat: Prisma.Decimal; cost: Prisma.Decimal; due: Prisma.Decimal }[]
  >`
    SELECT to_char(("date" AT TIME ZONE 'UTC') + interval '6 hours', 'YYYY-MM-DD') AS day,
           COUNT(*) AS count, SUM("total") AS total, SUM("vat") AS vat, SUM("costTotal") AS cost, SUM("due") AS due
    FROM "Sale"
    WHERE "businessId" = ${businessId} AND "date" >= ${from} AND "date" < ${to}
    GROUP BY 1 ORDER BY 1`;
  const retRows = await prisma.$queryRaw<{ day: string; amount: Prisma.Decimal; vat: Prisma.Decimal; cost: Prisma.Decimal }[]>`
    SELECT to_char(("date" AT TIME ZONE 'UTC') + interval '6 hours', 'YYYY-MM-DD') AS day,
           SUM("amount") AS amount, SUM("vatAmount") AS vat, SUM("costTotal") AS cost
    FROM "SaleReturn"
    WHERE "businessId" = ${businessId} AND "date" >= ${from} AND "date" < ${to}
    GROUP BY 1`;
  const retByDay = new Map(retRows.map((r) => [r.day, r]));
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const out = [];
  for (let d = startOfBdDay(from); d < to; d = addDays(d, 1)) {
    const key = bdDateKey(d);
    const r = byDay.get(key);
    const total = dec(r?.total ?? 0);
    const vat = dec(r?.vat ?? 0);
    const cost = dec(r?.cost ?? 0);
    const rr = retByDay.get(key);
    const returns = dec(rr?.amount ?? 0);
    const returnProfit = returns.sub(dec(rr?.vat ?? 0)).sub(dec(rr?.cost ?? 0));
    out.push({
      date: key,
      count: Number(r?.count ?? 0),
      total,
      vat,
      due: dec(r?.due ?? 0),
      returns,
      netTotal: total.sub(returns),
      costTotal: cost.sub(dec(rr?.cost ?? 0)),
      profit: total.sub(vat).sub(cost).sub(returnProfit)
    });
  }
  return out;
}

export async function dashboard(businessId: string) {
  const today = startOfBdDay();
  const tomorrow = addDays(today, 1);
  const month = startOfBdMonth();
  const [todaySales, monthSales, sv, low, custDue, supDue, recentSales, last7] = await Promise.all([
    salesTotals(businessId, today, tomorrow),
    salesTotals(businessId, month, tomorrow),
    stockValue(businessId),
    lowStockProducts(businessId, 10),
    prisma.customer.aggregate({ where: { businessId, balanceDue: { gt: 0 } }, _sum: { balanceDue: true }, _count: true }),
    prisma.supplier.aggregate({ where: { businessId, balanceDue: { gt: 0 } }, _sum: { balanceDue: true }, _count: true }),
    prisma.sale.findMany({
      where: { businessId },
      orderBy: { date: "desc" },
      take: 5,
      select: { id: true, invoiceNo: true, date: true, total: true, paid: true, due: true, customer: { select: { id: true, name: true } } }
    }),
    dailySales(businessId, addDays(today, -6), tomorrow)
  ]);
  return {
    todaySales: todaySales.total,
    todaySalesCount: todaySales.count,
    todayReturns: todaySales.returnsTotal,
    todayProfit: todaySales.profit,
    monthSales: monthSales.total,
    monthSalesCount: monthSales.count,
    monthProfit: monthSales.profit,
    stockValue: sv.cost,
    stockRetailValue: sv.retail,
    lowStockCount: low.count,
    customerDue: dec(custDue._sum.balanceDue),
    customersWithDue: custDue._count,
    supplierDue: dec(supDue._sum.balanceDue),
    suppliersWithDue: supDue._count,
    recentSales,
    lowStock: low.items,
    salesLast7Days: last7.map((d) => ({ date: d.date, total: d.total, count: d.count, profit: d.profit }))
  };
}
