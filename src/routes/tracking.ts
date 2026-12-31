import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { boolQuery, pageQuery, paging } from "../lib/validate";
import { nearExpiry } from "../services/expiry";
import { remindCustomer } from "../services/reminders";

// ---------------- Batches ----------------
export const batchesRouter = Router();

batchesRouter.get("/", async (req, res) => {
  const q = pageQuery.extend({ productId: z.string().optional(), warehouseId: z.string().optional(), inStock: boolQuery }).parse(req.query);
  const where: Prisma.ProductBatchWhereInput = { businessId: bid(req) };
  if (q.productId) where.productId = q.productId;
  if (q.warehouseId) where.warehouseId = q.warehouseId;
  if (q.inStock) where.quantity = { gt: 0 };
  const [items, total] = await Promise.all([
    prisma.productBatch.findMany({
      where,
      orderBy: [{ expiryDate: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
      include: { product: { select: { id: true, name: true, sku: true, unit: true } }, warehouse: { select: { id: true, name: true } } },
      ...paging(q)
    }),
    prisma.productBatch.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

batchesRouter.get("/near-expiry", async (req, res) => {
  const { days } = z.object({ days: z.coerce.number().int().min(0).max(365).default(30) }).parse(req.query);
  const items = await nearExpiry(bid(req), days);
  res.json({ days, count: items.length, expiredCount: items.filter((i) => i.expired).length, items });
});

// ---------------- Serials ----------------
export const serialsRouter = Router();

serialsRouter.get("/", async (req, res) => {
  const q = pageQuery
    .extend({ q: z.string().trim().max(80).optional(), productId: z.string().optional(), status: z.enum(["IN_STOCK", "SOLD", "RETURNED_TO_SUPPLIER", "DEFECTIVE"]).optional() })
    .parse(req.query);
  const where: Prisma.ProductSerialWhereInput = { businessId: bid(req) };
  if (q.q) where.serial = { contains: q.q, mode: "insensitive" };
  if (q.productId) where.productId = q.productId;
  if (q.status) where.status = q.status;
  const [items, total] = await Promise.all([
    prisma.productSerial.findMany({
      where,
      orderBy: { createdAt: "desc" },
      include: { product: { select: { id: true, name: true, sku: true } }, warehouse: { select: { id: true, name: true } } },
      ...paging(q)
    }),
    prisma.productSerial.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

// Warranty / theft check: where did this serial come from and who bought it
serialsRouter.get("/:serial", async (req, res) => {
  const s = await prisma.productSerial.findFirst({
    where: { businessId: bid(req), serial: String(req.params.serial) },
    include: {
      product: { select: { id: true, name: true, sku: true } },
      warehouse: { select: { id: true, name: true } },
      purchaseItem: { select: { purchase: { select: { id: true, invoiceNo: true, date: true, supplier: { select: { id: true, name: true } } } } } },
      saleItem: { select: { unitPrice: true, sale: { select: { id: true, invoiceNo: true, date: true, customer: { select: { id: true, name: true, phone: true } } } } } }
    }
  });
  if (!s) throw notFound("Serial");
  res.json({
    serial: s.serial,
    status: s.status,
    product: s.product,
    warehouse: s.warehouse,
    soldAt: s.soldAt,
    purchase: s.purchaseItem?.purchase ?? null,
    sale: s.saleItem ? { ...s.saleItem.sale, unitPrice: s.saleItem.unitPrice } : null
  });
});

// ---------------- Alerts ----------------
export const alertsRouter = Router();
alertsRouter.use(requireRole("OWNER", "MANAGER"));

alertsRouter.get("/", async (req, res) => {
  const q = pageQuery.extend({ unread: boolQuery, type: z.string().optional(), severity: z.enum(["INFO", "WARNING", "CRITICAL"]).optional() }).parse(req.query);
  const businessId = bid(req);
  const where: Prisma.AlertWhereInput = { businessId };
  if (q.unread) where.readAt = null;
  if (q.type) where.type = q.type;
  if (q.severity) where.severity = q.severity;
  const [items, total, unread] = await Promise.all([
    prisma.alert.findMany({ where, orderBy: { createdAt: "desc" }, ...paging(q) }),
    prisma.alert.count({ where }),
    prisma.alert.count({ where: { businessId, readAt: null } })
  ]);
  res.json({ items, total, unread, page: q.page, pageSize: q.pageSize });
});

alertsRouter.post("/read-all", async (req, res) => {
  const r = await prisma.alert.updateMany({ where: { businessId: bid(req), readAt: null }, data: { readAt: new Date() } });
  res.json({ updated: r.count });
});

alertsRouter.post("/:id/read", async (req, res) => {
  const a = await prisma.alert.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!a) throw notFound("Alert");
  res.json(await prisma.alert.update({ where: { id: a.id }, data: { readAt: a.readAt ?? new Date() } }));
});

// ---------------- SMS ----------------
export const smsRouter = Router();
smsRouter.use(requireRole("OWNER", "MANAGER"));

smsRouter.get("/logs", async (req, res) => {
  const q = pageQuery.extend({ customerId: z.string().optional() }).parse(req.query);
  const where: Prisma.SmsLogWhereInput = { businessId: bid(req) };
  if (q.customerId) where.customerId = q.customerId;
  const [items, total] = await Promise.all([
    prisma.smsLog.findMany({ where, orderBy: { createdAt: "desc" }, ...paging(q) }),
    prisma.smsLog.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

smsRouter.post("/due-reminder/:customerId", async (req, res) => {
  const businessId = bid(req);
  const c = await prisma.customer.findFirst({ where: { id: String(req.params.customerId), businessId } });
  if (!c) throw notFound("Customer");
  res.status(201).json(await remindCustomer(businessId, c.id));
});
