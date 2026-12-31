// Stock counting: open a session for a warehouse (optionally one category), count by scanning
// barcodes on a phone, review the variance report, then apply adjustments in one step.
// The expected quantity is captured when each product is counted, so sales during the count do not
// show up as false differences.
import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zId, zNonNegQty, zOptText, zQty } from "../lib/validate";
import { resolveWarehouse } from "../services/stock";
import { nextNumber } from "../lib/sequence";
import { dec, money } from "../lib/decimal";
import { requireFeature } from "../services/plans";
import { applyAdjustment } from "./products";

export const stockCountsRouter = Router();
stockCountsRouter.use(requireFeature("stockCount"));

type Tx = Prisma.TransactionClient;

const createSchema = z.object({
  warehouseId: zId.optional().nullable(),
  categoryId: zId.optional().nullable(),
  productIds: z.array(zId).max(5000).optional(),
  note: zOptText(300)
});

async function warehouseQty(tx: Tx, warehouseId: string, productIds: string[]) {
  const rows = await tx.productStock.findMany({ where: { warehouseId, productId: { in: productIds } } });
  return new Map(rows.map((r) => [r.productId, r.quantity]));
}

async function loadCount(businessId: string, id: string) {
  const c = await prisma.stockCount.findFirst({ where: { id, businessId } });
  if (!c) throw notFound("Stock count");
  return c;
}

async function detail(businessId: string, id: string) {
  const c = await prisma.stockCount.findFirst({ where: { id, businessId }, include: { items: { orderBy: { updatedAt: "desc" } } } });
  if (!c) throw notFound("Stock count");
  const ids = c.items.map((i) => i.productId);
  const [products, current, warehouse] = await Promise.all([
    prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, sku: true, barcode: true, unit: true, costPrice: true, trackSerial: true } }),
    warehouseQty(prisma, c.warehouseId, ids),
    prisma.warehouse.findUnique({ where: { id: c.warehouseId }, select: { id: true, name: true } })
  ]);
  const byId = new Map(products.map((p) => [p.id, p]));
  let counted = 0;
  let shortValue = dec(0);
  let excessValue = dec(0);
  const items = c.items.map((i) => {
    const p = byId.get(i.productId);
    const currentQty = current.get(i.productId) ?? dec(0);
    const difference = i.countedQty !== null && i.expectedQty !== null ? i.countedQty.sub(i.expectedQty) : null;
    const valueDifference = difference && p ? money(difference.mul(p.costPrice)) : null;
    if (i.countedQty !== null) counted++;
    if (valueDifference?.isNegative()) shortValue = shortValue.add(valueDifference.neg());
    if (valueDifference?.greaterThan(0)) excessValue = excessValue.add(valueDifference);
    return { productId: i.productId, product: p ?? null, currentQty, expectedQty: i.expectedQty, countedQty: i.countedQty, difference, valueDifference, countedAt: i.countedQty !== null ? i.updatedAt : null };
  });
  return {
    ...c,
    warehouse,
    items,
    summary: {
      totalProducts: items.length,
      counted,
      remaining: items.length - counted,
      withDifference: items.filter((i) => i.difference && !i.difference.isZero()).length,
      shortValue: money(shortValue),
      excessValue: money(excessValue),
      netValue: money(excessValue.sub(shortValue))
    }
  };
}

const listQuery = pageQuery.extend({ status: z.enum(["OPEN", "COMPLETED", "CANCELLED"]).optional() });

stockCountsRouter.get("/", async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.StockCountWhereInput = { businessId: bid(req) };
  if (q.status) where.status = q.status;
  const [items, total] = await Promise.all([
    prisma.stockCount.findMany({ where, orderBy: { createdAt: "desc" }, include: { _count: { select: { items: true } } }, ...paging(q) }),
    prisma.stockCount.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

stockCountsRouter.get("/:id", async (req, res) => {
  res.json(await detail(bid(req), String(req.params.id)));
});

stockCountsRouter.post("/", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = createSchema.parse(req.body ?? {});
  const businessId = bid(req);
  const count = await withTx(async (tx) => {
    const warehouseId = await resolveWarehouse(tx, businessId, data.warehouseId);
    const open = await tx.stockCount.findFirst({ where: { businessId, warehouseId, status: "OPEN" } });
    if (open) throw badRequest(`Stock count ${open.countNo} is still open for this warehouse; complete or cancel it first`);
    const where: Prisma.ProductWhereInput = { businessId, active: true, variants: { none: {} } };
    if (data.categoryId) where.categoryId = data.categoryId;
    if (data.productIds) where.id = { in: data.productIds };
    const products = await tx.product.findMany({ where, select: { id: true } });
    if (!products.length) throw badRequest("No products match this count");
    const countNo = await nextNumber(tx, businessId, "CNT");
    const created = await tx.stockCount.create({
      data: {
        businessId,
        countNo,
        warehouseId,
        categoryId: data.categoryId ?? null,
        note: data.note ?? null,
        userId: req.user!.id,
        items: { create: products.map((p) => ({ productId: p.id })) }
      }
    });
    await logActivity(tx, req, "create", "stock_count", created.id, { countNo, products: products.length });
    return created;
  });
  res.status(201).json(await detail(businessId, count.id));
});

async function setCounted(tx: Tx, countId: string, warehouseId: string, productId: string, f: (prev: Prisma.Decimal | null) => Prisma.Decimal) {
  const item = await tx.stockCountItem.findUnique({ where: { stockCountId_productId: { stockCountId: countId, productId } } });
  const expected = (await warehouseQty(tx, warehouseId, [productId])).get(productId) ?? dec(0);
  const countedQty = f(item?.countedQty ?? null);
  if (countedQty.isNegative()) throw badRequest("Counted quantity cannot be negative");
  // Expected is captured when the product is first counted
  const expectedQty = item?.expectedQty ?? expected;
  return tx.stockCountItem.upsert({
    where: { stockCountId_productId: { stockCountId: countId, productId } },
    create: { stockCountId: countId, productId, countedQty, expectedQty },
    update: { countedQty, expectedQty }
  });
}

async function openCount(tx: Tx, businessId: string, id: string) {
  const c = await tx.stockCount.findFirst({ where: { id, businessId } });
  if (!c) throw notFound("Stock count");
  if (c.status !== "OPEN") throw badRequest(`This stock count is ${c.status.toLowerCase()}`);
  return c;
}

// Mobile scanning: each scan adds `quantity` (default 1); mode "set" replaces the counted value
const scanSchema = z
  .object({
    barcode: z.string().trim().min(1).max(80).optional(),
    productId: zId.optional(),
    quantity: zQty().optional(),
    mode: z.enum(["add", "set"]).default("add")
  })
  .refine((v) => v.barcode || v.productId, { message: "barcode or productId is required" });

stockCountsRouter.post("/:id/scan", async (req, res) => {
  const data = scanSchema.parse(req.body);
  const businessId = bid(req);
  const result = await withTx(async (tx) => {
    const c = await openCount(tx, businessId, String(req.params.id));
    const product = await tx.product.findFirst({
      where: data.productId ? { id: data.productId, businessId } : { businessId, OR: [{ barcode: data.barcode }, { sku: data.barcode }] },
      select: { id: true, name: true, sku: true, barcode: true, unit: true }
    });
    if (!product) throw notFound("Product with this barcode");
    const q = data.quantity ?? dec(1);
    const item = await setCounted(tx, c.id, c.warehouseId, product.id, (prev) => (data.mode === "set" ? q : (prev ?? dec(0)).add(q)));
    return { product, countedQty: item.countedQty, expectedQty: item.expectedQty };
  });
  res.json(result);
});

const itemsSchema = z.object({ items: z.array(z.object({ productId: zId, countedQty: zNonNegQty() })).min(1).max(5000) });

stockCountsRouter.put("/:id/items", async (req, res) => {
  const data = itemsSchema.parse(req.body);
  const businessId = bid(req);
  await withTx(
    async (tx) => {
      const c = await openCount(tx, businessId, String(req.params.id));
      const valid = await tx.product.count({ where: { businessId, id: { in: data.items.map((i) => i.productId) } } });
      if (valid !== new Set(data.items.map((i) => i.productId)).size) throw badRequest("Some products were not found");
      for (const i of data.items) await setCounted(tx, c.id, c.warehouseId, i.productId, () => i.countedQty);
    },
    { timeout: 60_000 }
  );
  res.json(await detail(businessId, String(req.params.id)));
});

// Clears a counted value (e.g. a wrong scan)
stockCountsRouter.delete("/:id/items/:productId", async (req, res) => {
  const businessId = bid(req);
  await withTx(async (tx) => {
    const c = await openCount(tx, businessId, String(req.params.id));
    await tx.stockCountItem.updateMany({ where: { stockCountId: c.id, productId: String(req.params.productId) }, data: { countedQty: null, expectedQty: null } });
  });
  res.status(204).end();
});

const completeSchema = z.object({ apply: z.boolean().default(true), note: zOptText(300) });

stockCountsRouter.post("/:id/complete", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = completeSchema.parse(req.body ?? {});
  const businessId = bid(req);
  const summary = await withTx(
    async (tx) => {
      const c = await openCount(tx, businessId, String(req.params.id));
      await tx.$executeRaw`SELECT 1 FROM "StockCount" WHERE "id" = ${c.id} FOR UPDATE`;
      const items = await tx.stockCountItem.findMany({ where: { stockCountId: c.id, countedQty: { not: null } } });
      const products = await tx.product.findMany({ where: { id: { in: items.map((i) => i.productId) } } });
      const byId = new Map(products.map((p) => [p.id, p]));
      const adjusted: { productId: string; name: string; quantity: string }[] = [];
      const skipped: { productId: string; name: string; difference: string; reason: string }[] = [];
      if (data.apply) {
        for (const i of items) {
          const diff = i.countedQty!.sub(i.expectedQty ?? 0);
          if (diff.isZero()) continue;
          const p = byId.get(i.productId)!;
          if (p.trackSerial) {
            skipped.push({ productId: p.id, name: p.name, difference: diff.toString(), reason: "Serial-tracked: adjust with the serial numbers from the product page" });
            continue;
          }
          await applyAdjustment(tx, req, {
            product: p,
            quantity: diff,
            warehouseId: c.warehouseId,
            note: `Stock count ${c.countNo}${data.note ? ` - ${data.note}` : ""}`,
            refType: "STOCK_COUNT",
            refId: c.id,
            defaultBatchNo: "COUNT"
          });
          adjusted.push({ productId: p.id, name: p.name, quantity: diff.toString() });
        }
      }
      await tx.stockCount.update({ where: { id: c.id }, data: { status: "COMPLETED", completedAt: new Date(), completedById: req.user!.id } });
      await logActivity(tx, req, "complete", "stock_count", c.id, { countNo: c.countNo, adjusted: adjusted.length, skipped: skipped.length });
      return { adjusted, skipped };
    },
    { timeout: 120_000 }
  );
  res.json({ ...(await detail(businessId, String(req.params.id))), ...summary });
});

stockCountsRouter.post("/:id/cancel", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const businessId = bid(req);
  const c = await loadCount(businessId, String(req.params.id));
  if (c.status !== "OPEN") throw badRequest(`This stock count is ${c.status.toLowerCase()}`);
  await prisma.stockCount.update({ where: { id: c.id }, data: { status: "CANCELLED" } });
  res.status(204).end();
});
