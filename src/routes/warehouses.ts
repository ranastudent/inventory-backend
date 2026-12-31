import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zDate, zId, zOptText, zQty } from "../lib/validate";
import { defaultWarehouseId, loadProducts, moveStock, resolveWarehouse } from "../services/stock";
import { allocateBatches, normalizeSerials, assertSerialCount } from "../services/tracking";
import { nextNumber } from "../lib/sequence";
import { parseRange } from "../lib/time";
import { detectAnomalies } from "../services/anomalies";
import { assertWithinLimit } from "../services/plans";

export const warehousesRouter = Router();

warehousesRouter.get("/", async (req, res) => {
  const businessId = bid(req);
  const def = await withTx((tx) => defaultWarehouseId(tx, businessId));
  const list = await prisma.warehouse.findMany({ where: { businessId }, orderBy: { createdAt: "asc" } });
  const totals = await prisma.$queryRaw<{ warehouseId: string; products: bigint; units: Prisma.Decimal; value: Prisma.Decimal }[]>`
    SELECT ps."warehouseId", COUNT(*) FILTER (WHERE ps."quantity" > 0) AS products, SUM(ps."quantity") AS units,
           SUM(GREATEST(ps."quantity", 0) * p."costPrice") AS value
    FROM "ProductStock" ps JOIN "Product" p ON p."id" = ps."productId"
    WHERE p."businessId" = ${businessId} GROUP BY ps."warehouseId"`;
  const byId = new Map(totals.map((t) => [t.warehouseId, t]));
  res.json(
    list.map((w) => ({
      ...w,
      isDefault: w.id === def,
      productCount: Number(byId.get(w.id)?.products ?? 0),
      units: byId.get(w.id)?.units ?? "0",
      stockValue: byId.get(w.id)?.value ?? "0"
    }))
  );
});

const whBody = z.object({ name: z.string().trim().min(1).max(80), address: zOptText(300), active: z.boolean().optional() });

warehousesRouter.post("/", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = whBody.parse(req.body);
  const businessId = bid(req);
  const wh = await withTx(async (tx) => {
    await defaultWarehouseId(tx, businessId); // make sure existing stock lives in "Main" first
    await assertWithinLimit(tx, businessId, "warehouses");
    const w = await tx.warehouse.create({ data: { businessId, name: data.name, address: data.address ?? null } });
    await logActivity(tx, req, "create", "warehouse", w.id, { name: w.name });
    return w;
  });
  res.status(201).json(wh);
});

warehousesRouter.put("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = whBody.partial().parse(req.body);
  const businessId = bid(req);
  const w = await prisma.warehouse.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!w) throw notFound("Warehouse");
  if (data.active === false) {
    const b = await prisma.business.findUniqueOrThrow({ where: { id: businessId } });
    if (b.defaultWarehouseId === w.id) throw badRequest("The default warehouse cannot be deactivated");
    const stock = await prisma.productStock.aggregate({ where: { warehouseId: w.id }, _sum: { quantity: true } });
    if (stock._sum.quantity && !stock._sum.quantity.isZero()) throw badRequest("Move the stock out before deactivating this warehouse");
  }
  res.json(await prisma.warehouse.update({ where: { id: w.id }, data }));
});

warehousesRouter.post("/:id/default", requireRole("OWNER"), async (req, res) => {
  const businessId = bid(req);
  const w = await prisma.warehouse.findFirst({ where: { id: String(req.params.id), businessId, active: true } });
  if (!w) throw notFound("Warehouse");
  await withTx(async (tx) => {
    await defaultWarehouseId(tx, businessId); // assigns legacy stock to the old default first
    await tx.business.update({ where: { id: businessId }, data: { defaultWarehouseId: w.id } });
  });
  res.json({ ...w, isDefault: true });
});

warehousesRouter.get("/:id/stock", async (req, res) => {
  const q = pageQuery.extend({ q: z.string().trim().max(100).optional() }).parse(req.query);
  const businessId = bid(req);
  const w = await prisma.warehouse.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!w) throw notFound("Warehouse");
  const where: Prisma.ProductStockWhereInput = { warehouseId: w.id, quantity: { not: 0 }, product: { businessId } };
  if (q.q) where.product = { businessId, name: { contains: q.q, mode: "insensitive" } };
  const [rows, total] = await Promise.all([
    prisma.productStock.findMany({
      where,
      include: { product: { select: { id: true, name: true, sku: true, unit: true, salePrice: true, costPrice: true } } },
      orderBy: { product: { name: "asc" } },
      ...paging(q)
    }),
    prisma.productStock.count({ where })
  ]);
  res.json({ warehouse: w, items: rows.map((r) => ({ ...r.product, quantity: r.quantity })), total, page: q.page, pageSize: q.pageSize });
});

// ---------------- Transfers ----------------
export const transfersRouter = Router();
transfersRouter.use(requireRole("OWNER", "MANAGER"));

const transferSchema = z.object({
  fromWarehouseId: zId,
  toWarehouseId: zId,
  date: zDate.optional(),
  items: z.array(z.object({ productId: zId, quantity: zQty(), serials: z.array(z.string().trim().min(1)).optional() })).min(1).max(500),
  note: zOptText(300)
});

const transferInclude = {
  fromWarehouse: { select: { id: true, name: true } },
  toWarehouse: { select: { id: true, name: true } },
  items: { include: { product: { select: { id: true, name: true, sku: true, unit: true } } } }
} satisfies Prisma.StockTransferInclude;

transfersRouter.get("/", async (req, res) => {
  const q = pageQuery.extend({ from: z.string().optional(), to: z.string().optional(), warehouseId: z.string().optional() }).parse(req.query);
  const where: Prisma.StockTransferWhereInput = { businessId: bid(req) };
  if (q.warehouseId) where.OR = [{ fromWarehouseId: q.warehouseId }, { toWarehouseId: q.warehouseId }];
  if (q.from || q.to) {
    const r = parseRange(q.from, q.to, 3650);
    where.date = { gte: r.from, lt: r.to };
  }
  const [items, total] = await Promise.all([
    prisma.stockTransfer.findMany({ where, orderBy: { date: "desc" }, include: transferInclude, ...paging(q) }),
    prisma.stockTransfer.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

transfersRouter.get("/:id", async (req, res) => {
  const t = await prisma.stockTransfer.findFirst({ where: { id: String(req.params.id), businessId: bid(req) }, include: transferInclude });
  if (!t) throw notFound("Transfer");
  res.json(t);
});

transfersRouter.post("/", async (req, res) => {
  const data = transferSchema.parse(req.body);
  const businessId = bid(req);
  if (data.fromWarehouseId === data.toWarehouseId) throw badRequest("Source and destination warehouses must differ");
  const t = await withTx(async (tx) => {
    const from = await resolveWarehouse(tx, businessId, data.fromWarehouseId);
    const to = await resolveWarehouse(tx, businessId, data.toWarehouseId);
    const products = await loadProducts(tx, businessId, data.items.map((i) => i.productId));
    const transferNo = await nextNumber(tx, businessId, "TRF");
    const created = await tx.stockTransfer.create({
      data: {
        businessId,
        transferNo,
        fromWarehouseId: from,
        toWarehouseId: to,
        date: data.date ?? new Date(),
        note: data.note ?? null,
        userId: req.user!.id,
        items: { create: data.items.map((i) => ({ productId: i.productId, quantity: i.quantity })) }
      }
    });
    for (const i of data.items) {
      const product = products.get(i.productId)!;
      const serials = normalizeSerials(i.serials);
      assertSerialCount(product, i.quantity, serials);
      const common = { businessId, productId: i.productId, unitCost: product.costPrice, refType: "TRANSFER", refId: created.id, userId: req.user!.id };
      await moveStock(tx, { ...common, delta: i.quantity.neg(), type: "TRANSFER_OUT", warehouseId: from, note: `${transferNo} to destination` });
      await moveStock(tx, { ...common, delta: i.quantity, type: "TRANSFER_IN", warehouseId: to, note: `${transferNo} from source` });
      if (product.trackBatch) {
        // Batches move with the goods: take FEFO from the source, recreate in the destination
        const allocs = await allocateBatches(tx, { businessId, product, quantity: i.quantity, warehouseId: from, allowExpired: true, afterMove: true });
        for (const a of allocs) {
          const src = await tx.productBatch.findUniqueOrThrow({ where: { id: a.batchId } });
          await tx.productBatch.create({
            data: { businessId, productId: product.id, warehouseId: to, batchNo: src.batchNo, expiryDate: src.expiryDate, quantity: a.quantity, initialQty: a.quantity, unitCost: src.unitCost, purchaseItemId: src.purchaseItemId }
          });
        }
      }
      if (serials.length) {
        const rows = await tx.productSerial.findMany({ where: { businessId, serial: { in: serials }, productId: product.id, status: "IN_STOCK" } });
        if (rows.length !== serials.length || rows.some((r) => r.warehouseId && r.warehouseId !== from)) {
          throw badRequest("Some serial numbers are not in stock in the source warehouse");
        }
        await tx.productSerial.updateMany({ where: { businessId, serial: { in: serials } }, data: { warehouseId: to } });
      }
    }
    await logActivity(tx, req, "create", "transfer", created.id, { transferNo, items: data.items.length });
    await detectAnomalies(tx, req, { kind: "transfer", entityId: created.id, label: transferNo });
    return tx.stockTransfer.findUniqueOrThrow({ where: { id: created.id }, include: transferInclude });
  });
  res.status(201).json(t);
});
