import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zDate, zId, zMoney, zOptText, zPaymentMethod } from "../lib/validate";
import { parseRange } from "../lib/time";
import { recordCash, reverseCash } from "../services/cashbook";

export const expenseCategoriesRouter = Router();
expenseCategoriesRouter.use(requireRole("OWNER", "MANAGER"));
const catBody = z.object({ name: z.string().trim().min(1).max(80) });

expenseCategoriesRouter.get("/", async (req, res) => {
  res.json(await prisma.expenseCategory.findMany({ where: { businessId: bid(req) }, orderBy: { name: "asc" } }));
});
expenseCategoriesRouter.post("/", async (req, res) => {
  const { name } = catBody.parse(req.body);
  res.status(201).json(await prisma.expenseCategory.create({ data: { businessId: bid(req), name } }));
});
expenseCategoriesRouter.put("/:id", async (req, res) => {
  const { name } = catBody.parse(req.body);
  const c = await prisma.expenseCategory.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!c) throw notFound("Expense category");
  res.json(await prisma.expenseCategory.update({ where: { id: c.id }, data: { name } }));
});
expenseCategoriesRouter.delete("/:id", async (req, res) => {
  const c = await prisma.expenseCategory.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!c) throw notFound("Expense category");
  await prisma.expenseCategory.delete({ where: { id: c.id } });
  res.status(204).end();
});

export const expensesRouter = Router();
expensesRouter.use(requireRole("OWNER", "MANAGER"));

const fields = {
  categoryId: zId.optional().nullable(),
  amount: zMoney().refine((d) => d.greaterThan(0), "Amount must be greater than zero"),
  date: zDate.optional(),
  method: zPaymentMethod.exclude(["DUE"]).optional(),
  note: zOptText(300)
};
const createSchema = z.object(fields);
const updateSchema = z.object({ ...fields, amount: fields.amount.optional() });

async function assertCategory(businessId: string, id: string | null | undefined) {
  if (!id) return;
  if (!(await prisma.expenseCategory.findFirst({ where: { id, businessId } }))) throw badRequest("Expense category not found");
}

const include = { category: { select: { id: true, name: true } } } as const;

expensesRouter.get("/", async (req, res) => {
  const q = pageQuery.extend({ from: z.string().optional(), to: z.string().optional(), categoryId: z.string().optional() }).parse(req.query);
  const where: Prisma.ExpenseWhereInput = { businessId: bid(req) };
  if (q.categoryId) where.categoryId = q.categoryId;
  if (q.from || q.to) {
    const r = parseRange(q.from, q.to, 3650);
    where.date = { gte: r.from, lt: r.to };
  }
  const [items, total, agg] = await Promise.all([
    prisma.expense.findMany({ where, orderBy: { date: "desc" }, include, ...paging(q) }),
    prisma.expense.count({ where }),
    prisma.expense.aggregate({ where, _sum: { amount: true } })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize, sum: agg._sum.amount ?? "0" });
});

expensesRouter.get("/:id", async (req, res) => {
  const e = await prisma.expense.findFirst({ where: { id: String(req.params.id), businessId: bid(req) }, include });
  if (!e) throw notFound("Expense");
  res.json(e);
});

expensesRouter.post("/", async (req, res) => {
  const data = createSchema.parse(req.body);
  const businessId = bid(req);
  await assertCategory(businessId, data.categoryId);
  const e = await withTx(async (tx) => {
    const created = await tx.expense.create({
      data: {
        businessId,
        categoryId: data.categoryId ?? null,
        amount: data.amount,
        date: data.date ?? new Date(),
        method: data.method ?? "CASH",
        note: data.note ?? null,
        userId: req.user!.id
      },
      include
    });
    await recordCash(tx, { businessId, method: created.method, amount: created.amount, direction: "OUT", refType: "EXPENSE", refId: created.id, note: created.category?.name ?? created.note, userId: req.user!.id, date: created.date });
    await logActivity(tx, req, "create", "expense", created.id, { amount: data.amount.toString(), category: created.category?.name ?? null });
    return created;
  });
  res.status(201).json(e);
});

expensesRouter.put("/:id", async (req, res) => {
  const data = updateSchema.parse(req.body);
  const businessId = bid(req);
  const existing = await prisma.expense.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!existing) throw notFound("Expense");
  await assertCategory(businessId, data.categoryId);
  const e = await withTx(async (tx) => {
    const updated = await tx.expense.update({
      where: { id: existing.id },
      data: { categoryId: data.categoryId, amount: data.amount, date: data.date, method: data.method, note: data.note },
      include
    });
    if (!updated.amount.equals(existing.amount) || updated.method !== existing.method) {
      await reverseCash(tx, businessId, "EXPENSE", existing.id, req.user!.id);
      await recordCash(tx, { businessId, method: updated.method, amount: updated.amount, direction: "OUT", refType: "EXPENSE", refId: updated.id, note: updated.category?.name ?? updated.note, userId: req.user!.id, date: updated.date });
    }
    return updated;
  });
  res.json(e);
});

expensesRouter.delete("/:id", async (req, res) => {
  const existing = await prisma.expense.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!existing) throw notFound("Expense");
  await withTx(async (tx) => {
    await tx.expense.delete({ where: { id: existing.id } });
    await reverseCash(tx, existing.businessId, "EXPENSE", existing.id, req.user!.id);
    await logActivity(tx, req, "delete", "expense", existing.id, { amount: existing.amount.toString() });
  });
  res.status(204).end();
});
