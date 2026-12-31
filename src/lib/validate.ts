import { z } from "zod";
import { Prisma } from "@prisma/client";

const numeric = /^-?\d+(\.\d+)?$/;

/** Accepts a number or numeric string, returns a Prisma.Decimal. */
function decimalSchema(opts: { allowNegative?: boolean; positive?: boolean } = {}) {
  return z
    .union([z.number(), z.string().trim()])
    .refine((v) => (typeof v === "number" ? Number.isFinite(v) : numeric.test(v)), "Must be a number")
    .transform((v) => new Prisma.Decimal(v))
    .refine((d) => opts.allowNegative || !d.isNegative(), "Must not be negative")
    .refine((d) => !opts.positive || d.greaterThan(0), "Must be greater than zero")
    .refine((d) => d.abs().lessThan("1000000000000"), "Value is too large");
}

export const zMoney = () => decimalSchema();
export const zQty = () => decimalSchema({ positive: true });
export const zSignedQty = () => decimalSchema({ allowNegative: true });
export const zNonNegQty = () => decimalSchema();

export const zId = z.string().trim().min(1).max(64);
export const zOptText = (max = 500) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .nullable()
    .transform((v) => (v === "" ? null : v));

export const zDate = z.coerce.date();

export const paymentMethods = ["CASH", "BKASH", "NAGAD", "CARD", "BANK", "DUE"] as const;
export const zPaymentMethod = z.enum(paymentMethods);

export const pageQuery = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(20)
});

export function paging(q: { page: number; pageSize: number }) {
  return { skip: (q.page - 1) * q.pageSize, take: q.pageSize };
}

export const boolQuery = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform((v) => v === true || v === "true" || v === "1");
