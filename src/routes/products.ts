import { Router, type Request } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { boolQuery, pageQuery, paging, zDate, zId, zMoney, zNonNegQty, zOptText, zSignedQty } from "../lib/validate";
import { ensureStockRows, moveStock, resolveWarehouse } from "../services/stock";
import { allocateBatches, issueSerials, normalizeSerials, receiveTracked } from "../services/tracking";
import { detectAnomalies } from "../services/anomalies";
import { nextNumber } from "../lib/sequence";
import { assertWithinLimit } from "../services/plans";

export const productsRouter = Router();

const baseFields = {
  name: z.string().trim().min(1).max(160),
  sku: z.string().trim().min(1).max(60).optional(),
  barcode: zOptText(80),
  categoryId: zId.optional().nullable(),
  unit: z.string().trim().min(1).max(20).optional(),
  costPrice: zMoney().optional(),
  salePrice: zMoney().optional(),
  reorderLevel: zNonNegQty().optional(),
  trackBatch: z.boolean().optional(),
  trackSerial: z.boolean().optional(),
  // Pharmacy fields (any business may use them; the pharmacy screens rely on them)
  genericName: zOptText(160),
  strength: zOptText(40),
  dosageForm: zOptText(40),
  manufacturer: zOptText(120),
  rxRequired: z.boolean().optional()
};
const zSerials = z.array(z.string().trim().min(1).max(80)).max(1000).optional();
const zAttributes = z.record(z.string().trim().min(1).max(40), z.string().trim().min(1).max(60));
const createSchema = z.object({
  ...baseFields,
  openingStock: zNonNegQty().optional(),
  warehouseId: zId.optional(),
  batchNo: zOptText(60),
  expiryDate: zDate.optional().nullable(),
  serials: zSerials
});
const updateSchema = z.object({ ...baseFields, name: baseFields.name.optional(), active: z.boolean().optional() });

const listQuery = pageQuery.extend({
  q: z.string().trim().max(100).optional(),
  categoryId: z.string().optional(),
  lowStock: boolQuery,
  includeInactive: boolQuery,
  parentId: z.string().optional(),
  /** Hide variants, show only base products */
  baseOnly: boolQuery
});

export function withLowStock<T extends { stock: Prisma.Decimal; reorderLevel: Prisma.Decimal }>(p: T) {
  return { ...p, lowStock: p.stock.lessThanOrEqualTo(p.reorderLevel) };
}

async function assertCategory(businessId: string, categoryId: string | null | undefined) {
  if (!categoryId) return;
  const c = await prisma.category.findFirst({ where: { id: categoryId, businessId } });
  if (!c) throw badRequest("Category not found");
}

productsRouter.get("/", async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.ProductWhereInput = { businessId: bid(req) };
  if (!q.includeInactive) where.active = true;
  if (q.categoryId) where.categoryId = q.categoryId;
  if (q.parentId) where.parentId = q.parentId;
  if (q.baseOnly) where.parentId = null;
  if (q.q) {
    where.OR = [
      { name: { contains: q.q, mode: "insensitive" } },
      { sku: { contains: q.q, mode: "insensitive" } },
      { barcode: q.q },
      { genericName: { contains: q.q, mode: "insensitive" } }
    ];
  }
  if (q.lowStock) where.stock = { lte: prisma.product.fields.reorderLevel };
  const [items, total] = await Promise.all([
    prisma.product.findMany({
      where,
      orderBy: { name: "asc" },
      include: { category: { select: { id: true, name: true } } },
      ...paging(q)
    }),
    prisma.product.count({ where })
  ]);
  res.json({ items: items.map(withLowStock), total, page: q.page, pageSize: q.pageSize });
});

// POS barcode scan: exact match on barcode, then SKU. Registered before /:id.
productsRouter.get("/lookup", async (req, res) => {
  const { barcode } = z.object({ barcode: z.string().trim().min(1).max(80) }).parse(req.query);
  const businessId = bid(req);
  const p =
    (await prisma.product.findFirst({ where: { businessId, barcode, active: true }, include: { category: { select: { id: true, name: true } } } })) ??
    (await prisma.product.findFirst({ where: { businessId, sku: barcode, active: true }, include: { category: { select: { id: true, name: true } } } }));
  if (!p) throw notFound("Product");
  res.json(withLowStock(p));
});

productsRouter.get("/:id", async (req, res) => {
  const p = await prisma.product.findFirst({
    where: { id: String(req.params.id), businessId: bid(req) },
    include: { category: { select: { id: true, name: true } } }
  });
  if (!p) throw notFound("Product");
  res.json(withLowStock(p));
});

productsRouter.post("/", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = createSchema.parse(req.body);
  const businessId = bid(req);
  await assertCategory(businessId, data.categoryId);
  const product = await withTx(async (tx) => {
    await assertWithinLimit(tx, businessId, "products");
    const sku = data.sku ?? (await nextNumber(tx, businessId, "SKU"));
    const p = await tx.product.create({
      data: {
        businessId,
        name: data.name,
        sku,
        barcode: data.barcode ?? null,
        categoryId: data.categoryId ?? null,
        unit: data.unit ?? "pcs",
        costPrice: data.costPrice ?? 0,
        salePrice: data.salePrice ?? 0,
        reorderLevel: data.reorderLevel ?? 0,
        trackBatch: data.trackBatch ?? false,
        trackSerial: data.trackSerial ?? false,
        genericName: data.genericName ?? null,
        strength: data.strength ?? null,
        dosageForm: data.dosageForm ?? null,
        manufacturer: data.manufacturer ?? null,
        rxRequired: data.rxRequired ?? false
      }
    });
    await receiveOpening(tx, req, p, data);
    await logActivity(tx, req, "create", "product", p.id, { name: p.name, openingStock: data.openingStock?.toString() ?? "0" });
    return tx.product.findUniqueOrThrow({ where: { id: p.id }, include: { category: { select: { id: true, name: true } } } });
  });
  res.status(201).json(withLowStock(product));
});

type OpeningInput = Pick<z.infer<typeof createSchema>, "openingStock" | "warehouseId" | "batchNo" | "expiryDate" | "serials" | "costPrice">;

async function receiveOpening(tx: Prisma.TransactionClient, req: import("express").Request, p: import("@prisma/client").Product, data: OpeningInput) {
  const businessId = p.businessId;
  const opening = data.openingStock ?? (data.serials?.length ? new Prisma.Decimal(normalizeSerials(data.serials).length) : undefined);
  if (!opening || !opening.greaterThan(0)) {
    if (normalizeSerials(data.serials).length) throw badRequest("Serial numbers need openingStock");
    return;
  }
  const warehouseId = await resolveWarehouse(tx, businessId, data.warehouseId);
  const { batchId } = await receiveTracked(tx, {
    businessId,
    product: p,
    quantity: opening,
    warehouseId,
    batchNo: data.batchNo,
    expiryDate: data.expiryDate ?? null,
    unitCost: data.costPrice ?? null,
    serials: data.serials,
    defaultBatchNo: "OPENING"
  });
  {
    {
      await moveStock(tx, {
        businessId,
        productId: p.id,
        warehouseId,
        batchId,
        delta: opening,
        type: "OPENING",
        unitCost: data.costPrice ?? null,
        note: "Opening stock",
        userId: req.user!.id
      });
    }
  }
}

productsRouter.put("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = updateSchema.parse(req.body);
  const businessId = bid(req);
  const existing = await prisma.product.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!existing) throw notFound("Product");
  await assertCategory(businessId, data.categoryId);
  if (data.trackSerial && !existing.trackSerial && !existing.stock.isZero()) {
    throw badRequest("Serial tracking can only be turned on while stock is zero");
  }
  const product = await withTx(async (tx) => {
    const p = await tx.product.update({
      where: { id: existing.id },
      data: {
        name: data.name,
        sku: data.sku,
        barcode: data.barcode,
        categoryId: data.categoryId,
        unit: data.unit,
        costPrice: data.costPrice,
        salePrice: data.salePrice,
        reorderLevel: data.reorderLevel,
        active: data.active,
        trackBatch: data.trackBatch,
        trackSerial: data.trackSerial,
        genericName: data.genericName,
        strength: data.strength,
        dosageForm: data.dosageForm,
        manufacturer: data.manufacturer,
        rxRequired: data.rxRequired
      },
      include: { category: { select: { id: true, name: true } } }
    });
    const changed: Record<string, string> = {};
    for (const k of ["costPrice", "salePrice", "name", "sku"] as const) {
      if (data[k] !== undefined && String(existing[k]) !== String(p[k])) changed[k] = `${existing[k]} -> ${p[k]}`;
    }
    await logActivity(tx, req, "update", "product", p.id, changed);
    await detectAnomalies(tx, req, { kind: "product_update", entityId: p.id, label: p.name });
    return p;
  });
  res.json(withLowStock(product));
});

// Soft delete: history (sales, movements) must keep pointing at the product
productsRouter.delete("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const existing = await prisma.product.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!existing) throw notFound("Product");
  await withTx(async (tx) => {
    await tx.product.update({ where: { id: existing.id }, data: { active: false } });
    await logActivity(tx, req, "deactivate", "product", existing.id, { name: existing.name });
  });
  res.status(204).end();
});

const adjustSchema = z.object({
  quantity: zSignedQty(),
  note: zOptText(300),
  warehouseId: zId.optional(),
  /** Negative adjustments: take from this batch. Positive: new batch details */
  batchId: zId.optional(),
  batchNo: zOptText(60),
  expiryDate: zDate.optional().nullable(),
  /** Serial-tracked products: serials added (positive) or written off as defective (negative) */
  serials: zSerials
});

productsRouter.post("/:id/adjust", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = adjustSchema.parse(req.body);
  if (data.quantity.isZero()) throw badRequest("Quantity must not be zero");
  const businessId = bid(req);
  const existing = await prisma.product.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!existing) throw notFound("Product");
  const result = await withTx(async (tx) => {
    const movement = await applyAdjustment(tx, req, {
      product: existing,
      quantity: data.quantity,
      warehouseId: data.warehouseId,
      batchId: data.batchId,
      batchNo: data.batchNo,
      expiryDate: data.expiryDate,
      serials: data.serials,
      note: data.note
    });
    const product = await tx.product.findUniqueOrThrow({ where: { id: existing.id } });
    return { product: withLowStock(product), movement };
  });
  res.status(201).json(result);
});

productsRouter.get("/:id/movements", async (req, res) => {
  const q = pageQuery.parse(req.query);
  const businessId = bid(req);
  const existing = await prisma.product.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!existing) throw notFound("Product");
  const where = { businessId, productId: existing.id };
  const [items, total] = await Promise.all([
    prisma.stockMovement.findMany({ where, orderBy: { createdAt: "desc" }, ...paging(q) }),
    prisma.stockMovement.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

// Per-warehouse stock of one product
productsRouter.get("/:id/stock", async (req, res) => {
  const businessId = bid(req);
  const existing = await prisma.product.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!existing) throw notFound("Product");
  await withTx((tx) => ensureStockRows(tx, businessId, existing.id));
  const [rows, batches, serialCount] = await Promise.all([
    prisma.productStock.findMany({ where: { productId: existing.id }, include: { warehouse: { select: { id: true, name: true, active: true } } } }),
    prisma.productBatch.findMany({
      where: { businessId, productId: existing.id, quantity: { gt: 0 } },
      orderBy: [{ expiryDate: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
      select: { id: true, batchNo: true, expiryDate: true, quantity: true, warehouseId: true }
    }),
    prisma.productSerial.count({ where: { businessId, productId: existing.id, status: "IN_STOCK" } })
  ]);
  res.json({
    productId: existing.id,
    name: existing.name,
    total: existing.stock,
    warehouses: rows.map((r) => ({ warehouseId: r.warehouseId, name: r.warehouse.name, active: r.warehouse.active, quantity: r.quantity })),
    batches,
    serialsInStock: existing.trackSerial ? serialCount : undefined
  });
});

// ---------------- Variants (size / colour) ----------------
const variantSchema = z.object({
  attributes: zAttributes.refine((a) => Object.keys(a).length > 0, "At least one attribute (e.g. size, colour)"),
  name: z.string().trim().min(1).max(160).optional(),
  sku: z.string().trim().min(1).max(60).optional(),
  barcode: zOptText(80),
  costPrice: zMoney().optional(),
  salePrice: zMoney().optional(),
  reorderLevel: zNonNegQty().optional(),
  openingStock: zNonNegQty().optional(),
  warehouseId: zId.optional(),
  batchNo: zOptText(60),
  expiryDate: zDate.optional().nullable(),
  serials: zSerials
});

productsRouter.get("/:id/variants", async (req, res) => {
  const businessId = bid(req);
  const parent = await prisma.product.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!parent) throw notFound("Product");
  const variants = await prisma.product.findMany({ where: { businessId, parentId: parent.id }, orderBy: { name: "asc" } });
  const total = variants.reduce((a, v) => a.add(v.stock), new Prisma.Decimal(0));
  res.json({ parent: withLowStock(parent), totalStock: total, variants: variants.map(withLowStock) });
});

productsRouter.post("/:id/variants", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = variantSchema.parse(req.body);
  const businessId = bid(req);
  const parent = await prisma.product.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!parent) throw notFound("Product");
  if (parent.parentId) throw badRequest("A variant cannot have its own variants; add it to the base product");
  const siblings = await prisma.product.findMany({ where: { businessId, parentId: parent.id }, select: { attributes: true } });
  const key = (a: unknown) => JSON.stringify(Object.entries((a ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v.toLowerCase()]).sort());
  if (siblings.some((s) => key(s.attributes) === key(data.attributes))) throw badRequest("A variant with these attributes already exists");
  const variant = await withTx(async (tx) => {
    await assertWithinLimit(tx, businessId, "products");
    const sku = data.sku ?? `${parent.sku}-${Object.values(data.attributes).join("-").toUpperCase().replace(/\s+/g, "")}`.slice(0, 60);
    const v = await tx.product.create({
      data: {
        businessId,
        parentId: parent.id,
        attributes: data.attributes,
        name: data.name ?? `${parent.name} (${Object.values(data.attributes).join(", ")})`,
        sku,
        barcode: data.barcode ?? null,
        categoryId: parent.categoryId,
        unit: parent.unit,
        costPrice: data.costPrice ?? parent.costPrice,
        salePrice: data.salePrice ?? parent.salePrice,
        reorderLevel: data.reorderLevel ?? parent.reorderLevel,
        trackBatch: parent.trackBatch,
        trackSerial: parent.trackSerial
      }
    });
    await receiveOpening(tx, req, v, { ...data, costPrice: data.costPrice ?? parent.costPrice });
    await logActivity(tx, req, "create", "product_variant", v.id, { parent: parent.name, attributes: data.attributes });
    return tx.product.findUniqueOrThrow({ where: { id: v.id } });
  });
  res.status(201).json(withLowStock(variant));
});

type AdjustProduct = Prisma.ProductGetPayload<object>;

/** Stock adjustment core (shared with stock counts): batches/serials, movement, activity log and anomaly check. */
export async function applyAdjustment(
  tx: Prisma.TransactionClient,
  req: Request,
  a: {
    product: AdjustProduct;
    quantity: Prisma.Decimal;
    warehouseId?: string | null;
    batchId?: string | null;
    batchNo?: string | null;
    expiryDate?: Date | null;
    serials?: string[];
    note?: string | null;
    refType?: string;
    refId?: string;
    defaultBatchNo?: string;
  }
) {
  const businessId = bid(req);
  const existing = a.product;
  const warehouseId = await resolveWarehouse(tx, businessId, a.warehouseId);
  let batchId: string | null = null;
  if (a.quantity.greaterThan(0)) {
    if (a.batchId) throw badRequest("batchId is only for negative adjustments; use batchNo/expiryDate to add a batch");
    ({ batchId } = await receiveTracked(tx, {
      businessId,
      product: existing,
      quantity: a.quantity,
      warehouseId,
      batchNo: a.batchNo,
      expiryDate: a.expiryDate ?? null,
      unitCost: existing.costPrice,
      serials: a.serials,
      defaultBatchNo: a.defaultBatchNo ?? "ADJ"
    }));
  } else {
    const out = a.quantity.neg();
    await ensureStockRows(tx, businessId, existing.id);
    if (existing.trackBatch || a.batchId) {
      const allocs = await allocateBatches(tx, { businessId, product: existing, quantity: out, warehouseId, batchId: a.batchId, allowExpired: true });
      if (allocs.length === 1) batchId = allocs[0].batchId;
    }
    await issueSerials(tx, { businessId, product: existing, quantity: out, serials: a.serials, warehouseId, to: "DEFECTIVE" });
  }
  const movement = await moveStock(tx, {
    businessId,
    productId: existing.id,
    warehouseId,
    batchId,
    delta: a.quantity,
    type: "ADJUSTMENT",
    unitCost: existing.costPrice,
    note: a.note ?? null,
    userId: req.user!.id,
    refType: a.refType,
    refId: a.refId
  });
  await logActivity(tx, req, "adjust_stock", "product", existing.id, {
    quantity: a.quantity.toString(),
    note: a.note ?? null
  });
  await detectAnomalies(tx, req, { kind: "adjust", entityId: existing.id, label: existing.name, quantity: a.quantity, unitCost: existing.costPrice });
  return movement;
}
