// Installment plans: split a customer's due into a schedule; payments are allocated to the
// earliest unpaid installments (also when they come through POST /api/payments).
import type { Prisma } from "@prisma/client";
import { dec, minDec, money } from "../lib/decimal";
import { addDays } from "../lib/time";

type Tx = Prisma.TransactionClient;
export type Frequency = "DAILY" | "WEEKLY" | "BIWEEKLY" | "MONTHLY";

export function scheduleDates(start: Date, count: number, frequency: Frequency) {
  return Array.from({ length: count }, (_, i) => {
    if (frequency === "MONTHLY") {
      const d = new Date(start);
      const day = d.getUTCDate();
      d.setUTCDate(1);
      d.setUTCMonth(d.getUTCMonth() + i);
      // 31st → last day of shorter months
      const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
      d.setUTCDate(Math.min(day, last));
      return d;
    }
    const step = frequency === "DAILY" ? 1 : frequency === "WEEKLY" ? 7 : 14;
    return addDays(start, step * i);
  });
}

/** Equal parts; the last one takes the rounding difference so the parts add up exactly. */
export function splitAmount(total: Prisma.Decimal, count: number) {
  const part = money(total.div(count).toDecimalPlaces(2, 1)); // round down
  const parts = Array.from({ length: count }, () => part);
  parts[count - 1] = money(total.sub(part.mul(count - 1)));
  return parts;
}

/** Allocates a payment to unpaid installments (one plan first if given, then the customer's other active plans). */
export async function allocateToInstallments(tx: Tx, businessId: string, customerId: string, amount: Prisma.Decimal, planId?: string) {
  let left = money(amount);
  const plans = await tx.installmentPlan.findMany({ where: { businessId, customerId, status: "ACTIVE" }, orderBy: { createdAt: "asc" } });
  plans.sort((a, b) => (a.id === planId ? -1 : b.id === planId ? 1 : 0));
  const touched: { planId: string; installmentId: string; seq: number; amount: Prisma.Decimal }[] = [];
  for (const p of plans) {
    if (left.lessThanOrEqualTo(0)) break;
    const items = await tx.installment.findMany({ where: { planId: p.id, status: { not: "PAID" } }, orderBy: { seq: "asc" } });
    for (const i of items) {
      if (left.lessThanOrEqualTo(0)) break;
      const open = i.amount.sub(i.paidAmount);
      const pay = minDec(open, left);
      const paid = i.paidAmount.add(pay);
      await tx.installment.update({
        where: { id: i.id },
        data: { paidAmount: paid, status: paid.greaterThanOrEqualTo(i.amount) ? "PAID" : "PARTIAL", paidAt: paid.greaterThanOrEqualTo(i.amount) ? new Date() : null }
      });
      touched.push({ planId: p.id, installmentId: i.id, seq: i.seq, amount: pay });
      left = left.sub(pay);
    }
    const remaining = await tx.installment.count({ where: { planId: p.id, status: { not: "PAID" } } });
    if (remaining === 0) await tx.installmentPlan.update({ where: { id: p.id }, data: { status: "COMPLETED" } });
  }
  return { allocated: touched, unallocated: money(left.isNegative() ? dec(0) : left) };
}
