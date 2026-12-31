import { prisma } from "../lib/prisma";
import { addDays, bdDateKey, startOfBdDay } from "../lib/time";
import { lowStockProducts, salesTotals } from "./analytics";
import { dec } from "../lib/decimal";

export async function dailySummaryData(businessId: string, day = startOfBdDay(new Date())) {
  const next = addDays(day, 1);
  const [totals, low, due, purchases] = await Promise.all([
    salesTotals(businessId, day, next),
    lowStockProducts(businessId, 5),
    prisma.customer.aggregate({ where: { businessId, balanceDue: { gt: 0 } }, _sum: { balanceDue: true } }),
    prisma.purchase.aggregate({ where: { businessId, date: { gte: day, lt: next } }, _sum: { total: true }, _count: true })
  ]);
  return {
    date: bdDateKey(day),
    salesCount: totals.count,
    salesTotal: totals.total,
    profit: totals.profit,
    collected: totals.paid,
    newDue: totals.due,
    purchasesCount: purchases._count,
    purchasesTotal: dec(purchases._sum.total),
    customerDue: dec(due._sum.balanceDue),
    lowStockCount: low.count,
    lowStock: low.items.map((p) => ({ name: p.name, stock: p.stock, unit: p.unit }))
  };
}

export type DailySummary = Awaited<ReturnType<typeof dailySummaryData>>;

export function dailySummaryText(businessName: string, s: DailySummary) {
  const lines = [
    `${businessName} - daily summary ${s.date}`,
    `Sales: ${s.salesCount} invoices, ৳${s.salesTotal} (profit ৳${s.profit})`,
    `Collected: ৳${s.collected}, new due: ৳${s.newDue}`,
    `Purchases: ${s.purchasesCount}, ৳${s.purchasesTotal}`,
    `Total customer due: ৳${s.customerDue}`,
    `Low stock items: ${s.lowStockCount}`
  ];
  if (s.lowStock.length) lines.push(...s.lowStock.map((p) => `  - ${p.name}: ${p.stock} ${p.unit}`));
  return lines.join("\n");
}

/** Owner of each business (first OWNER user) */
export async function businessesWithOwner() {
  const businesses = await prisma.business.findMany({
    where: { isDemo: false },
    include: { users: { where: { role: "OWNER", active: true }, take: 1, select: { email: true, name: true } } }
  });
  return businesses.map((b) => ({ id: b.id, name: b.name, phone: b.phone, owner: b.users[0] ?? null }));
}
