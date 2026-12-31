import type { Prisma } from "@prisma/client";
import { dec } from "../lib/decimal";

export interface LedgerEntry {
  date: Date;
  type: string;
  refId: string | null;
  refNo: string | null;
  description: string;
  /** Increases what the party owes (customer) / what we owe (supplier) */
  debit: Prisma.Decimal;
  /** Decreases the balance */
  credit: Prisma.Decimal;
  balance: Prisma.Decimal;
}

export type RawEntry = Omit<LedgerEntry, "balance">;

/**
 * Builds a running-balance ledger. Any difference between the stored balanceDue and the
 * transactions (e.g. a balance carried over when the party was created) is shown as an
 * opening balance row, so the final balance always equals balanceDue.
 */
export function buildLedger(entries: RawEntry[], currentBalance: Prisma.Decimal, since?: Date) {
  const sorted = [...entries].sort((a, b) => a.date.getTime() - b.date.getTime());
  const net = sorted.reduce((acc, e) => acc.add(e.debit).sub(e.credit), dec(0));
  const opening = currentBalance.sub(net);
  let balance = opening;
  const rows: LedgerEntry[] = [];
  for (const e of sorted) {
    balance = balance.add(e.debit).sub(e.credit);
    rows.push({ ...e, balance });
  }
  const visible = since ? rows.filter((r) => r.date >= since) : rows;
  const openingForVisible = since && visible.length ? visible[0].balance.sub(visible[0].debit).add(visible[0].credit) : opening;
  return { openingBalance: openingForVisible, entries: visible, closingBalance: currentBalance };
}
