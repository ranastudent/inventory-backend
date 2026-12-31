// Installment (kisti) plans for customer dues.
import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zDate, zId, zMoney, zOptText, zPaymentMethod } from "../lib/validate";
import { dec, money } from "../lib/decimal";
import { startOfBdDay } from "../lib/time";
import { requireFeature } from "../services/plans";
import { allocateToInstallments, scheduleDates, splitAmount } from "../services/installments";
import { recordCash } from "../services/cashbook";
import { emitEvent } from "../services/webhooks";

export const installmentsRouter = Router();
installmentsRouter.use(requireFeature("installments"));

type PlanWithItems = Prisma.InstallmentPlanGetPayload<{ include: { installments: true; customer: { select: { id: true; name: true; phone: true; balanceDue: true } } } }>;

function view(p: PlanWithItems, today = startOfBdDay()) {
  const installments = p.installments
    .sort((a, b) => a.seq - b.seq)
    .map((i) => ({ ...i, overdue: i.status !== "PAID" && i.dueDate < today, remaining: money(i.amount.sub(i.paidAmount)) }));
  const paid = installments.reduce((s, i) => s.add(i.paidAmount), dec(0));
  const next = installments.find((i) => i.status !== "PAID") ?? null;
  const overdue = installments.filter((i) => i.overdue);
  return {
    ...p,
    installments,
    paidAmount: money(paid),
    remainingAmount: money(p.totalAmount.sub(paid)),
    nextDue: next ? { seq: next.seq, dueDate: next.dueDate, amount: next.remaining } : null,
    overdueCount: overdue.length,
    overdueAmount: money(overdue.reduce((s, i) => s.add(i.remaining), dec(0)))
  };
}

const include = { installments: true, customer: { select: { id: true, name: true, phone: true, balanceDue: true } } } as const;

async function load(businessId: string, id: string) {
  const p = await prisma.installmentPlan.findFirst({ where: { id, businessId }, include });
  if (!p) throw notFound("Installment plan");
  return p;
}

const createSchema = z.object({
  customerId: zId,
  saleId: zId.optional().nullable(),
  totalAmount: zMoney().optional(),
  count: z.number().int().min(2).max(60),
  frequency: z.enum(["DAILY", "WEEKLY", "BIWEEKLY", "MONTHLY"]).default("MONTHLY"),
  startDate: zDate.optional(),
  note: zOptText(300)
});

installmentsRouter.post("/", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = createSchema.parse(req.body);
  const businessId = bid(req);
  const plan = await withTx(async (tx) => {
    const c = await tx.customer.findFirst({ where: { id: data.customerId, businessId } });
    if (!c) throw badRequest("Customer not found");
    let total = data.totalAmount;
    if (data.saleId) {
      const sale = await tx.sale.findFirst({ where: { id: data.saleId, businessId, customerId: c.id } });
      if (!sale) throw badRequest("Sale not found for this customer");
      total ??= sale.due;
    }
    total ??= c.balanceDue;
    total = money(total);
    if (total.lessThanOrEqualTo(0)) throw badRequest("There is no due to split into installments");
    // Due already covered by other active plans cannot be scheduled twice
    const active = await tx.installmentPlan.findMany({ where: { businessId, customerId: c.id, status: "ACTIVE" }, include: { installments: true } });
    const scheduled = active.reduce((s, p) => s.add(p.installments.reduce((x, i) => x.add(i.amount.sub(i.paidAmount)), dec(0))), dec(0));
    const free = c.balanceDue.sub(scheduled);
    if (total.greaterThan(free)) throw badRequest(`Only ৳${money(free.isNegative() ? dec(0) : free)} of ${c.name}'s due is not already in an installment plan`);
    const start = data.startDate ?? new Date();
    const dates = scheduleDates(start, data.count, data.frequency);
    const parts = splitAmount(total, data.count);
    const created = await tx.installmentPlan.create({
      data: {
        businessId,
        customerId: c.id,
        saleId: data.saleId ?? null,
        totalAmount: total,
        count: data.count,
        frequency: data.frequency,
        startDate: start,
        note: data.note ?? null,
        userId: req.user!.id,
        installments: { create: dates.map((d, i) => ({ seq: i + 1, dueDate: d, amount: parts[i] })) }
      }
    });
    await logActivity(tx, req, "create", "installment_plan", created.id, { customer: c.name, total: total.toString(), count: data.count });
    return created;
  });
  res.status(201).json(view(await load(businessId, plan.id)));
});

const listQuery = pageQuery.extend({ status: z.enum(["ACTIVE", "COMPLETED", "CANCELLED"]).optional(), customerId: z.string().optional() });

installmentsRouter.get("/", async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.InstallmentPlanWhereInput = { businessId: bid(req) };
  if (q.status) where.status = q.status;
  if (q.customerId) where.customerId = q.customerId;
  const [items, total] = await Promise.all([
    prisma.installmentPlan.findMany({ where, orderBy: { createdAt: "desc" }, include, ...paging(q) }),
    prisma.installmentPlan.count({ where })
  ]);
  res.json({ items: items.map((p) => view(p)), total, page: q.page, pageSize: q.pageSize });
});

// Overdue and due-soon installments across all customers (for follow-up calls)
installmentsRouter.get("/due", async (req, res) => {
  const { days } = z.object({ days: z.coerce.number().int().min(0).max(60).default(7) }).parse(req.query);
  const today = startOfBdDay();
  const until = new Date(today.getTime() + (days + 1) * 86_400_000);
  const rows = await prisma.installment.findMany({
    where: { status: { not: "PAID" }, dueDate: { lt: until }, plan: { businessId: bid(req), status: "ACTIVE" } },
    orderBy: { dueDate: "asc" },
    include: { plan: { select: { id: true, customer: { select: { id: true, name: true, phone: true } } } } },
    take: 500
  });
  const items = rows.map((i) => ({
    installmentId: i.id,
    planId: i.plan.id,
    customer: i.plan.customer,
    seq: i.seq,
    dueDate: i.dueDate,
    remaining: money(i.amount.sub(i.paidAmount)),
    overdue: i.dueDate < today,
    daysLate: i.dueDate < today ? Math.floor((today.getTime() - i.dueDate.getTime()) / 86_400_000) : 0
  }));
  res.json({ items, overdueTotal: money(items.filter((i) => i.overdue).reduce((s, i) => s.add(i.remaining), dec(0))) });
});

installmentsRouter.get("/:id", async (req, res) => {
  res.json(view(await load(bid(req), String(req.params.id))));
});

// Records a customer payment and applies it to this plan first
installmentsRouter.post("/:id/pay", async (req, res) => {
  const data = z.object({ amount: zMoney(), method: zPaymentMethod.exclude(["DUE"]).optional(), note: zOptText(300), date: zDate.optional() }).parse(req.body);
  if (data.amount.lessThanOrEqualTo(0)) throw badRequest("Amount must be more than 0");
  const businessId = bid(req);
  const out = await withTx(async (tx) => {
    const plan = await tx.installmentPlan.findFirst({ where: { id: String(req.params.id), businessId }, include: { customer: true } });
    if (!plan) throw notFound("Installment plan");
    if (plan.status !== "ACTIVE") throw badRequest(`This plan is ${plan.status.toLowerCase()}`);
    if (data.amount.greaterThan(plan.customer.balanceDue)) throw badRequest(`Amount exceeds the customer's due (${plan.customer.balanceDue})`);
    await tx.customer.update({ where: { id: plan.customerId }, data: { balanceDue: { decrement: data.amount } } });
    const payment = await tx.payment.create({
      data: {
        businessId,
        partyType: "CUSTOMER",
        customerId: plan.customerId,
        amount: data.amount,
        method: data.method ?? "CASH",
        date: data.date ?? new Date(),
        note: data.note ?? `Installment payment`,
        userId: req.user!.id
      }
    });
    await recordCash(tx, { businessId, method: payment.method, amount: payment.amount, direction: "IN", refType: "PAYMENT", refId: payment.id, note: plan.customer.name, userId: req.user!.id });
    await emitEvent(tx, businessId, "payment.created", { id: payment.id, partyType: "CUSTOMER", customerId: plan.customerId, party: plan.customer.name, amount: payment.amount, method: payment.method, date: payment.date, installmentPlanId: plan.id });
    const alloc = await allocateToInstallments(tx, businessId, plan.customerId, data.amount, plan.id);
    await logActivity(tx, req, "create", "payment", payment.id, { partyType: "CUSTOMER", party: plan.customer.name, amount: data.amount.toString(), installmentPlan: plan.id });
    return { payment, ...alloc };
  });
  res.status(201).json({ ...out, plan: view(await load(businessId, String(req.params.id))) });
});

installmentsRouter.post("/:id/cancel", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const businessId = bid(req);
  const p = await load(businessId, String(req.params.id));
  if (p.status !== "ACTIVE") throw badRequest(`This plan is ${p.status.toLowerCase()}`);
  await withTx(async (tx) => {
    await tx.installmentPlan.update({ where: { id: p.id }, data: { status: "CANCELLED" } });
    await logActivity(tx, req, "cancel", "installment_plan", p.id, { customer: p.customer.name });
  });
  res.json(view(await load(businessId, p.id)));
});
