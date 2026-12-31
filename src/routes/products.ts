import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { boolQuery, pageQuery, paging, zId, zMoney, zNonNegQty, zOptText, zSignedQty } from "../lib/validate";
import { moveStock } from "../services/stock";
import { nextNumber } from "../lib/sequence";

export const productsRouter = Router();

const baseFields = {
  name: z.string().trim().min(1).max(160),
  sku: z.string().trim().min(1).max(60).optional(),
  barcode: zOptText(80),
  categoryId: zId.optional().nullable(),
  unit: z.string().trim().min(1).max(20).optional(),
  costPrice: zMoney().optional(),
  salePrice: zMoney().optional(),
  reorderLevel: zNonNegQty().optional()
};
const createSchema = z.object({ ...baseFields, openingStock: zNonNegQty().optional() });
const updateSchema = z.object({ ...baseFields, name: baseFields.name.optional(), active: z.boolean().optional() });

const listQuery = pageQuery.extend({
  q: z.string().trim().max(100).optional(),
  categoryId: z.string().optional(),
  lowStock: boolQuery,
  includeInactive: boolQuery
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
  if (q.q) {
    where.OR = [
      { name: { contains: q.q, mode: "insensitive" } },
      { sku: { contains: q.q, mode: "insensitive" } },
      { barcode: q.q }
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
        reorderLevel: data.reorderLevel ?? 0
      }
    });
    if (data.openingStock && data.openingStock.greaterThan(0)) {
      await moveStock(tx, {
        businessId,
        productId: p.id,
        delta: data.openingStock,
        type: "OPENING",
        unitCost: data.costPrice ?? null,
        note: "Opening stock",
        userId: req.user!.id
      });
    }
    await logActivity(tx, req, "create", "product", p.id, { name: p.name, openingStock: data.openingStock?.toString() ?? "0" });
    return tx.product.findUniqueOrThrow({ where: { id: p.id }, include: { category: { select: { id: true, name: true } } } });
  });
  res.status(201).json(withLowStock(product));
});

productsRouter.put("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = updateSchema.parse(req.body);
  const businessId = bid(req);
  const existing = await prisma.product.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!existing) throw notFound("Product");
  await assertCategory(businessId, data.categoryId);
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
        active: data.active
      },
      include: { category: { select: { id: true, name: true } } }
    });
    const changed: Record<string, string> = {};
    for (const k of ["costPrice", "salePrice", "name", "sku"] as const) {
      if (data[k] !== undefined && String(existing[k]) !== String(p[k])) changed[k] = `${existing[k]} -> ${p[k]}`;
    }
    await logActivity(tx, req, "update", "product", p.id, changed);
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

const adjustSchema = z.object({ quantity: zSignedQty(), note: zOptText(300) });

productsRouter.post("/:id/adjust", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = adjustSchema.parse(req.body);
  if (data.quantity.isZero()) throw badRequest("Quantity must not be zero");
  const businessId = bid(req);
  const existing = await prisma.product.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!existing) throw notFound("Product");
  const result = await withTx(async (tx) => {
    const movement = await moveStock(tx, {
      businessId,
      productId: existing.id,
      delta: data.quantity,
      type: "ADJUSTMENT",
      unitCost: existing.costPrice,
      note: data.note ?? null,
      userId: req.user!.id
    });
    await logActivity(tx, req, "adjust_stock", "product", existing.id, {
      quantity: data.quantity.toString(),
      note: data.note ?? null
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
