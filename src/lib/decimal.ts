import { Prisma } from "@prisma/client";

export const D = Prisma.Decimal;
export type Dec = Prisma.Decimal;

export const ZERO = new D(0);

export function dec(v: Prisma.Decimal.Value | null | undefined): Prisma.Decimal {
  if (v === null || v === undefined || v === "") return new D(0);
  return new D(v);
}

export function sum(values: Prisma.Decimal.Value[]): Prisma.Decimal {
  return values.reduce<Prisma.Decimal>((acc, v) => acc.add(dec(v)), new D(0));
}

/** Money rounded to 2 dp, as stored in Decimal(14,2) columns */
export function money(v: Prisma.Decimal.Value): Prisma.Decimal {
  return dec(v).toDecimalPlaces(2, D.ROUND_HALF_UP);
}

/** Quantities rounded to 3 dp, as stored in Decimal(14,3) columns */
export function qty(v: Prisma.Decimal.Value): Prisma.Decimal {
  return dec(v).toDecimalPlaces(3, D.ROUND_HALF_UP);
}

export function minDec(a: Prisma.Decimal, b: Prisma.Decimal) {
  return a.lessThan(b) ? a : b;
}

export function maxDec(a: Prisma.Decimal, b: Prisma.Decimal) {
  return a.greaterThan(b) ? a : b;
}
