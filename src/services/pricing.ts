// Price lists (wholesale / dealer prices with quantity breaks), coupons and loyalty points.
import type { Coupon, Prisma } from "@prisma/client";
import { HttpError, badRequest } from "../lib/errors";
import { dec, minDec, money } from "../lib/decimal";
import { hasFeature } from "./plans";

type Tx = Prisma.TransactionClient;

/** Best price-list price for a quantity: the entry with the highest minQty not above the quantity. */
export async function listPrices(tx: Tx, priceListId: string, productIds: string[]) {
  const items = await tx.priceListItem.findMany({ where: { priceListId, productId: { in: productIds } }, orderBy: { minQty: "desc" } });
  return (productId: string, quantity: Prisma.Decimal) => items.find((i) => i.productId === productId && i.minQty.lessThanOrEqualTo(quantity))?.price ?? null;
}

export async function customerPriceResolver(tx: Tx, businessId: string, customer: { priceListId: string | null } | null, productIds: string[]) {
  if (!customer?.priceListId) return null;
  if (!(await hasFeature(tx, businessId, "priceLists"))) return null;
  const pl = await tx.priceList.findFirst({ where: { id: customer.priceListId, businessId, active: true } });
  if (!pl) return null;
  return listPrices(tx, pl.id, productIds);
}

export function couponDiscountFor(c: Pick<Coupon, "type" | "value" | "maxDiscount">, amount: Prisma.Decimal) {
  let d = c.type === "PERCENT" ? amount.mul(c.value).div(100) : c.value;
  if (c.maxDiscount) d = minDec(d, c.maxDiscount);
  return money(minDec(d, amount));
}

/** Checks a coupon for an amount (after manual discount) and returns it with its discount. */
export async function checkCoupon(tx: Tx, businessId: string, code: string, amount: Prisma.Decimal, now = new Date()) {
  const c = await tx.coupon.findFirst({ where: { businessId, code: code.trim().toUpperCase() } });
  if (!c || !c.active) throw badRequest("Coupon not found or inactive");
  if (c.startsAt && c.startsAt > now) throw badRequest("This coupon is not active yet");
  if (c.endsAt && c.endsAt < now) throw badRequest("This coupon has expired");
  if (c.usageLimit !== null && c.usedCount >= c.usageLimit) throw badRequest("This coupon has been fully used");
  if (c.minAmount && amount.lessThan(c.minAmount)) throw badRequest(`This coupon needs a minimum purchase of ৳${c.minAmount}`);
  return { coupon: c, discount: couponDiscountFor(c, amount) };
}

export async function useCoupon(tx: Tx, couponId: string) {
  const n = await tx.$executeRaw`UPDATE "Coupon" SET "usedCount" = "usedCount" + 1 WHERE "id" = ${couponId} AND ("usageLimit" IS NULL OR "usedCount" < "usageLimit")`;
  if (n === 0) throw new HttpError(409, "This coupon has just been used up");
}

export interface LoyaltySettings {
  loyaltyEnabled: boolean;
  loyaltyEarnPer: Prisma.Decimal;
  loyaltyPointValue: Prisma.Decimal;
  loyaltyMinRedeem: number;
}

export function pointsEarnedFor(s: LoyaltySettings, amount: Prisma.Decimal) {
  if (!s.loyaltyEnabled || s.loyaltyEarnPer.lessThanOrEqualTo(0) || amount.lessThanOrEqualTo(0)) return 0;
  return Math.floor(amount.div(s.loyaltyEarnPer).toNumber());
}

/** Validates a redemption and returns its taka value (capped by the amount being paid). */
export function redemptionValue(s: LoyaltySettings, points: number, available: number, amount: Prisma.Decimal) {
  if (!s.loyaltyEnabled) throw badRequest("Loyalty points are turned off in settings");
  if (points > available) throw badRequest(`The customer has only ${available} points`);
  if (points < s.loyaltyMinRedeem) throw badRequest(`At least ${s.loyaltyMinRedeem} points must be redeemed at a time`);
  const value = money(dec(points).mul(s.loyaltyPointValue));
  if (value.greaterThan(amount)) throw badRequest(`Points worth ৳${value} exceed the bill (৳${amount})`);
  return value;
}
