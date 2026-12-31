import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zId, zOptText, zPaymentMethod, zQty } from "../lib/validate";
import { loadProducts, moveStock, resolveWarehouse } from "../services/stock";
import { allocateBatches, issueSerials, restoreSaleBatches, returnSerials } from "../services/tracking";
import { nextNumber } from "../lib/sequence";
import { dec, minDec, money, qty, sum } from "../lib/decimal";
import { parseRange } from "../lib/time";
import { recordCash } from "../services/cashbook";
import { emitEvent } from "../services/webhooks";

const itemsSchema = z
  .array(
    z
      .object({
        saleItemId: zId.optional(),
        purchaseItemId: zId.optional(),
        productId: zId.optional(),
        quantity: zQty(),
        serials: z.array(z.string().trim().min(1).max(80)).max(1000).optional()
      })
      .refine((i) => i.saleItemId || i.purchaseItemId || i.productId, "Each item needs saleItemId/purchaseItemId or productId")
  )
  .min(1)
  .max(500);

const listQuery = pageQuery.extend({ from: z.string().optional(), to: z.string().optional() });

function dateWhere(q: { from?: string; to?: string }) {
  if (!q.from && !q.to) return undefined;
  const r = parseRange(q.from, q.to, 3650);
  return { gte: r.from, lt: r.to };
}

// ---------------- Sale returns ----------------
export const saleReturnsRouter = Router();

const saleReturnSchema = z.object({
  saleId: zId,
  items: itemsSchema,
  refundMethod: zPaymentMethod.exclude(["DUE"]).optional(),
  note: zOptText(300)
});

const saleReturnInclude = {
  sale: { select: { id: true, invoiceNo: true, date: true } },
  customer: { select: { id: true, name: true, phone: true } },
  items: { include: { product: { select: { id: true, name: true, sku: true, unit: true } } } }
} satisfies Prisma.SaleReturnInclude;

saleReturnsRouter.get("/", async (req, res) => {
  const q = listQuery.extend({ saleId: z.string().optional(), customerId: z.string().optional() }).parse(req.query);
  const where: Prisma.SaleReturnWhereInput = { businessId: bid(req), date: dateWhere(q) };
  if (q.saleId) where.saleId = q.saleId;
  if (q.customerId) where.customerId = q.customerId;
  const [items, total] = await Promise.all([
    prisma.saleReturn.findMany({ where, orderBy: { date: "desc" }, include: saleReturnInclude, ...paging(q) }),
    prisma.saleReturn.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

saleReturnsRouter.get("/:id", async (req, res) => {
  const r = await prisma.saleReturn.findFirst({ where: { id: String(req.params.id), businessId: bid(req) }, include: saleReturnInclude });
  if (!r) throw notFound("Sale return");
  res.json(r);
});

/** Already-returned quantity per line item */
async function returnedSoFar(tx: Prisma.TransactionClient, field: "saleItemId" | "purchaseItemId", ids: string[]) {
  const rows =
    field === "saleItemId"
      ? await tx.saleReturnItem.groupBy({ by: ["saleItemId"], where: { saleItemId: { in: ids } }, _sum: { quantity: true } })
      : await tx.purchaseReturnItem.groupBy({ by: ["purchaseItemId"], where: { purchaseItemId: { in: ids } }, _sum: { quantity: true } });
  return new Map(rows.map((r: any) => [r[field] as string, dec(r._sum.quantity)]));
}

/** Resolves requested return lines to original line items and checks returnable quantities. */
function resolveLines<L extends { id: string; productId: string; quantity: Prisma.Decimal }>(
  lines: L[],
  requested: z.infer<typeof itemsSchema>,
  idField: "saleItemId" | "purchaseItemId",
  returned: Map<string, Prisma.Decimal>
) {
  const wanted = new Map<string, Prisma.Decimal>();
  const serials = new Map<string, string[]>();
  for (const r of requested) {
    const line = r[idField] ? lines.find((l) => l.id === r[idField]) : lines.find((l) => l.productId === r.productId);
    if (!line) throw badRequest(`Item not found on the original invoice: ${r[idField] ?? r.productId}`);
    wanted.set(line.id, (wanted.get(line.id) ?? dec(0)).add(qty(r.quantity)));
    if (r.serials?.length) serials.set(line.id, [...(serials.get(line.id) ?? []), ...r.serials]);
  }
  const out: { line: L; quantity: Prisma.Decimal; serials: string[]; returnedBefore: Prisma.Decimal }[] = [];
  for (const [id, q] of wanted) {
    const line = lines.find((l) => l.id === id)!;
    const remaining = line.quantity.sub(returned.get(id) ?? 0);
    if (q.greaterThan(remaining)) {
      throw badRequest(`Cannot return ${q} of a line with only ${remaining} returnable`, { lineId: id, returnable: remaining.toString() });
    }
    out.push({ line, quantity: q, serials: serials.get(id) ?? [], returnedBefore: returned.get(id) ?? dec(0) });
  }
  return out;
}

saleReturnsRouter.post("/", async (req, res) => {
  const data = saleReturnSchema.parse(req.body);
  const businessId = bid(req);
  const result = await withTx(async (tx) => {
    const sale = await tx.sale.findFirst({ where: { id: data.saleId, businessId }, include: { items: true } });
    if (!sale) throw notFound("Sale");
    const returned = await returnedSoFar(tx, "saleItemId", sale.items.map((i) => i.id));
    const lines = resolveLines(sale.items, data.items, "saleItemId", returned);

    // Returned goods are valued at the price paid: their share of discount and VAT is included
    const gross = sum(lines.map((l) => l.quantity.mul(l.line.unitPrice)));
    const factor = sale.subtotal.isZero() ? dec(1) : sale.total.div(sale.subtotal);
    const amount = money(gross.mul(factor));
    const vatAmount = sale.total.isZero() ? dec(0) : money(amount.mul(sale.vat).div(sale.total));
    const costTotal = money(sum(lines.map((l) => l.quantity.mul(l.line.unitCost))));

    let dueAdjusted = dec(0);
    if (sale.customerId) {
      const customer = await tx.customer.findUniqueOrThrow({ where: { id: sale.customerId } });
      dueAdjusted = money(minDec(amount, customer.balanceDue.isNegative() ? dec(0) : customer.balanceDue));
      if (dueAdjusted.greaterThan(0)) {
        await tx.customer.update({ where: { id: customer.id }, data: { balanceDue: { decrement: dueAdjusted } } });
      }
    }
    const refunded = amount.sub(dueAdjusted);
    const returnNo = await nextNumber(tx, businessId, "SRET");
    const created = await tx.saleReturn.create({
      data: {
        businessId,
        returnNo,
        saleId: sale.id,
        customerId: sale.customerId,
        amount,
        vatAmount,
        costTotal,
        dueAdjusted,
        refunded,
        refundMethod: data.refundMethod ?? "CASH",
        note: data.note ?? null,
        userId: req.user!.id,
        items: {
          create: lines.map((l) => ({
            saleItemId: l.line.id,
            productId: l.line.productId,
            quantity: l.quantity,
            unitPrice: l.line.unitPrice,
            unitCost: l.line.unitCost,
            total: money(l.quantity.mul(l.line.unitPrice))
          }))
        }
      }
    });
    const warehouseId = await resolveWarehouse(tx, businessId, sale.warehouseId);
    const products = await loadProducts(tx, businessId, lines.map((l) => l.line.productId), true);
    for (const l of lines) {
      const product = products.get(l.line.productId)!;
      await returnSerials(tx, { businessId, product, quantity: l.quantity, serials: l.serials, saleItemId: l.line.id });
      if (l.serials.length) {
        await tx.productSerial.updateMany({ where: { businessId, serial: { in: l.serials } }, data: { warehouseId } });
      }
      await restoreSaleBatches(tx, l.line.id, l.returnedBefore, l.quantity);
      await moveStock(tx, {
        businessId,
        productId: l.line.productId,
        warehouseId,
        delta: l.quantity,
        type: "SALE_RETURN",
        unitCost: l.line.unitCost,
        refType: "SALE_RETURN",
        refId: created.id,
        note: `Return of ${sale.invoiceNo}`,
        userId: req.user!.id
      });
    }
    await recordCash(tx, { businessId, method: data.refundMethod ?? "CASH", amount: refunded, direction: "OUT", refType: "SALE_RETURN", refId: created.id, note: returnNo, userId: req.user!.id });
    // Take back the loyalty points earned on the returned part (never below zero)
    if (sale.customerId && sale.pointsEarned > 0 && sale.total.greaterThan(0)) {
      const share = Math.floor((sale.pointsEarned * Number(amount)) / Number(sale.total));
      const c = await tx.customer.findUniqueOrThrow({ where: { id: sale.customerId }, select: { loyaltyPoints: true } });
      const take = Math.min(share, c.loyaltyPoints);
      if (take > 0) {
        await tx.customer.update({ where: { id: sale.customerId }, data: { loyaltyPoints: { decrement: take } } });
        await tx.loyaltyTransaction.create({ data: { businessId, customerId: sale.customerId, saleId: sale.id, type: "RETURN", points: -take, note: returnNo } });
      }
    }
    await emitEvent(tx, businessId, "sale_return.created", { id: created.id, returnNo, saleId: sale.id, invoiceNo: sale.invoiceNo, amount, refunded, dueAdjusted, date: created.date });
    await logActivity(tx, req, "create", "sale_return", created.id, { returnNo, invoiceNo: sale.invoiceNo, amount: amount.toString() });
    return tx.saleReturn.findUniqueOrThrow({ where: { id: created.id }, include: saleReturnInclude });
  });
  res.status(201).json(result);
});

// ---------------- Purchase returns ----------------
export const purchaseReturnsRouter = Router();
purchaseReturnsRouter.use(requireRole("OWNER", "MANAGER"));

const purchaseReturnSchema = z.object({ purchaseId: zId, items: itemsSchema, note: zOptText(300) });

const purchaseReturnInclude = {
  purchase: { select: { id: true, invoiceNo: true, date: true } },
  supplier: { select: { id: true, name: true } },
  items: { include: { product: { select: { id: true, name: true, sku: true, unit: true } } } }
} satisfies Prisma.PurchaseReturnInclude;

purchaseReturnsRouter.get("/", async (req, res) => {
  const q = listQuery.extend({ purchaseId: z.string().optional(), supplierId: z.string().optional() }).parse(req.query);
  const where: Prisma.PurchaseReturnWhereInput = { businessId: bid(req), date: dateWhere(q) };
  if (q.purchaseId) where.purchaseId = q.purchaseId;
  if (q.supplierId) where.supplierId = q.supplierId;
  const [items, total] = await Promise.all([
    prisma.purchaseReturn.findMany({ where, orderBy: { date: "desc" }, include: purchaseReturnInclude, ...paging(q) }),
    prisma.purchaseReturn.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

purchaseReturnsRouter.get("/:id", async (req, res) => {
  const r = await prisma.purchaseReturn.findFirst({ where: { id: String(req.params.id), businessId: bid(req) }, include: purchaseReturnInclude });
  if (!r) throw notFound("Purchase return");
  res.json(r);
});

purchaseReturnsRouter.post("/", async (req, res) => {
  const data = purchaseReturnSchema.parse(req.body);
  const businessId = bid(req);
  const result = await withTx(async (tx) => {
    const purchase = await tx.purchase.findFirst({ where: { id: data.purchaseId, businessId }, include: { items: true } });
    if (!purchase) throw notFound("Purchase");
    const returned = await returnedSoFar(tx, "purchaseItemId", purchase.items.map((i) => i.id));
    const lines = resolveLines(purchase.items, data.items, "purchaseItemId", returned);
    const gross = sum(lines.map((l) => l.quantity.mul(l.line.unitCost)));
    const factor = purchase.subtotal.isZero() ? dec(1) : purchase.total.div(purchase.subtotal);
    const amount = money(gross.mul(factor));

    let dueAdjusted = dec(0);
    if (purchase.supplierId) {
      const supplier = await tx.supplier.findUniqueOrThrow({ where: { id: purchase.supplierId } });
      dueAdjusted = money(minDec(amount, supplier.balanceDue.isNegative() ? dec(0) : supplier.balanceDue));
      if (dueAdjusted.greaterThan(0)) {
        await tx.supplier.update({ where: { id: supplier.id }, data: { balanceDue: { decrement: dueAdjusted } } });
      }
    }
    const returnNo = await nextNumber(tx, businessId, "PRET");
    const created = await tx.purchaseReturn.create({
      data: {
        businessId,
        returnNo,
        purchaseId: purchase.id,
        supplierId: purchase.supplierId,
        amount,
        dueAdjusted,
        received: amount.sub(dueAdjusted),
        note: data.note ?? null,
        userId: req.user!.id,
        items: {
          create: lines.map((l) => ({
            purchaseItemId: l.line.id,
            productId: l.line.productId,
            quantity: l.quantity,
            unitCost: l.line.unitCost,
            total: money(l.quantity.mul(l.line.unitCost))
          }))
        }
      }
    });
    const warehouseId = await resolveWarehouse(tx, businessId, purchase.warehouseId);
    const products = await loadProducts(tx, businessId, lines.map((l) => l.line.productId), true);
    for (const l of lines) {
      const product = products.get(l.line.productId)!;
      // Goods going back must still be in stock
      let batchId: string | null = null;
      if (product.trackBatch) {
        const allocs = await allocateBatches(tx, { businessId, product, quantity: l.quantity, warehouseId, allowExpired: true, onlyPurchaseItemId: l.line.id });
        if (allocs.length === 1) batchId = allocs[0].batchId;
      }
      await issueSerials(tx, { businessId, product, quantity: l.quantity, serials: l.serials, warehouseId, to: "RETURNED_TO_SUPPLIER" });
      await moveStock(tx, {
        businessId,
        productId: l.line.productId,
        warehouseId,
        batchId,
        delta: l.quantity.neg(),
        type: "PURCHASE_RETURN",
        unitCost: l.line.unitCost,
        refType: "PURCHASE_RETURN",
        refId: created.id,
        note: `Return to supplier of ${purchase.invoiceNo}`,
        userId: req.user!.id
      });
    }
    await recordCash(tx, { businessId, method: "CASH", amount: amount.sub(dueAdjusted), direction: "IN", refType: "PURCHASE_RETURN", refId: created.id, note: returnNo, userId: req.user!.id });
    await logActivity(tx, req, "create", "purchase_return", created.id, { returnNo, invoiceNo: purchase.invoiceNo, amount: amount.toString() });
    return tx.purchaseReturn.findUniqueOrThrow({ where: { id: created.id }, include: purchaseReturnInclude });
  });
  res.status(201).json(result);
});
