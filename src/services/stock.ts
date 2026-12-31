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
  /** Warehouse; defaults to the business's default warehouse */
  warehouseId?: string | null;
  batchId?: string | null;
  /** When removing stock, refuse to go below zero (default true) */
  requireAvailable?: boolean;
}

/**
 * Default warehouse of a business, created on first use ("Main"). An advisory lock keeps
 * concurrent first uses from creating two.
 */
export async function defaultWarehouseId(tx: Tx, businessId: string): Promise<string> {
  const b = await tx.business.findUniqueOrThrow({ where: { id: businessId }, select: { defaultWarehouseId: true } });
  if (b.defaultWarehouseId) return b.defaultWarehouseId;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"default-wh:" + businessId}))`;
  const again = await tx.business.findUniqueOrThrow({ where: { id: businessId }, select: { defaultWarehouseId: true } });
  if (again.defaultWarehouseId) return again.defaultWarehouseId;
  const existing = await tx.warehouse.findFirst({ where: { businessId }, orderBy: { createdAt: "asc" } });
  const wh = existing ?? (await tx.warehouse.create({ data: { businessId, name: "Main" } }));
  await tx.business.update({ where: { id: businessId }, data: { defaultWarehouseId: wh.id } });
  return wh.id;
}

export async function resolveWarehouse(tx: Tx, businessId: string, warehouseId?: string | null): Promise<string> {
  if (!warehouseId) return defaultWarehouseId(tx, businessId);
  const wh = await tx.warehouse.findFirst({ where: { id: warehouseId, businessId } });
  if (!wh) throw badRequest("Warehouse not found");
  if (!wh.active) throw badRequest(`Warehouse "${wh.name}" is inactive`);
  return wh.id;
}

/**
 * Products created before warehouses existed have stock but no ProductStock rows:
 * their whole stock is assigned to the default warehouse the first time it is touched.
 */
export async function ensureStockRows(tx: Tx, businessId: string, productId: string) {
  const def = await defaultWarehouseId(tx, businessId);
  await tx.$executeRaw`
    INSERT INTO "ProductStock" ("productId", "warehouseId", "quantity")
    SELECT p."id", ${def}, p."stock" FROM "Product" p
    WHERE p."id" = ${productId} AND p."businessId" = ${businessId}
      AND NOT EXISTS (SELECT 1 FROM "ProductStock" ps WHERE ps."productId" = p."id")
    ON CONFLICT DO NOTHING`;
}

/**
 * The single place where stock changes. Keeps Product.stock == sum of ProductStock and
 * always writes a StockMovement. Decrements use a conditional UPDATE so concurrent sales
 * can never oversell a warehouse.
 */
export async function moveStock(tx: Tx, m: MoveInput) {
  const delta = qty(m.delta);
  if (delta.isZero()) throw badRequest("Quantity must not be zero");
  const requireAvailable = m.requireAvailable ?? true;
  const product = await tx.product.findFirst({ where: { id: m.productId, businessId: m.businessId }, select: { id: true, name: true } });
  if (!product) throw notFound("Product");
  const warehouseId = await resolveWarehouse(tx, m.businessId, m.warehouseId);
  await ensureStockRows(tx, m.businessId, product.id);

  if (delta.isNegative() && requireAvailable) {
    const n = await tx.$executeRaw`
      UPDATE "ProductStock" SET "quantity" = "quantity" + ${delta}
      WHERE "productId" = ${product.id} AND "warehouseId" = ${warehouseId} AND "quantity" >= ${delta.abs()}`;
    if (n === 0) {
      const row = await tx.productStock.findUnique({ where: { productId_warehouseId: { productId: product.id, warehouseId } } });
      const available = row?.quantity.toString() ?? "0";
      throw badRequest(`Insufficient stock for "${product.name}": available ${available}, requested ${delta.abs().toString()}`, {
        productId: product.id,
        warehouseId,
        available,
        requested: delta.abs().toString()
      });
    }
  } else {
    await tx.$executeRaw`
      INSERT INTO "ProductStock" ("productId", "warehouseId", "quantity") VALUES (${product.id}, ${warehouseId}, ${delta})
      ON CONFLICT ("productId", "warehouseId") DO UPDATE SET "quantity" = "ProductStock"."quantity" + ${delta}`;
  }
  await tx.product.update({ where: { id: product.id }, data: { stock: { increment: delta } } });

  return tx.stockMovement.create({
    data: {
      businessId: m.businessId,
      productId: product.id,
      type: m.type,
      quantity: delta,
      unitCost: m.unitCost ?? null,
      refType: m.refType,
      refId: m.refId,
      note: m.note ?? null,
      userId: m.userId ?? null,
      warehouseId,
      batchId: m.batchId ?? null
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
