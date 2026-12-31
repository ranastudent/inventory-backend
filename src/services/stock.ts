import type { MovementType, Prisma } from "@prisma/client";
import { badRequest, notFound } from "../lib/errors";
import { qty } from "../lib/decimal";

type Tx = Prisma.TransactionClient;

export interface MoveInput {
  businessId: string;
  productId: string;
  /** Signed: positive adds stock, negative removes */
  delta: Prisma.Decimal;
  type: MovementType;
  unitCost?: Prisma.Decimal | null;
  refType?: string;
  refId?: string;
  note?: string | null;
  userId?: string | null;
  /** When removing stock, refuse to go below zero (default true) */
  requireAvailable?: boolean;
}

/**
 * The single place where Product.stock changes. Always writes a StockMovement.
 * Decrements use a conditional UPDATE so concurrent sales can never oversell.
 */
export async function moveStock(tx: Tx, m: MoveInput) {
  const delta = qty(m.delta);
  if (delta.isZero()) throw badRequest("Quantity must not be zero");
  const requireAvailable = m.requireAvailable ?? true;

  if (delta.isNegative() && requireAvailable) {
    const updated = await tx.product.updateMany({
      where: { id: m.productId, businessId: m.businessId, stock: { gte: delta.abs() } },
      data: { stock: { increment: delta } }
    });
    if (updated.count === 0) {
      const p = await tx.product.findFirst({ where: { id: m.productId, businessId: m.businessId } });
      if (!p) throw notFound("Product");
      throw badRequest(`Insufficient stock for "${p.name}": available ${p.stock.toString()}, requested ${delta.abs().toString()}`, {
        productId: p.id,
        available: p.stock.toString(),
        requested: delta.abs().toString()
      });
    }
  } else {
    const updated = await tx.product.updateMany({
      where: { id: m.productId, businessId: m.businessId },
      data: { stock: { increment: delta } }
    });
    if (updated.count === 0) throw notFound("Product");
  }

  return tx.stockMovement.create({
    data: {
      businessId: m.businessId,
      productId: m.productId,
      type: m.type,
      quantity: delta,
      unitCost: m.unitCost ?? null,
      refType: m.refType,
      refId: m.refId,
      note: m.note ?? null,
      userId: m.userId ?? null
    }
  });
}

/** Loads products by id for a business; throws 400 if any is missing or inactive. */
export async function loadProducts(tx: Tx, businessId: string, ids: string[], allowInactive = false) {
  const unique = [...new Set(ids)];
  const products = await tx.product.findMany({ where: { businessId, id: { in: unique } } });
  const map = new Map(products.map((p) => [p.id, p]));
  for (const id of unique) {
    const p = map.get(id);
    if (!p) throw badRequest(`Product not found: ${id}`);
    if (!p.active && !allowInactive) throw badRequest(`Product "${p.name}" is inactive`);
  }
  return map;
}
