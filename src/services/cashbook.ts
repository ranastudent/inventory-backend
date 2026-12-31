// Cashbook: every taka that comes in or goes out is an entry on an account (Cash, bKash, Nagad, Card, Bank).
// Sales, payments, purchases, expenses and returns record entries automatically; default accounts are
// created on first use.
import type { AccountType, PaymentMethod, Prisma } from "@prisma/client";
import { badRequest } from "../lib/errors";
import { money } from "../lib/decimal";

type Tx = Prisma.TransactionClient;

const DEFAULT_NAME: Record<AccountType, string> = { CASH: "Cash", BKASH: "bKash", NAGAD: "Nagad", CARD: "Card", BANK: "Bank" };

export async function defaultAccount(tx: Tx, businessId: string, type: AccountType) {
  const existing = await tx.account.findFirst({ where: { businessId, type, isDefault: true } });
  if (existing) return existing;
  return tx.account.upsert({
    where: { businessId_name: { businessId, name: DEFAULT_NAME[type] } },
    create: { businessId, name: DEFAULT_NAME[type], type, isDefault: true },
    update: { isDefault: true }
  });
}

export interface CashInput {
  businessId: string;
  method?: PaymentMethod | null;
  accountId?: string | null;
  amount: Prisma.Decimal;
  direction: "IN" | "OUT";
  refType: string;
  refId?: string | null;
  note?: string | null;
  userId?: string | null;
  date?: Date;
}

/** Records one cash movement and updates the account balance. DUE and zero amounts record nothing. */
export async function recordCash(tx: Tx, c: CashInput) {
  const amount = money(c.amount);
  if (amount.lessThanOrEqualTo(0)) return null;
  let accountId = c.accountId ?? null;
  if (accountId) {
    const a = await tx.account.findFirst({ where: { id: accountId, businessId: c.businessId } });
    if (!a) throw badRequest("Account not found");
  } else {
    if (!c.method || c.method === "DUE") return null;
    accountId = (await defaultAccount(tx, c.businessId, c.method as AccountType)).id;
  }
  const entry = await tx.cashEntry.create({
    data: {
      businessId: c.businessId,
      accountId,
      direction: c.direction,
      amount,
      refType: c.refType,
      refId: c.refId ?? null,
      note: c.note ?? null,
      userId: c.userId ?? null,
      date: c.date ?? new Date()
    }
  });
  await tx.account.update({ where: { id: accountId }, data: { balance: c.direction === "IN" ? { increment: amount } : { decrement: amount } } });
  return entry;
}

/** Reverses every entry recorded for a reference (e.g. a deleted expense). */
export async function reverseCash(tx: Tx, businessId: string, refType: string, refId: string, userId?: string | null) {
  const entries = await tx.cashEntry.findMany({ where: { businessId, refType, refId } });
  const net = new Map<string, Prisma.Decimal>();
  for (const e of entries) {
    const signed = e.direction === "IN" ? e.amount : e.amount.neg();
    net.set(e.accountId, (net.get(e.accountId) ?? money(0)).add(signed));
  }
  for (const [accountId, n] of net) {
    if (n.isZero()) continue;
    await recordCash(tx, { businessId, accountId, amount: n.abs(), direction: n.isNegative() ? "IN" : "OUT", refType, refId, note: "Reversal", userId });
  }
}
