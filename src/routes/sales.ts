import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError, badRequest, notFound } from "../lib/errors";
import { bid } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zId, zMoney, zOptText, zPaymentMethod, zQty } from "../lib/validate";
import { loadProducts, moveStock, resolveWarehouse } from "../services/stock";
import { allocateBatches, issueSerials } from "../services/tracking";
import { nextNumber } from "../lib/sequence";
import { dec, money, sum } from "../lib/decimal";
import { parseRange } from "../lib/time";
import { detectAnomalies } from "../services/anomalies";
import { assertWithinLimit } from "../services/plans";
import { recordCash } from "../services/cashbook";
import { checkCoupon, customerPriceResolver, pointsEarnedFor, redemptionValue, useCoupon } from "../services/pricing";
import { assertFeature, hasFeature } from "../services/plans";
import { emitEvent } from "../services/webhooks";

export const salesRouter = Router();

export const saleCreateSchema = z.object({
  customerId: zId.optional().nullable(),
  warehouseId: zId.optional().nullable(),
  items: z
    .array(
      z.object({
        productId: zId,
        quantity: zQty(),
        unitPrice: zMoney().optional(),
        batchId: zId.optional().nullable(),
        serials: z.array(z.string().trim().min(1).max(80)).max(1000).optional()
      })
    )
    .min(1)
    .max(500),
  discount: zMoney().optional(),
  couponCode: z.string().trim().min(1).max(40).optional(),
  prescriptionId: zId.optional().nullable(),
  redeemPoints: z.number().int().min(1).optional(),
  vat: zMoney().optional(),
  paid: zMoney().optional(),
  paymentMethod: zPaymentMethod.optional(),
  note: zOptText(500)
});
export type SaleInput = z.infer<typeof saleCreateSchema>;

const listQuery = pageQuery.extend({
  from: z.string().optional(),
  to: z.string().optional(),
  customerId: z.string().optional(),
  q: z.string().trim().max(60).optional()
});

const saleInclude = {
  customer: true,
  items: {
    include: {
      product: { select: { id: true, name: true, sku: true, unit: true, barcode: true } },
      batches: { include: { batch: { select: { id: true, batchNo: true, expiryDate: true } } } },
      serials: { select: { serial: true } }
    }
  }
} satisfies Prisma.SaleInclude;

salesRouter.get("/", async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.SaleWhereInput = { businessId: bid(req) };
  if (q.from || q.to) {
    const r = parseRange(q.from, q.to, 3650);
    where.date = { gte: r.from, lt: r.to };
  }
  if (q.customerId) where.customerId = q.customerId;
  if (q.q) where.invoiceNo = { contains: q.q, mode: "insensitive" };
  const [items, total] = await Promise.all([
    prisma.sale.findMany({
      where,
      orderBy: { date: "desc" },
      include: { customer: { select: { id: true, name: true, phone: true } }, _count: { select: { items: true } } },
      ...paging(q)
    }),
    prisma.sale.count({ where })
  ]);
  res.json({
    items: items.map((s) => ({ ...s, profit: s.total.sub(s.vat).sub(s.costTotal) })),
    total,
    page: q.page,
    pageSize: q.pageSize
  });
});

salesRouter.get("/:id", async (req, res) => {
  const businessId = bid(req);
  const s = await prisma.sale.findFirst({ where: { id: String(req.params.id), businessId }, include: saleInclude });
  if (!s) throw notFound("Sale");
  const business = await prisma.business.findUniqueOrThrow({ where: { id: businessId } });
  res.json({ ...s, profit: s.total.sub(s.vat).sub(s.costTotal), business });
});

/** Creates a sale inside an existing transaction. Shared with POS-like flows (voice, chatbot orders). */
export async function createSale(tx: Prisma.TransactionClient, businessId: string, userId: string, data: SaleInput) {
  await assertWithinLimit(tx, businessId, "salesPerMonth");
  let customer = null;
  if (data.customerId) {
    customer = await tx.customer.findFirst({ where: { id: data.customerId, businessId } });
    if (!customer) throw badRequest("Customer not found");
  }
  const products = await loadProducts(tx, businessId, data.items.map((i) => i.productId));
  // Pharmacy: prescription-only medicines need a prescription on file
  const rxItems = [...products.values()].filter((p) => p.rxRequired);
  let prescriptionId: string | null = null;
  if (data.prescriptionId || rxItems.length) {
    const biz = await tx.business.findUniqueOrThrow({ where: { id: businessId }, select: { businessType: true, rxEnforce: true } });
    if (data.prescriptionId) {
      const rx = await tx.prescription.findFirst({ where: { id: data.prescriptionId, businessId } });
      if (!rx) throw badRequest("Prescription not found");
      prescriptionId = rx.id;
    } else if (biz.businessType === "PHARMACY" && biz.rxEnforce) {
      throw badRequest(`A prescription is required for: ${rxItems.map((p) => p.name).join(", ")}`, { rxRequired: rxItems.map((p) => p.id) });
    }
  }
  const listPrice = await customerPriceResolver(tx, businessId, customer, data.items.map((i) => i.productId));

  const lines = data.items.map((i) => {
    const p = products.get(i.productId)!;
    const unitPrice = i.unitPrice ?? listPrice?.(p.id, i.quantity) ?? p.salePrice;
    return {
      productId: p.id,
      quantity: i.quantity,
      unitPrice,
      unitCost: p.costPrice,
      total: money(i.quantity.mul(unitPrice)),
      batchId: i.batchId ?? null,
      serials: i.serials
    };
  });
  const subtotal = money(sum(lines.map((l) => l.total)));
  const manualDiscount = money(data.discount ?? 0);
  if (manualDiscount.greaterThan(subtotal)) throw badRequest("Discount cannot exceed the subtotal");
  let couponDiscount = dec(0);
  let couponId: string | null = null;
  let couponCode: string | null = null;
  if (data.couponCode) {
    await assertFeature(tx, businessId, "loyalty");
    const c = await checkCoupon(tx, businessId, data.couponCode, subtotal.sub(manualDiscount));
    couponDiscount = c.discount;
    couponId = c.coupon.id;
    couponCode = c.coupon.code;
  }
  const loyalty = await tx.business.findUniqueOrThrow({
    where: { id: businessId },
    select: { loyaltyEnabled: true, loyaltyEarnPer: true, loyaltyPointValue: true, loyaltyMinRedeem: true }
  });
  let pointsDiscount = dec(0);
  if (data.redeemPoints) {
    await assertFeature(tx, businessId, "loyalty");
    if (!customer) throw badRequest("Points can only be redeemed for a customer");
    pointsDiscount = redemptionValue(loyalty, data.redeemPoints, customer.loyaltyPoints, subtotal.sub(manualDiscount).sub(couponDiscount));
  }
  const discount = money(manualDiscount.add(couponDiscount).add(pointsDiscount));
  let vat: Prisma.Decimal;
  if (data.vat !== undefined) vat = money(data.vat);
  else {
    // Default VAT from business settings, applied after discount
    const business = await tx.business.findUniqueOrThrow({ where: { id: businessId }, select: { vatPercent: true } });
    vat = money(subtotal.sub(discount).mul(business.vatPercent).div(100));
  }
  const total = subtotal.sub(discount).add(vat);
  const tendered = money(data.paid ?? total);
  const paid = tendered.greaterThan(total) ? total : tendered;
  const change = tendered.sub(paid);
  const due = total.sub(paid);
  const costTotal = money(sum(lines.map((l) => l.quantity.mul(l.unitCost))));

  if (due.greaterThan(0)) {
    if (!customer) throw badRequest("A customer is required for a sale with due (baki)");
    if (customer.creditLimit !== null) {
      const after = dec(customer.balanceDue).add(due);
      if (after.greaterThan(customer.creditLimit)) {
        throw badRequest(
          `Credit limit exceeded for ${customer.name}: limit ${customer.creditLimit}, current due ${customer.balanceDue}, this sale adds ${due}`,
          { creditLimit: customer.creditLimit.toString(), balanceDue: customer.balanceDue.toString(), saleDue: due.toString() }
        );
      }
    }
  }

  const warehouseId = await resolveWarehouse(tx, businessId, data.warehouseId);
  const invoiceNo = await nextNumber(tx, businessId, "INV");
  const sale = await tx.sale.create({
    data: {
      businessId,
      invoiceNo,
      customerId: customer?.id ?? null,
      warehouseId,
      subtotal,
      discount,
      vat,
      total,
      paid,
      due,
      costTotal,
      paymentMethod: data.paymentMethod ?? (paid.isZero() ? "DUE" : "CASH"),
      note: data.note ?? null,
      userId,
      couponCode,
      prescriptionId,
      couponDiscount,
      pointsRedeemed: data.redeemPoints ?? 0,
      pointsDiscount
    }
  });
  if (couponId) await useCoupon(tx, couponId);
  await recordCash(tx, {
    businessId,
    method: data.paymentMethod && data.paymentMethod !== "DUE" ? data.paymentMethod : "CASH",
    amount: paid,
    direction: "IN",
    refType: "SALE",
    refId: sale.id,
    note: invoiceNo,
    userId
  });
  // Loyalty: redeem first, then earn on the amount after discounts (VAT excluded)
  if (customer && (data.redeemPoints || loyalty.loyaltyEnabled)) {
    const earned = (await hasFeature(tx, businessId, "loyalty")) ? pointsEarnedFor(loyalty, total.sub(vat)) : 0;
    const net = earned - (data.redeemPoints ?? 0);
    if (data.redeemPoints) {
      await tx.loyaltyTransaction.create({ data: { businessId, customerId: customer.id, saleId: sale.id, type: "REDEEM", points: -data.redeemPoints, note: invoiceNo } });
    }
    if (earned) {
      await tx.loyaltyTransaction.create({ data: { businessId, customerId: customer.id, saleId: sale.id, type: "EARN", points: earned, note: invoiceNo } });
      await tx.sale.update({ where: { id: sale.id }, data: { pointsEarned: earned } });
    }
    if (net) {
      const n = await tx.$executeRaw`UPDATE "Customer" SET "loyaltyPoints" = "loyaltyPoints" + ${net} WHERE "id" = ${customer.id} AND "loyaltyPoints" + ${net} >= 0`;
      if (n === 0) throw new HttpError(409, "The customer's points changed during the sale, please retry");
    }
  }

  for (const l of lines) {
    const product = products.get(l.productId)!;
    const item = await tx.saleItem.create({
      data: { saleId: sale.id, productId: l.productId, quantity: l.quantity, unitPrice: l.unitPrice, unitCost: l.unitCost, total: l.total }
    });
    // Stock check first (conditional decrement), then batch/serial bookkeeping
    await moveStock(tx, {
      businessId,
      productId: l.productId,
      delta: l.quantity.neg(),
      type: "SALE",
      unitCost: l.unitCost,
      refType: "SALE",
      refId: sale.id,
      userId,
      warehouseId,
      batchId: l.batchId
    });
    if (product.trackBatch || l.batchId) {
      const allocs = await allocateBatches(tx, { businessId, product, quantity: l.quantity, warehouseId, batchId: l.batchId, afterMove: true });
      if (allocs.length) {
        await tx.saleItemBatch.createMany({ data: allocs.map((a) => ({ saleItemId: item.id, batchId: a.batchId, quantity: a.quantity })) });
      }
    }
    await issueSerials(tx, { businessId, product, quantity: l.quantity, serials: l.serials, warehouseId, to: "SOLD", saleItemId: item.id });
  }
  if (due.greaterThan(0)) {
    await tx.customer.update({ where: { id: customer!.id }, data: { balanceDue: { increment: due } } });
  }
  const full = await tx.sale.findUniqueOrThrow({ where: { id: sale.id }, include: saleInclude });
  await emitEvent(tx, businessId, "sale.created", {
    id: full.id,
    invoiceNo: full.invoiceNo,
    date: full.date,
    customer: full.customer ? { id: full.customer.id, name: full.customer.name, phone: full.customer.phone } : null,
    items: full.items.map((i) => ({ productId: i.productId, name: products.get(i.productId)?.name, quantity: i.quantity, unitPrice: i.unitPrice, total: i.total })),
    subtotal: full.subtotal,
    discount: full.discount,
    vat: full.vat,
    total: full.total,
    paid: full.paid,
    due: full.due,
    paymentMethod: full.paymentMethod
  });
  // Products that crossed their reorder level with this sale
  for (const l of lines) {
    const p = products.get(l.productId)!;
    const after = await tx.product.findUniqueOrThrow({ where: { id: p.id }, select: { stock: true, reorderLevel: true, name: true, sku: true } });
    if (after.reorderLevel.greaterThan(0) && after.stock.lessThanOrEqualTo(after.reorderLevel) && after.stock.add(l.quantity).greaterThan(after.reorderLevel)) {
      await emitEvent(tx, businessId, "stock.low", { productId: p.id, name: after.name, sku: after.sku, stock: after.stock, reorderLevel: after.reorderLevel });
    }
  }
  return { ...full, profit: full.total.sub(full.vat).sub(full.costTotal), change };
}

salesRouter.post("/", async (req, res) => {
  const data = saleCreateSchema.parse(req.body);
  const businessId = bid(req);
  const sale = await withTx(async (tx) => {
    const s = await createSale(tx, businessId, req.user!.id, data);
    await detectAnomalies(tx, req, { kind: "sale", entityId: s.id, label: s.invoiceNo, lines: s.items.map((i) => ({ name: i.product.name, unitPrice: i.unitPrice, unitCost: i.unitCost, quantity: i.quantity })) });
    await logActivity(tx, req, "create", "sale", s.id, { invoiceNo: s.invoiceNo, total: s.total.toString(), due: s.due.toString() });
    return s;
  });
  res.status(201).json(sale);
});
