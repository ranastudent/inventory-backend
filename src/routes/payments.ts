import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest, forbidden } from "../lib/errors";
import { bid } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zDate, zId, zMoney, zOptText, zPaymentMethod } from "../lib/validate";
import { parseRange } from "../lib/time";
import { recordCash } from "../services/cashbook";
import { allocateToInstallments } from "../services/installments";
import { emitEvent } from "../services/webhooks";

export const paymentsRouter = Router();

const createSchema = z
  .object({
    partyType: z.enum(["CUSTOMER", "SUPPLIER"]),
    customerId: zId.optional(),
    supplierId: zId.optional(),
    amount: zMoney().refine((d) => d.greaterThan(0), "Amount must be greater than zero"),
    method: zPaymentMethod.exclude(["DUE"]).optional(),
    date: zDate.optional(),
    note: zOptText(300),
    /** Allow paying more than the current due (advance). Default false. */
    allowAdvance: z.boolean().optional()
  })
  .refine((d) => (d.partyType === "CUSTOMER" ? !!d.customerId : !!d.supplierId), {
    message: "customerId is required for CUSTOMER payments, supplierId for SUPPLIER payments"
  });

paymentsRouter.post("/", async (req, res) => {
  const data = createSchema.parse(req.body);
  const businessId = bid(req);
  if (data.partyType === "SUPPLIER" && req.user!.role === "STAFF") throw forbidden("Staff cannot record supplier payments");

  const payment = await withTx(async (tx) => {
    let partyName: string;
    if (data.partyType === "CUSTOMER") {
      const c = await tx.customer.findFirst({ where: { id: data.customerId, businessId } });
      if (!c) throw badRequest("Customer not found");
      if (!data.allowAdvance && data.amount.greaterThan(c.balanceDue)) {
        throw badRequest(`Amount exceeds the customer's due (${c.balanceDue})`);
      }
      await tx.customer.update({ where: { id: c.id }, data: { balanceDue: { decrement: data.amount } } });
      await allocateToInstallments(tx, businessId, c.id, data.amount);
      partyName = c.name;
    } else {
      const s = await tx.supplier.findFirst({ where: { id: data.supplierId, businessId } });
      if (!s) throw badRequest("Supplier not found");
      if (!data.allowAdvance && data.amount.greaterThan(s.balanceDue)) {
        throw badRequest(`Amount exceeds the amount due to this supplier (${s.balanceDue})`);
      }
      await tx.supplier.update({ where: { id: s.id }, data: { balanceDue: { decrement: data.amount } } });
      partyName = s.name;
    }
    const p = await tx.payment.create({
      data: {
        businessId,
        partyType: data.partyType,
        customerId: data.partyType === "CUSTOMER" ? data.customerId : null,
        supplierId: data.partyType === "SUPPLIER" ? data.supplierId : null,
        amount: data.amount,
        method: data.method ?? "CASH",
        date: data.date ?? new Date(),
        note: data.note ?? null,
        userId: req.user!.id
      },
      include: { customer: true, supplier: true }
    });
    await recordCash(tx, {
      businessId,
      method: p.method,
      amount: p.amount,
      direction: data.partyType === "CUSTOMER" ? "IN" : "OUT",
      refType: "PAYMENT",
      refId: p.id,
      note: partyName,
      userId: req.user!.id
    });
    await emitEvent(tx, businessId, "payment.created", { id: p.id, partyType: p.partyType, customerId: p.customerId, supplierId: p.supplierId, party: partyName, amount: p.amount, method: p.method, date: p.date });
    await logActivity(tx, req, "create", "payment", p.id, {
      partyType: data.partyType,
      party: partyName,
      amount: data.amount.toString()
    });
    return p;
  });
  res.status(201).json(payment);
});

const listQuery = pageQuery.extend({
  partyType: z.enum(["CUSTOMER", "SUPPLIER"]).optional(),
  customerId: z.string().optional(),
  supplierId: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional()
});

paymentsRouter.get("/", async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.PaymentWhereInput = { businessId: bid(req) };
  if (q.partyType) where.partyType = q.partyType;
  if (req.user!.role === "STAFF") where.partyType = "CUSTOMER";
  if (q.customerId) where.customerId = q.customerId;
  if (q.supplierId) where.supplierId = q.supplierId;
  if (q.from || q.to) {
    const r = parseRange(q.from, q.to, 3650);
    where.date = { gte: r.from, lt: r.to };
  }
  const [items, total] = await Promise.all([
    prisma.payment.findMany({
      where,
      orderBy: { date: "desc" },
      include: { customer: { select: { id: true, name: true } }, supplier: { select: { id: true, name: true } } },
      ...paging(q)
    }),
    prisma.payment.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});
