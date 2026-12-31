import { Router, type Request } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zDate, zId, zMoney, zOptText, zPaymentMethod, zQty } from "../lib/validate";
import { loadProducts, moveStock, resolveWarehouse } from "../services/stock";
import { receiveTracked } from "../services/tracking";
import { detectAnomalies } from "../services/anomalies";
import { nextNumber } from "../lib/sequence";
import { money, sum } from "../lib/decimal";
import { parseRange } from "../lib/time";
import { recordCash } from "../services/cashbook";
import { emitEvent } from "../services/webhooks";

export const purchasesRouter = Router();
purchasesRouter.use(requireRole("OWNER", "MANAGER"));

export const purchaseCreateSchema = z.object({
  supplierId: zId.optional().nullable(),
  warehouseId: zId.optional().nullable(),
  date: zDate.optional(),
  items: z
    .array(
      z.object({
        productId: zId,
        quantity: zQty(),
        unitCost: zMoney(),
        batchNo: z.string().trim().max(60).optional().nullable(),
        expiryDate: zDate.optional().nullable(),
        serials: z.array(z.string().trim().min(1).max(80)).max(1000).optional()
      })
    )
    .min(1)
    .max(500),
  discount: zMoney().optional(),
  paid: zMoney().optional(),
  method: zPaymentMethod.optional(),
  note: zOptText(500)
});

const listQuery = pageQuery.extend({
  from: z.string().optional(),
  to: z.string().optional(),
  supplierId: z.string().optional()
});

purchasesRouter.get("/", async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.PurchaseWhereInput = { businessId: bid(req) };
  if (q.from || q.to) {
    const r = parseRange(q.from, q.to, 3650);
    where.date = { gte: r.from, lt: r.to };
  }
  if (q.supplierId) where.supplierId = q.supplierId;
  const [items, total] = await Promise.all([
    prisma.purchase.findMany({
      where,
      orderBy: { date: "desc" },
      include: { supplier: { select: { id: true, name: true } }, _count: { select: { items: true } } },
      ...paging(q)
    }),
    prisma.purchase.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

purchasesRouter.get("/:id", async (req, res) => {
  const p = await prisma.purchase.findFirst({
    where: { id: String(req.params.id), businessId: bid(req) },
    include: {
      supplier: true,
      items: {
        include: {
          product: { select: { id: true, name: true, sku: true, unit: true } },
          batches: { select: { id: true, batchNo: true, expiryDate: true, quantity: true } },
          serials: { select: { serial: true, status: true } }
        }
      }
    }
  });
  if (!p) throw notFound("Purchase");
  res.json(p);
});

purchasesRouter.post("/", async (req, res) => {
  const data = purchaseCreateSchema.parse(req.body);
  const purchase = await withTx((tx) => createPurchase(tx, req, data));
  res.status(201).json(purchase);
});

export type PurchaseInput = z.infer<typeof purchaseCreateSchema>;

/** Creates a purchase inside a transaction: stock, batches/serials, cost price, supplier due, cashbook. */
export async function createPurchase(tx: Prisma.TransactionClient, req: Request, data: PurchaseInput, extra: { purchaseOrderId?: string } = {}) {
  const businessId = bid(req);
    if (data.supplierId) {
      const s = await tx.supplier.findFirst({ where: { id: data.supplierId, businessId } });
      if (!s) throw badRequest("Supplier not found");
    }
    const products = await loadProducts(tx, businessId, data.items.map((i) => i.productId));
    const warehouseId = await resolveWarehouse(tx, businessId, data.warehouseId);

    const lines = data.items.map((i) => ({ ...i, total: money(i.quantity.mul(i.unitCost)) }));
    const subtotal = money(sum(lines.map((l) => l.total)));
    const discount = money(data.discount ?? 0);
    if (discount.greaterThan(subtotal)) throw badRequest("Discount cannot exceed the subtotal");
    const total = subtotal.sub(discount);
    const paid = money(data.paid ?? total);
    if (paid.greaterThan(total)) throw badRequest("Paid amount cannot exceed the total");
    const due = total.sub(paid);
    if (due.greaterThan(0) && !data.supplierId) throw badRequest("A supplier is required when the purchase is not fully paid");

    const invoiceNo = await nextNumber(tx, businessId, "PUR");
    const created = await tx.purchase.create({
      data: {
        businessId,
        invoiceNo,
        supplierId: data.supplierId ?? null,
        warehouseId,
        date: data.date ?? new Date(),
        subtotal,
        discount,
        total,
        paid,
        due,
        paymentMethod: data.method ?? (paid.isZero() ? "DUE" : "CASH"),
        purchaseOrderId: extra.purchaseOrderId ?? null,
        note: data.note ?? null,
        userId: req.user!.id
      }
    });
    await recordCash(tx, { businessId, method: data.method ?? "CASH", amount: paid, direction: "OUT", refType: "PURCHASE", refId: created.id, note: invoiceNo, userId: req.user!.id });

    for (const l of lines) {
      const item = await tx.purchaseItem.create({
        data: { purchaseId: created.id, productId: l.productId, quantity: l.quantity, unitCost: l.unitCost, total: l.total }
      });
      const { batchId } = await receiveTracked(tx, {
        businessId,
        product: products.get(l.productId)!,
        quantity: l.quantity,
        warehouseId,
        purchaseItemId: item.id,
        batchNo: l.batchNo,
        expiryDate: l.expiryDate,
        unitCost: l.unitCost,
        serials: l.serials,
        defaultBatchNo: invoiceNo
      });
      await moveStock(tx, {
        businessId,
        productId: l.productId,
        delta: l.quantity,
        type: "PURCHASE",
        unitCost: l.unitCost,
        refType: "PURCHASE",
        refId: created.id,
        userId: req.user!.id,
        warehouseId,
        batchId
      });
      // Latest purchase cost becomes the product's cost price
      await tx.product.update({ where: { id: l.productId }, data: { costPrice: l.unitCost } });
    }
    await detectAnomalies(tx, req, { kind: "purchase", entityId: created.id, label: invoiceNo });

    if (due.greaterThan(0)) {
      await tx.supplier.update({ where: { id: data.supplierId! }, data: { balanceDue: { increment: due } } });
    }
    await logActivity(tx, req, "create", "purchase", created.id, { invoiceNo, total: total.toString(), due: due.toString() });
    await emitEvent(tx, businessId, "purchase.created", { id: created.id, invoiceNo, supplierId: data.supplierId ?? null, date: created.date, total, paid, due, items: lines.map((l) => ({ productId: l.productId, quantity: l.quantity })) });
    return tx.purchase.findUniqueOrThrow({
      where: { id: created.id },
      include: { supplier: true, items: { include: { product: { select: { id: true, name: true, sku: true, unit: true } } } } }
    });
}
