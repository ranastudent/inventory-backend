// Batch (expiry) and serial/IMEI tracking. Stock quantities themselves always go through moveStock;
// these helpers keep batch and serial records in step with them.
import type { Prisma, Product } from "@prisma/client";
import { HttpError, badRequest } from "../lib/errors";
import { dec, qty } from "../lib/decimal";
import { startOfBdDay } from "../lib/time";

type Tx = Prisma.TransactionClient;

export function normalizeSerials(serials: string[] | undefined | null) {
  return (serials ?? []).map((s) => s.trim()).filter(Boolean);
}

/** Serial-tracked products need exactly one serial per unit. */
export function assertSerialCount(product: Product, quantity: Prisma.Decimal, serials: string[]) {
  if (!product.trackSerial) {
    if (serials.length) throw badRequest(`"${product.name}" does not track serial numbers`);
    return;
  }
  if (!quantity.isInteger()) throw badRequest(`"${product.name}" is serial-tracked: quantity must be a whole number`);
  if (serials.length !== quantity.toNumber()) {
    throw badRequest(`"${product.name}" needs ${quantity} serial/IMEI number(s), got ${serials.length}`);
  }
  if (new Set(serials).size !== serials.length) throw badRequest("Duplicate serial numbers in the request");
}

// ---------------- Receiving (purchase, opening stock, positive adjustment) ----------------
export async function receiveTracked(
  tx: Tx,
  o: {
    businessId: string;
    product: Product;
    quantity: Prisma.Decimal;
    warehouseId: string;
    purchaseItemId?: string;
    batchNo?: string | null;
    expiryDate?: Date | null;
    unitCost?: Prisma.Decimal | null;
    serials?: string[];
    defaultBatchNo?: string;
  }
): Promise<{ batchId: string | null }> {
  const serials = normalizeSerials(o.serials);
  assertSerialCount(o.product, o.quantity, serials);
  if (serials.length) {
    const existing = await tx.productSerial.findMany({ where: { businessId: o.businessId, serial: { in: serials } }, select: { serial: true } });
    if (existing.length) throw new HttpError(409, `Serial number already exists: ${existing.map((e) => e.serial).join(", ")}`);
    await tx.productSerial.createMany({
      data: serials.map((serial) => ({ businessId: o.businessId, productId: o.product.id, serial, warehouseId: o.warehouseId, purchaseItemId: o.purchaseItemId ?? null }))
    });
  }
  let batchId: string | null = null;
  if (o.product.trackBatch || o.batchNo || o.expiryDate) {
    const b = await tx.productBatch.create({
      data: {
        businessId: o.businessId,
        productId: o.product.id,
        warehouseId: o.warehouseId,
        purchaseItemId: o.purchaseItemId ?? null,
        batchNo: o.batchNo || o.defaultBatchNo || `B-${Date.now().toString(36).toUpperCase()}`,
        expiryDate: o.expiryDate ?? null,
        quantity: qty(o.quantity),
        initialQty: qty(o.quantity),
        unitCost: o.unitCost ?? null
      }
    });
    batchId = b.id;
  }
  return { batchId };
}

// ---------------- Issuing (sale, negative adjustment, purchase return, transfer out) ----------------
export interface BatchAllocation {
  batchId: string;
  quantity: Prisma.Decimal;
  batchNo: string;
  expiryDate: Date | null;
}

/**
 * Takes quantity out of batches, first-expiry-first-out. Expired batches are never sold.
 * Quantity not covered by batches must come from untracked (batch-less) stock in the warehouse.
 */
export async function allocateBatches(
  tx: Tx,
  o: { businessId: string; product: Product; quantity: Prisma.Decimal; warehouseId: string; batchId?: string | null; allowExpired?: boolean; onlyPurchaseItemId?: string; /** moveStock already took the quantity out of the warehouse */ afterMove?: boolean }
): Promise<BatchAllocation[]> {
  const today = startOfBdDay();
  const where: Prisma.ProductBatchWhereInput = {
    businessId: o.businessId,
    productId: o.product.id,
    quantity: { gt: 0 },
    OR: [{ warehouseId: o.warehouseId }, { warehouseId: null }]
  };
  if (o.batchId) where.id = o.batchId;
  if (o.onlyPurchaseItemId) where.purchaseItemId = o.onlyPurchaseItemId;
  const batches = await tx.productBatch.findMany({ where, orderBy: [{ expiryDate: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }] });
  if (o.batchId && !batches.length) throw badRequest("Batch not found or empty");

  let remaining = qty(o.quantity);
  const allocations: BatchAllocation[] = [];
  let expiredQty = dec(0);
  for (const b of batches) {
    if (remaining.lessThanOrEqualTo(0)) break;
    const expired = b.expiryDate !== null && b.expiryDate < today;
    if (expired && !o.allowExpired) {
      expiredQty = expiredQty.add(b.quantity);
      if (o.batchId) throw badRequest(`Batch ${b.batchNo} expired on ${b.expiryDate!.toISOString().slice(0, 10)}`);
      continue;
    }
    const take = Prisma_min(b.quantity, remaining);
    const n = await tx.$executeRaw`UPDATE "ProductBatch" SET "quantity" = "quantity" - ${take} WHERE "id" = ${b.id} AND "quantity" >= ${take}`;
    if (n === 0) throw new HttpError(409, "Batch stock changed during the request, please retry");
    allocations.push({ batchId: b.id, quantity: take, batchNo: b.batchNo, expiryDate: b.expiryDate });
    remaining = remaining.sub(take);
  }

  if (remaining.greaterThan(0) && (o.product.trackBatch || o.batchId)) {
    // Untracked stock in this warehouse = warehouse stock - stock held in batches (incl. expired)
    const ws = await tx.productStock.findUnique({ where: { productId_warehouseId: { productId: o.product.id, warehouseId: o.warehouseId } } });
    const inBatches = await tx.productBatch.aggregate({
      where: { businessId: o.businessId, productId: o.product.id, OR: [{ warehouseId: o.warehouseId }, { warehouseId: null }] },
      _sum: { quantity: true }
    });
    // allocations already reduced batch quantities, so add them back for the comparison
    const allocated = allocations.reduce((a, x) => a.add(x.quantity), dec(0));
    const wsBefore = dec(ws?.quantity ?? 0).add(o.afterMove ? qty(o.quantity) : 0);
    const untracked = wsBefore.sub(dec(inBatches._sum.quantity).add(allocated));
    if (o.batchId || untracked.lessThan(remaining)) {
      const msg = expiredQty.greaterThan(0)
        ? `Not enough unexpired stock of "${o.product.name}" (${expiredQty} expired unit(s) cannot be sold)`
        : `Not enough stock in batches for "${o.product.name}"`;
      throw badRequest(msg, { expired: expiredQty.toString() });
    }
  }
  return allocations;
}

function Prisma_min(a: Prisma.Decimal, b: Prisma.Decimal) {
  return a.lessThan(b) ? a : b;
}

/** Marks serials as leaving stock. They must be IN_STOCK, belong to the product and (if set) the warehouse. */
export async function issueSerials(
  tx: Tx,
  o: { businessId: string; product: Product; quantity: Prisma.Decimal; serials?: string[]; warehouseId: string; to: "SOLD" | "DEFECTIVE" | "RETURNED_TO_SUPPLIER"; saleItemId?: string }
) {
  const serials = normalizeSerials(o.serials);
  assertSerialCount(o.product, o.quantity, serials);
  if (!serials.length) return;
  const rows = await tx.productSerial.findMany({ where: { businessId: o.businessId, serial: { in: serials } } });
  for (const s of serials) {
    const r = rows.find((x) => x.serial === s);
    if (!r || r.productId !== o.product.id) throw badRequest(`Serial ${s} is not a "${o.product.name}" in stock`);
    if (r.status !== "IN_STOCK") throw badRequest(`Serial ${s} is not in stock (status ${r.status})`);
    if (r.warehouseId && r.warehouseId !== o.warehouseId) throw badRequest(`Serial ${s} is in another warehouse`);
  }
  await tx.productSerial.updateMany({
    where: { businessId: o.businessId, serial: { in: serials }, status: "IN_STOCK" },
    data: { status: o.to, saleItemId: o.saleItemId ?? null, soldAt: o.to === "SOLD" ? new Date() : null }
  });
}

// ---------------- Customer returns ----------------
/** Puts returned units back into the batches they were sold from (in allocation order). */
export async function restoreSaleBatches(tx: Tx, saleItemId: string, alreadyReturned: Prisma.Decimal, quantity: Prisma.Decimal) {
  const allocs = await tx.saleItemBatch.findMany({ where: { saleItemId }, orderBy: { id: "asc" } });
  let skip = alreadyReturned;
  let remaining = quantity;
  for (const a of allocs) {
    if (remaining.lessThanOrEqualTo(0)) break;
    let available = a.quantity;
    if (skip.greaterThan(0)) {
      const s = Prisma_min(skip, available);
      available = available.sub(s);
      skip = skip.sub(s);
    }
    if (available.lessThanOrEqualTo(0)) continue;
    const back = Prisma_min(available, remaining);
    await tx.productBatch.update({ where: { id: a.batchId }, data: { quantity: { increment: back } } });
    remaining = remaining.sub(back);
  }
}

export async function returnSerials(tx: Tx, o: { businessId: string; product: Product; quantity: Prisma.Decimal; serials?: string[]; saleItemId: string }) {
  const serials = normalizeSerials(o.serials);
  assertSerialCount(o.product, o.quantity, serials);
  if (!serials.length) return;
  const rows = await tx.productSerial.findMany({ where: { businessId: o.businessId, serial: { in: serials } } });
  for (const s of serials) {
    const r = rows.find((x) => x.serial === s);
    if (!r || r.saleItemId !== o.saleItemId || r.status !== "SOLD") throw badRequest(`Serial ${s} was not sold on this invoice`);
  }
  await tx.productSerial.updateMany({ where: { businessId: o.businessId, serial: { in: serials } }, data: { status: "IN_STOCK", saleItemId: null, soldAt: null } });
}
