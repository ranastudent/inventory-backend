// Purchase orders: DRAFT → APPROVED (owner) → SENT (to supplier) → PARTIAL / RECEIVED.
// Receiving creates a normal purchase (stock, cost price, supplier due, cashbook) linked to the order.
import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zDate, zId, zMoney, zOptText, zPaymentMethod, zQty } from "../lib/validate";
import { loadProducts, resolveWarehouse } from "../services/stock";
import { nextNumber } from "../lib/sequence";
import { dec, money, sum } from "../lib/decimal";
import { requireFeature } from "../services/plans";
import { reorderSuggestions } from "../services/reorder";
import { createPurchase } from "./purchases";
import { invoicePdf } from "../services/exporters";
import { normalizeBdPhone } from "../lib/sms";

export const purchaseOrdersRouter = Router();
purchaseOrdersRouter.use(requireRole("OWNER", "MANAGER"));
purchaseOrdersRouter.use(requireFeature("purchaseOrders"));

const itemSchema = z.object({ productId: zId, quantity: zQty(), unitCost: zMoney().optional() });
const createSchema = z.object({
  supplierId: zId.optional().nullable(),
  warehouseId: zId.optional().nullable(),
  expectedDate: zDate.optional().nullable(),
  note: zOptText(500),
  items: z.array(itemSchema).min(1).max(500)
});
const updateSchema = createSchema.partial();

type Tx = Prisma.TransactionClient;

async function buildItems(tx: Tx, businessId: string, items: z.infer<typeof itemSchema>[]) {
  const products = await loadProducts(tx, businessId, items.map((i) => i.productId));
  const seen = new Set<string>();
  return items.map((i) => {
    if (seen.has(i.productId)) throw badRequest("Each product can appear only once in a purchase order");
    seen.add(i.productId);
    return { productId: i.productId, quantity: i.quantity, unitCost: i.unitCost ?? products.get(i.productId)!.costPrice };
  });
}

async function assertSupplier(tx: Tx, businessId: string, supplierId?: string | null) {
  if (!supplierId) return;
  const s = await tx.supplier.findFirst({ where: { id: supplierId, businessId } });
  if (!s) throw badRequest("Supplier not found");
}

const subtotalOf = (items: { quantity: Prisma.Decimal; unitCost: Prisma.Decimal }[]) => money(sum(items.map((i) => i.quantity.mul(i.unitCost))));

async function createPo(tx: Tx, req: import("express").Request, data: z.infer<typeof createSchema>) {
  const businessId = bid(req);
  await assertSupplier(tx, businessId, data.supplierId);
  const warehouseId = await resolveWarehouse(tx, businessId, data.warehouseId);
  const items = await buildItems(tx, businessId, data.items);
  const poNo = await nextNumber(tx, businessId, "PO");
  const po = await tx.purchaseOrder.create({
    data: {
      businessId,
      poNo,
      supplierId: data.supplierId ?? null,
      warehouseId,
      expectedDate: data.expectedDate ?? null,
      note: data.note ?? null,
      subtotal: subtotalOf(items),
      userId: req.user!.id,
      items: { create: items }
    }
  });
  await logActivity(tx, req, "create", "purchase_order", po.id, { poNo, items: items.length });
  return po;
}

async function detail(businessId: string, id: string) {
  const po = await prisma.purchaseOrder.findFirst({ where: { id, businessId }, include: { items: true } });
  if (!po) throw notFound("Purchase order");
  const [products, supplier, purchases] = await Promise.all([
    prisma.product.findMany({ where: { id: { in: po.items.map((i) => i.productId) } }, select: { id: true, name: true, sku: true, unit: true, stock: true } }),
    po.supplierId ? prisma.supplier.findUnique({ where: { id: po.supplierId }, select: { id: true, name: true, phone: true, email: true } }) : null,
    prisma.purchase.findMany({ where: { businessId, purchaseOrderId: po.id }, select: { id: true, invoiceNo: true, date: true, total: true, due: true }, orderBy: { date: "asc" } })
  ]);
  const byId = new Map(products.map((p) => [p.id, p]));
  return {
    ...po,
    supplier,
    purchases,
    items: po.items.map((i) => ({
      ...i,
      product: byId.get(i.productId) ?? null,
      remainingQty: max0(i.quantity.sub(i.receivedQty)),
      lineTotal: money(i.quantity.mul(i.unitCost))
    }))
  };
}
const max0 = (d: Prisma.Decimal) => (d.isNegative() ? dec(0) : d);

const listQuery = pageQuery.extend({
  status: z.enum(["DRAFT", "APPROVED", "SENT", "PARTIAL", "RECEIVED", "CANCELLED"]).optional(),
  supplierId: z.string().optional()
});

purchaseOrdersRouter.get("/", async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.PurchaseOrderWhereInput = { businessId: bid(req) };
  if (q.status) where.status = q.status;
  if (q.supplierId) where.supplierId = q.supplierId;
  const [items, total] = await Promise.all([
    prisma.purchaseOrder.findMany({ where, orderBy: { createdAt: "desc" }, include: { _count: { select: { items: true } } }, ...paging(q) }),
    prisma.purchaseOrder.count({ where })
  ]);
  const supplierIds = [...new Set(items.map((i) => i.supplierId).filter((x): x is string => !!x))];
  const suppliers = await prisma.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, name: true } });
  const sById = new Map(suppliers.map((s) => [s.id, s]));
  res.json({ items: items.map((po) => ({ ...po, supplier: po.supplierId ? (sById.get(po.supplierId) ?? null) : null })), total, page: q.page, pageSize: q.pageSize });
});

purchaseOrdersRouter.get("/:id", async (req, res) => {
  res.json(await detail(bid(req), String(req.params.id)));
});

purchaseOrdersRouter.post("/", async (req, res) => {
  const data = createSchema.parse(req.body);
  const po = await withTx((tx) => createPo(tx, req, data));
  res.status(201).json(await detail(po.businessId, po.id));
});

// Turns reorder suggestions into draft orders, one per supplier
const fromReorderSchema = z.object({
  days: z.coerce.number().int().min(7).max(365).optional(),
  coverDays: z.coerce.number().int().min(1).max(120).optional(),
  supplierId: zId.optional(),
  productIds: z.array(zId).max(500).optional()
});
purchaseOrdersRouter.post("/from-reorder", async (req, res) => {
  const opts = fromReorderSchema.parse(req.body ?? {});
  const businessId = bid(req);
  const r = await reorderSuggestions(businessId, opts);
  const only = opts.productIds ? new Set(opts.productIds) : null;
  const groups = r.drafts
    .filter((g) => !opts.supplierId || g.supplierId === opts.supplierId)
    .map((g) => ({ ...g, lines: g.lines.filter((l) => !only || only.has(l.productId)) }))
    .filter((g) => g.lines.length);
  if (!groups.length) throw badRequest("Nothing needs reordering right now");
  const created = await withTx(async (tx) => {
    const out = [];
    for (const g of groups) {
      out.push(
        await createPo(tx, req, {
          supplierId: g.supplierId,
          note: "Created from reorder suggestions",
          items: g.lines.map((l) => ({ productId: l.productId, quantity: dec(l.quantity), unitCost: l.unitCost }))
        })
      );
    }
    return out;
  });
  res.status(201).json({ created: await Promise.all(created.map((po) => detail(businessId, po.id))) });
});

async function load(businessId: string, id: string) {
  const po = await prisma.purchaseOrder.findFirst({ where: { id, businessId }, include: { items: true } });
  if (!po) throw notFound("Purchase order");
  return po;
}

purchaseOrdersRouter.put("/:id", async (req, res) => {
  const data = updateSchema.parse(req.body);
  const businessId = bid(req);
  const po = await load(businessId, String(req.params.id));
  if (po.status !== "DRAFT") throw badRequest("Only a draft purchase order can be edited");
  await withTx(async (tx) => {
    await assertSupplier(tx, businessId, data.supplierId);
    const patch: Prisma.PurchaseOrderUpdateInput = {
      supplierId: data.supplierId,
      expectedDate: data.expectedDate,
      note: data.note
    };
    if (data.warehouseId !== undefined) patch.warehouseId = await resolveWarehouse(tx, businessId, data.warehouseId);
    if (data.items) {
      const items = await buildItems(tx, businessId, data.items);
      await tx.purchaseOrderItem.deleteMany({ where: { purchaseOrderId: po.id } });
      await tx.purchaseOrderItem.createMany({ data: items.map((i) => ({ ...i, purchaseOrderId: po.id })) });
      patch.subtotal = subtotalOf(items);
    }
    await tx.purchaseOrder.update({ where: { id: po.id }, data: patch });
  });
  res.json(await detail(businessId, po.id));
});

purchaseOrdersRouter.delete("/:id", async (req, res) => {
  const po = await load(bid(req), String(req.params.id));
  if (po.status !== "DRAFT") throw badRequest("Only a draft can be deleted; cancel it instead");
  await prisma.purchaseOrder.delete({ where: { id: po.id } });
  res.status(204).end();
});

purchaseOrdersRouter.post("/:id/approve", requireRole("OWNER"), async (req, res) => {
  const businessId = bid(req);
  const po = await load(businessId, String(req.params.id));
  if (po.status !== "DRAFT") throw badRequest(`A ${po.status} purchase order cannot be approved`);
  await withTx(async (tx) => {
    await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: "APPROVED", approvedById: req.user!.id, approvedAt: new Date() } });
    await logActivity(tx, req, "approve", "purchase_order", po.id, { poNo: po.poNo });
  });
  res.json(await detail(businessId, po.id));
});

async function poPdf(businessId: string, id: string) {
  const d = await detail(businessId, id);
  const business = await prisma.business.findUniqueOrThrow({ where: { id: businessId } });
  const supplier = d.supplierId ? await prisma.supplier.findUnique({ where: { id: d.supplierId } }) : null;
  return {
    d,
    pdf: await invoicePdf({
      kind: "PURCHASE ORDER",
      number: d.poNo,
      date: d.orderDate,
      business,
      party: supplier ? { label: "Supplier", name: supplier.name, phone: supplier.phone, address: supplier.address } : null,
      items: d.items.map((i) => ({ name: i.product?.name ?? "?", quantity: String(i.quantity), unit: i.product?.unit ?? "", price: String(i.unitCost), total: String(i.lineTotal) })),
      totals: [["Total", `Tk ${d.subtotal}`], ...(d.expectedDate ? ([["Expected", d.expectedDate.toISOString().slice(0, 10)]] as [string, string][]) : [])],
      note: d.note
    })
  };
}

purchaseOrdersRouter.get("/:id/pdf", async (req, res) => {
  const { d, pdf } = await poPdf(bid(req), String(req.params.id));
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${d.poNo}.pdf"`);
  res.send(pdf);
});

// Marks the order as sent and returns a ready-made WhatsApp message for the supplier
purchaseOrdersRouter.post("/:id/send", async (req, res) => {
  const businessId = bid(req);
  const po = await load(businessId, String(req.params.id));
  if (!["APPROVED", "SENT"].includes(po.status)) throw badRequest("Approve the purchase order before sending it");
  if (po.status === "APPROVED") {
    await withTx(async (tx) => {
      await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: "SENT", sentAt: new Date() } });
      await logActivity(tx, req, "send", "purchase_order", po.id, { poNo: po.poNo });
    });
  }
  const d = await detail(businessId, po.id);
  const business = await prisma.business.findUniqueOrThrow({ where: { id: businessId }, select: { name: true } });
  const lines = d.items.map((i) => `- ${i.product?.name ?? "?"}: ${i.quantity} ${i.product?.unit ?? ""}`).join("\n");
  const message = `${business.name}\nPurchase order ${d.poNo}\n${lines}\nTotal: ৳${d.subtotal}${d.expectedDate ? `\nPlease deliver by ${d.expectedDate.toISOString().slice(0, 10)}` : ""}`;
  const phone = normalizeBdPhone(d.supplier?.phone);
  res.json({
    purchaseOrder: d,
    message,
    whatsappUrl: `https://wa.me/${phone ?? ""}?text=${encodeURIComponent(message)}`,
    mailto: d.supplier?.email ? `mailto:${d.supplier.email}?subject=${encodeURIComponent(`Purchase order ${d.poNo}`)}&body=${encodeURIComponent(message)}` : null
  });
});

const receiveSchema = z.object({
  items: z
    .array(
      z.object({
        productId: zId,
        quantity: zQty(),
        unitCost: zMoney().optional(),
        batchNo: z.string().trim().max(60).optional().nullable(),
        expiryDate: zDate.optional().nullable(),
        serials: z.array(z.string().trim().min(1).max(80)).max(1000).optional()
      })
    )
    .min(1)
    .max(500)
    .optional(),
  date: zDate.optional(),
  discount: zMoney().optional(),
  paid: zMoney().optional(),
  method: zPaymentMethod.optional(),
  note: zOptText(500)
});

// Receives goods (all remaining when items is omitted). Creates a purchase and updates received quantities.
purchaseOrdersRouter.post("/:id/receive", async (req, res) => {
  const data = receiveSchema.parse(req.body ?? {});
  const businessId = bid(req);
  const result = await withTx(async (tx) => {
    const po = await tx.purchaseOrder.findFirst({ where: { id: String(req.params.id), businessId }, include: { items: true } });
    if (!po) throw notFound("Purchase order");
    if (!["APPROVED", "SENT", "PARTIAL"].includes(po.status)) throw badRequest(`A ${po.status} purchase order cannot be received`);
    // Lock the order row so two receipts cannot over-receive
    await tx.$executeRaw`SELECT 1 FROM "PurchaseOrder" WHERE "id" = ${po.id} FOR UPDATE`;
    const byProduct = new Map(po.items.map((i) => [i.productId, i]));
    const lines =
      data.items ??
      po.items
        .filter((i) => i.quantity.greaterThan(i.receivedQty))
        .map((i) => ({ productId: i.productId, quantity: i.quantity.sub(i.receivedQty), unitCost: undefined, batchNo: null, expiryDate: null, serials: undefined }));
    if (!lines.length) throw badRequest("Everything on this order has already been received");
    for (const l of lines) {
      const item = byProduct.get(l.productId);
      if (!item) throw badRequest("A received product is not on this purchase order");
      const remaining = item.quantity.sub(item.receivedQty);
      if (l.quantity.greaterThan(remaining)) throw badRequest(`Only ${remaining} more can be received for one of the products`);
    }
    const purchase = await createPurchase(
      tx,
      req,
      {
        supplierId: po.supplierId,
        warehouseId: po.warehouseId,
        date: data.date,
        items: lines.map((l) => ({ ...l, unitCost: l.unitCost ?? byProduct.get(l.productId)!.unitCost })),
        discount: data.discount,
        paid: data.paid,
        method: data.method,
        note: data.note ?? `Received against ${po.poNo}`
      },
      { purchaseOrderId: po.id }
    );
    for (const l of lines) {
      await tx.purchaseOrderItem.update({ where: { id: byProduct.get(l.productId)!.id }, data: { receivedQty: { increment: l.quantity } } });
    }
    const after = await tx.purchaseOrderItem.findMany({ where: { purchaseOrderId: po.id } });
    const done = after.every((i) => i.receivedQty.greaterThanOrEqualTo(i.quantity));
    await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: done ? "RECEIVED" : "PARTIAL" } });
    await logActivity(tx, req, "receive", "purchase_order", po.id, { poNo: po.poNo, purchase: purchase.invoiceNo, complete: done });
    return { poId: po.id, purchase };
  });
  res.status(201).json({ purchaseOrder: await detail(businessId, result.poId), purchase: result.purchase });
});

purchaseOrdersRouter.post("/:id/cancel", async (req, res) => {
  const businessId = bid(req);
  const po = await load(businessId, String(req.params.id));
  if (po.status === "RECEIVED" || po.status === "CANCELLED") throw badRequest(`A ${po.status} purchase order cannot be cancelled`);
  await withTx(async (tx) => {
    await tx.purchaseOrder.update({ where: { id: po.id }, data: { status: "CANCELLED" } });
    await logActivity(tx, req, "cancel", "purchase_order", po.id, { poNo: po.poNo });
  });
  res.json(await detail(businessId, po.id));
});

