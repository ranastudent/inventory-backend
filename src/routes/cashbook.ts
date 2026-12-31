// Cashbook: accounts (Cash, bKash, Nagad, Card, Bank), every money movement, manual entries,
// transfers between accounts and the end-of-day cash count (expected vs counted).
// Sales, payments, purchases, expenses and returns write entries automatically (from Phase 5 on).
import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError, badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zDate, zId, zMoney, zNonNegQty, zOptText } from "../lib/validate";
import { dec, money } from "../lib/decimal";
import { addDays, bdDateKey, parseRange, startOfBdDay } from "../lib/time";
import { requireFeature } from "../services/plans";
import { defaultAccount, recordCash } from "../services/cashbook";

export const cashbookRouter = Router();
cashbookRouter.use(requireFeature("cashbook"));

const accountType = z.enum(["CASH", "BKASH", "NAGAD", "CARD", "BANK"]);

async function balanceBefore(db: Prisma.TransactionClient | typeof prisma, accountId: string, t: Date) {
  const a = await db.account.findUniqueOrThrow({ where: { id: accountId } });
  const rows = await db.cashEntry.groupBy({ by: ["direction"], where: { accountId, date: { lt: t } }, _sum: { amount: true } });
  const inn = rows.find((r) => r.direction === "IN")?._sum.amount ?? dec(0);
  const out = rows.find((r) => r.direction === "OUT")?._sum.amount ?? dec(0);
  return money(a.openingBalance.add(inn).sub(out));
}

async function account(businessId: string, id: string) {
  const a = await prisma.account.findFirst({ where: { id, businessId } });
  if (!a) throw notFound("Account");
  return a;
}

cashbookRouter.get("/accounts", async (req, res) => {
  const businessId = bid(req);
  await withTx((tx) => defaultAccount(tx, businessId, "CASH"));
  const list = await prisma.account.findMany({ where: { businessId }, orderBy: [{ type: "asc" }, { createdAt: "asc" }] });
  const total = list.filter((a) => a.active).reduce((s, a) => s.add(a.balance), dec(0));
  res.json({ items: list, total: money(total) });
});

cashbookRouter.post("/accounts", requireRole("OWNER"), async (req, res) => {
  const data = z.object({ name: z.string().trim().min(1).max(60), type: accountType, openingBalance: zMoney().optional(), isDefault: z.boolean().optional() }).parse(req.body);
  const businessId = bid(req);
  if (await prisma.account.findFirst({ where: { businessId, name: data.name } })) throw new HttpError(409, "An account with this name exists");
  const a = await withTx(async (tx) => {
    if (data.isDefault) await tx.account.updateMany({ where: { businessId, type: data.type }, data: { isDefault: false } });
    const hasDefault = await tx.account.findFirst({ where: { businessId, type: data.type, isDefault: true } });
    const opening = data.openingBalance ?? dec(0);
    const created = await tx.account.create({
      data: { businessId, name: data.name, type: data.type, openingBalance: opening, balance: opening, isDefault: data.isDefault ?? !hasDefault }
    });
    await logActivity(tx, req, "create", "account", created.id, { name: created.name, type: created.type });
    return created;
  });
  res.status(201).json(a);
});

cashbookRouter.put("/accounts/:id", requireRole("OWNER"), async (req, res) => {
  const data = z
    .object({ name: z.string().trim().min(1).max(60).optional(), active: z.boolean().optional(), isDefault: z.literal(true).optional(), openingBalance: zMoney().optional() })
    .parse(req.body);
  const businessId = bid(req);
  const a = await account(businessId, String(req.params.id));
  if (data.name && data.name !== a.name && (await prisma.account.findFirst({ where: { businessId, name: data.name } }))) throw new HttpError(409, "An account with this name exists");
  if (data.active === false && a.isDefault) throw badRequest("Make another account the default before deactivating this one");
  const updated = await withTx(async (tx) => {
    if (data.isDefault) await tx.account.updateMany({ where: { businessId, type: a.type }, data: { isDefault: false } });
    const { openingBalance, ...rest } = data;
    // Changing the opening balance (money held before the cashbook started) shifts the balance by the same amount
    const patch: Prisma.AccountUpdateInput = { ...rest };
    if (openingBalance !== undefined) {
      patch.openingBalance = openingBalance;
      patch.balance = { increment: openingBalance.sub(a.openingBalance) };
      await logActivity(tx, req, "update_opening", "account", a.id, { from: a.openingBalance.toString(), to: openingBalance.toString() });
    }
    return tx.account.update({ where: { id: a.id }, data: patch });
  });
  res.json(updated);
});

const entriesQuery = pageQuery.extend({
  accountId: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  refType: z.string().optional(),
  direction: z.enum(["IN", "OUT"]).optional()
});

cashbookRouter.get("/entries", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const q = entriesQuery.parse(req.query);
  const businessId = bid(req);
  const r = parseRange(q.from, q.to, 30);
  const where: Prisma.CashEntryWhereInput = { businessId, date: { gte: r.from, lt: r.to } };
  if (q.accountId) where.accountId = q.accountId;
  if (q.refType) where.refType = q.refType;
  if (q.direction) where.direction = q.direction;
  const [items, total, sums] = await Promise.all([
    prisma.cashEntry.findMany({ where, orderBy: { date: "desc" }, include: { account: { select: { id: true, name: true, type: true } } }, ...paging(q) }),
    prisma.cashEntry.count({ where }),
    prisma.cashEntry.groupBy({ by: ["direction"], where, _sum: { amount: true } })
  ]);
  const totalIn = sums.find((s) => s.direction === "IN")?._sum.amount ?? dec(0);
  const totalOut = sums.find((s) => s.direction === "OUT")?._sum.amount ?? dec(0);
  let opening: Prisma.Decimal | null = null;
  let closing: Prisma.Decimal | null = null;
  if (q.accountId) {
    await account(businessId, q.accountId);
    opening = await balanceBefore(prisma, q.accountId, r.from);
    closing = await balanceBefore(prisma, q.accountId, r.to);
  }
  res.json({ from: r.from, to: r.to, items, total, page: q.page, pageSize: q.pageSize, totalIn, totalOut, net: money(totalIn.sub(totalOut)), opening, closing });
});

// Manual entry: owner's capital in, owner withdrawal, other income or cost not recorded elsewhere
cashbookRouter.post("/entries", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = z
    .object({ accountId: zId, direction: z.enum(["IN", "OUT"]), amount: zMoney(), note: z.string().trim().min(1).max(300), date: zDate.optional() })
    .parse(req.body);
  if (data.amount.lessThanOrEqualTo(0)) throw badRequest("Amount must be more than 0");
  const businessId = bid(req);
  const e = await withTx(async (tx) => {
    const entry = await recordCash(tx, { businessId, accountId: data.accountId, direction: data.direction, amount: data.amount, refType: "MANUAL", note: data.note, userId: req.user!.id, date: data.date });
    await logActivity(tx, req, "create", "cash_entry", entry!.id, { direction: data.direction, amount: data.amount.toString(), note: data.note });
    return entry;
  });
  res.status(201).json(e);
});

cashbookRouter.post("/transfer", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = z.object({ fromAccountId: zId, toAccountId: zId, amount: zMoney(), note: zOptText(300), date: zDate.optional() }).parse(req.body);
  if (data.fromAccountId === data.toAccountId) throw badRequest("Choose two different accounts");
  if (data.amount.lessThanOrEqualTo(0)) throw badRequest("Amount must be more than 0");
  const businessId = bid(req);
  const result = await withTx(async (tx) => {
    const from = await tx.account.findFirst({ where: { id: data.fromAccountId, businessId } });
    const to = await tx.account.findFirst({ where: { id: data.toAccountId, businessId } });
    if (!from || !to) throw notFound("Account");
    if (from.balance.lessThan(data.amount)) throw badRequest(`${from.name} has only ৳${from.balance}`);
    const note = data.note ?? `${from.name} → ${to.name}`;
    const out = await recordCash(tx, { businessId, accountId: from.id, direction: "OUT", amount: data.amount, refType: "TRANSFER", note, userId: req.user!.id, date: data.date });
    await recordCash(tx, { businessId, accountId: to.id, direction: "IN", amount: data.amount, refType: "TRANSFER", refId: out!.id, note, userId: req.user!.id, date: data.date });
    await tx.cashEntry.update({ where: { id: out!.id }, data: { refId: out!.id } });
    await logActivity(tx, req, "transfer", "account", from.id, { to: to.name, amount: data.amount.toString() });
    return { from: from.name, to: to.name, amount: data.amount };
  });
  res.status(201).json(result);
});

// ---------------- Day closing ----------------
const dayQuery = z.object({ accountId: z.string().optional(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional() });

async function dayFigures(businessId: string, accountId: string | undefined, date: string | undefined) {
  const acc = accountId ? await account(businessId, accountId) : await withTx((tx) => defaultAccount(tx, businessId, "CASH"));
  const dayStart = date ? startOfBdDay(new Date(`${date}T12:00:00+06:00`)) : startOfBdDay();
  const dayEnd = addDays(dayStart, 1);
  const key = bdDateKey(dayStart);
  const [opening, closingBook, breakdown, existing] = await Promise.all([
    balanceBefore(prisma, acc.id, dayStart),
    balanceBefore(prisma, acc.id, dayEnd),
    prisma.cashEntry.groupBy({ by: ["refType", "direction"], where: { accountId: acc.id, date: { gte: dayStart, lt: dayEnd } }, _sum: { amount: true }, _count: true }),
    prisma.dayClose.findUnique({ where: { accountId_date: { accountId: acc.id, date: key } } })
  ]);
  return {
    account: { id: acc.id, name: acc.name, type: acc.type },
    date: key,
    opening,
    expected: closingBook,
    breakdown: breakdown.map((b) => ({ refType: b.refType, direction: b.direction, count: b._count, amount: b._sum.amount ?? dec(0) })),
    closed: existing
  };
}

cashbookRouter.get("/day-close", async (req, res) => {
  const q = dayQuery.parse(req.query);
  res.json(await dayFigures(bid(req), q.accountId, q.date));
});

cashbookRouter.post("/day-close", async (req, res) => {
  const data = z
    .object({
      accountId: zId.optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      counted: zNonNegQty(),
      note: zOptText(300),
      // Record the difference in the book so tomorrow starts from the counted amount
      adjust: z.boolean().default(true)
    })
    .parse(req.body);
  const businessId = bid(req);
  const f = await dayFigures(businessId, data.accountId, data.date);
  if (f.closed) throw new HttpError(409, `${f.account.name} is already closed for ${f.date}`);
  const counted = money(data.counted);
  const difference = money(counted.sub(f.expected));
  const close = await withTx(async (tx) => {
    const created = await tx.dayClose.create({
      data: { businessId, accountId: f.account.id, date: f.date, expected: f.expected, counted, difference, note: data.note ?? null, userId: req.user!.id }
    });
    if (data.adjust && !difference.isZero()) {
      // Dated at the end of that day so it belongs to the closed day
      const at = new Date(addDays(startOfBdDay(new Date(`${f.date}T12:00:00+06:00`)), 1).getTime() - 1000);
      await recordCash(tx, {
        businessId,
        accountId: f.account.id,
        direction: difference.isNegative() ? "OUT" : "IN",
        amount: difference.abs(),
        refType: "DAY_CLOSE",
        refId: created.id,
        note: difference.isNegative() ? `Cash short on ${f.date}` : `Cash over on ${f.date}`,
        userId: req.user!.id,
        date: at
      });
    }
    await logActivity(tx, req, "day_close", "account", f.account.id, { date: f.date, expected: f.expected.toString(), counted: counted.toString(), difference: difference.toString() });
    return created;
  });
  res.status(201).json({ ...close, status: difference.isZero() ? "matched" : difference.isNegative() ? "short" : "over" });
});

cashbookRouter.get("/day-closes", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const q = pageQuery.extend({ accountId: z.string().optional() }).parse(req.query);
  const where: Prisma.DayCloseWhereInput = { businessId: bid(req) };
  if (q.accountId) where.accountId = q.accountId;
  const [items, total] = await Promise.all([
    prisma.dayClose.findMany({ where, orderBy: { date: "desc" }, include: { account: { select: { id: true, name: true } } }, ...paging(q) }),
    prisma.dayClose.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});
