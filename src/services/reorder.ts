import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { addDays, bdDateKey, startOfBdDay } from "../lib/time";
import { dec } from "../lib/decimal";

const Z_95 = 1.65; // ~95% service level
const DEFAULT_LEAD_DAYS = 7;

/** Net units sold per product per Bangladesh day (sales minus customer returns). */
export async function dailyUnitsSold(businessId: string, from: Date, to: Date, productIds?: string[]) {
  const rows = await prisma.$queryRaw<{ productId: string; day: string; units: Prisma.Decimal }[]>`
    SELECT "productId", to_char(("createdAt" AT TIME ZONE 'UTC') + interval '6 hours', 'YYYY-MM-DD') AS day,
           -SUM("quantity") AS units
    FROM "StockMovement"
    WHERE "businessId" = ${businessId} AND "type" IN ('SALE', 'SALE_RETURN')
      AND "createdAt" >= ${from} AND "createdAt" < ${to}
      ${productIds ? Prisma.sql`AND "productId" IN (${Prisma.join(productIds)})` : Prisma.empty}
    GROUP BY 1, 2`;
  const map = new Map<string, Map<string, number>>();
  for (const r of rows) {
    if (!map.has(r.productId)) map.set(r.productId, new Map());
    map.get(r.productId)!.set(r.day, Number(r.units));
  }
  return map;
}

export function series(byDay: Map<string, number> | undefined, from: Date, days: number) {
  const out: number[] = [];
  for (let i = 0; i < days; i++) out.push(byDay?.get(bdDateKey(addDays(from, i))) ?? 0);
  return out;
}

export function meanStd(xs: number[]) {
  const n = xs.length || 1;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const variance = xs.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
  return { mean, std: Math.sqrt(variance) };
}

const r2 = (x: number) => Math.round(x * 100) / 100;

export interface ReorderLine {
  productId: string;
  name: string;
  sku: string;
  unit: string;
  stock: Prisma.Decimal;
  reorderLevel: Prisma.Decimal;
  avgDailySales: number;
  stdDailySales: number;
  daysOfStockLeft: number | null;
  leadTimeDays: number;
  safetyStock: number;
  reorderPoint: number;
  quantity: number;
  unitCost: Prisma.Decimal;
  lineTotal: Prisma.Decimal;
  reason: string;
}

/**
 * Statistical reorder suggestions: average and variability of daily sales over `days`,
 * supplier lead time, ~95% safety stock and `coverDays` of cover after delivery.
 * Returns draft purchase lines grouped by the product's last supplier (a human approves them).
 */
export async function reorderSuggestions(businessId: string, opts: { days?: number; coverDays?: number } = {}) {
  const days = opts.days ?? 30;
  const coverDays = opts.coverDays ?? 14;
  const to = addDays(startOfBdDay(), 1);
  const from = addDays(to, -days);

  const products = await prisma.product.findMany({ where: { businessId, active: true } });
  const sold = await dailyUnitsSold(businessId, from, to);

  // Last supplier per product (from the most recent purchase line)
  const lastSupplier = await prisma.$queryRaw<{ productId: string; supplierId: string | null }[]>`
    SELECT DISTINCT ON (pi."productId") pi."productId", p."supplierId"
    FROM "PurchaseItem" pi JOIN "Purchase" p ON p."id" = pi."purchaseId"
    WHERE p."businessId" = ${businessId}
    ORDER BY pi."productId", p."date" DESC`;
  const supplierOf = new Map(lastSupplier.map((r) => [r.productId, r.supplierId]));
  const suppliers = await prisma.supplier.findMany({ where: { businessId } });
  const supplierById = new Map(suppliers.map((s) => [s.id, s]));

  const lines: (ReorderLine & { supplierId: string | null })[] = [];
  for (const p of products) {
    const xs = series(sold.get(p.id), from, days);
    const { mean, std } = meanStd(xs);
    const supplierId = supplierOf.get(p.id) ?? null;
    const lead = (supplierId && supplierById.get(supplierId)?.leadTimeDays) || DEFAULT_LEAD_DAYS;
    const safety = Z_95 * std * Math.sqrt(lead);
    const reorderPoint = mean * lead + safety;
    const stock = Number(p.stock);
    const level = Number(p.reorderLevel);
    let quantity = 0;
    let reason = "";
    if (mean > 0 && stock <= reorderPoint) {
      quantity = Math.ceil(mean * (lead + coverDays) + safety - stock);
      reason = `Sells ~${r2(mean)} ${p.unit}/day; stock ${stock} covers ${r2(stock / mean)} days but delivery takes ${lead} days`;
    } else if (level > 0 && stock <= level) {
      quantity = Math.ceil(Math.max(level * 2 - stock, mean * (lead + coverDays) + safety - stock, 1));
      reason = `Stock ${stock} is at or below the reorder level ${level}`;
    }
    if (quantity <= 0) continue;
    lines.push({
      supplierId,
      productId: p.id,
      name: p.name,
      sku: p.sku,
      unit: p.unit,
      stock: p.stock,
      reorderLevel: p.reorderLevel,
      avgDailySales: r2(mean),
      stdDailySales: r2(std),
      daysOfStockLeft: mean > 0 ? r2(stock / mean) : null,
      leadTimeDays: lead,
      safetyStock: r2(safety),
      reorderPoint: r2(reorderPoint),
      quantity,
      unitCost: p.costPrice,
      lineTotal: dec(p.costPrice).mul(quantity).toDecimalPlaces(2),
      reason
    });
  }
  lines.sort((a, b) => (a.daysOfStockLeft ?? 0) - (b.daysOfStockLeft ?? 0));

  const groups = new Map<string, { supplierId: string | null; supplierName: string | null; lines: ReorderLine[]; total: Prisma.Decimal }>();
  for (const { supplierId, ...line } of lines) {
    const key = supplierId ?? "none";
    if (!groups.has(key)) groups.set(key, { supplierId, supplierName: supplierId ? (supplierById.get(supplierId)?.name ?? null) : null, lines: [], total: dec(0) });
    const g = groups.get(key)!;
    g.lines.push(line);
    g.total = g.total.add(line.lineTotal);
  }
  return {
    method: `Average daily sales over the last ${days} days, safety stock = 1.65 x std dev x sqrt(lead time), order up to lead time + ${coverDays} days of cover`,
    days,
    coverDays,
    count: lines.length,
    // Each group is a draft purchase: POST /api/purchases { supplierId, items: lines.map(l => ({ productId, quantity, unitCost })) }
    drafts: [...groups.values()]
  };
}
