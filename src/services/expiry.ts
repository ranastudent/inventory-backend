import { prisma } from "../lib/prisma";
import { addDays, startOfBdDay } from "../lib/time";

/** Batches with stock that expire within `days` (or already expired). */
export async function nearExpiry(businessId: string, days = 30) {
  const today = startOfBdDay();
  const until = addDays(today, days + 1);
  const batches = await prisma.productBatch.findMany({
    where: { businessId, quantity: { gt: 0 }, expiryDate: { not: null, lt: until } },
    orderBy: { expiryDate: "asc" },
    include: { product: { select: { id: true, name: true, sku: true, unit: true, costPrice: true } }, warehouse: { select: { id: true, name: true } } }
  });
  return batches.map((b) => ({
    ...b,
    expired: b.expiryDate! < today,
    daysLeft: Math.floor((b.expiryDate!.getTime() - today.getTime()) / 86400000),
    stockValue: b.quantity.mul(b.unitCost ?? b.product.costPrice).toDecimalPlaces(2)
  }));
}

/** Creates NEAR_EXPIRY / EXPIRED alerts (once per batch per week). */
export async function runExpiryAlerts(days = 30) {
  const businesses = await prisma.business.findMany({ where: { isDemo: false }, select: { id: true } });
  const results = [];
  const weekAgo = addDays(new Date(), -7);
  for (const b of businesses) {
    const list = await nearExpiry(b.id, days);
    let created = 0;
    for (const batch of list) {
      const type = batch.expired ? "EXPIRED_STOCK" : "NEAR_EXPIRY";
      const recent = await prisma.alert.findFirst({ where: { businessId: b.id, type, entityId: batch.id, createdAt: { gte: weekAgo } } });
      if (recent) continue;
      await prisma.alert.create({
        data: {
          businessId: b.id,
          type,
          severity: batch.expired ? "CRITICAL" : "WARNING",
          entity: "batch",
          entityId: batch.id,
          message: batch.expired
            ? `${batch.product.name} batch ${batch.batchNo}: ${batch.quantity} ${batch.product.unit} expired on ${batch.expiryDate!.toISOString().slice(0, 10)}`
            : `${batch.product.name} batch ${batch.batchNo}: ${batch.quantity} ${batch.product.unit} expires in ${batch.daysLeft} day(s)`,
          meta: { productId: batch.product.id, batchNo: batch.batchNo, quantity: batch.quantity.toString() }
        }
      });
      created++;
    }
    if (list.length) results.push({ businessId: b.id, batches: list.length, alertsCreated: created });
  }
  return { job: "expiry-alerts", businesses: results.length, results };
}
