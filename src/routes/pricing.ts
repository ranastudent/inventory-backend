// Price lists (retail / wholesale / dealer, with quantity breaks), coupons and loyalty points.
import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError, badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zDate, zId, zMoney, zOptText, zQty } from "../lib/validate";
import { dec } from "../lib/decimal";
import { requireFeature } from "../services/plans";
import { checkCoupon, listPrices, pointsEarnedFor } from "../services/pricing";

// ---------------- Price lists ----------------
export const priceListsRouter = Router();
priceListsRouter.use(requireFeature("priceLists"));

const plItem = z.object({ productId: zId, minQty: zQty().optional(), price: zMoney() });
const plCreate = z.object({ name: z.string().trim().min(1).max(60), note: zOptText(300), items: z.array(plItem).max(5000).optional() });
const plUpdate = z.object({ name: z.string().trim().min(1).max(60).optional(), note: zOptText(300), active: z.boolean().optional() });

async function validItems(businessId: string, items: z.infer<typeof plItem>[]) {
  const ids = [...new Set(items.map((i) => i.productId))];
  const n = await prisma.product.count({ where: { businessId, id: { in: ids } } });
  if (n !== ids.length) throw badRequest("Some products were not found");
  const keys = new Set<string>();
  return items.map((i) => {
    const minQty = i.minQty ?? dec(1);
    const k = `${i.productId}:${minQty}`;
    if (keys.has(k)) throw badRequest("The same product and minimum quantity appear twice");
    keys.add(k);
    return { productId: i.productId, minQty, price: i.price };
  });
}

async function plDetail(businessId: string, id: string) {
  const pl = await prisma.priceList.findFirst({ where: { id, businessId }, include: { items: { orderBy: [{ productId: "asc" }, { minQty: "asc" }] }, _count: { select: { customers: true } } } });
  if (!pl) throw notFound("Price list");
  const products = await prisma.product.findMany({ where: { id: { in: pl.items.map((i) => i.productId) } }, select: { id: true, name: true, sku: true, unit: true, salePrice: true } });
  const byId = new Map(products.map((p) => [p.id, p]));
  return { ...pl, items: pl.items.map((i) => ({ ...i, product: byId.get(i.productId) ?? null })) };
}

priceListsRouter.get("/", async (req, res) => {
  res.json(await prisma.priceList.findMany({ where: { businessId: bid(req) }, orderBy: { name: "asc" }, include: { _count: { select: { items: true, customers: true } } } }));
});

priceListsRouter.get("/:id", async (req, res) => {
  res.json(await plDetail(bid(req), String(req.params.id)));
});

priceListsRouter.post("/", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = plCreate.parse(req.body);
  const businessId = bid(req);
  const items = data.items ? await validItems(businessId, data.items) : [];
  const exists = await prisma.priceList.findFirst({ where: { businessId, name: data.name } });
  if (exists) throw new HttpError(409, "A price list with this name exists");
  const pl = await withTx(async (tx) => {
    const created = await tx.priceList.create({ data: { businessId, name: data.name, note: data.note ?? null, items: { create: items } } });
    await logActivity(tx, req, "create", "price_list", created.id, { name: created.name, items: items.length });
    return created;
  });
  res.status(201).json(await plDetail(businessId, pl.id));
});

priceListsRouter.put("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = plUpdate.parse(req.body);
  const businessId = bid(req);
  const pl = await prisma.priceList.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!pl) throw notFound("Price list");
  if (data.name && data.name !== pl.name && (await prisma.priceList.findFirst({ where: { businessId, name: data.name } }))) {
    throw new HttpError(409, "A price list with this name exists");
  }
  await prisma.priceList.update({ where: { id: pl.id }, data });
  res.json(await plDetail(businessId, pl.id));
});

// Replaces all entries of the list
priceListsRouter.put("/:id/items", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const { items } = z.object({ items: z.array(plItem).max(5000) }).parse(req.body);
  const businessId = bid(req);
  const pl = await prisma.priceList.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!pl) throw notFound("Price list");
  const rows = await validItems(businessId, items);
  await withTx(async (tx) => {
    await tx.priceListItem.deleteMany({ where: { priceListId: pl.id } });
    await tx.priceListItem.createMany({ data: rows.map((r) => ({ ...r, priceListId: pl.id })) });
    await logActivity(tx, req, "update_items", "price_list", pl.id, { name: pl.name, items: rows.length });
  });
  res.json(await plDetail(businessId, pl.id));
});

// Assigns customers to this list (customers can also be updated with priceListId)
priceListsRouter.put("/:id/customers", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const { customerIds } = z.object({ customerIds: z.array(zId).max(5000) }).parse(req.body);
  const businessId = bid(req);
  const pl = await prisma.priceList.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!pl) throw notFound("Price list");
  const r = await prisma.customer.updateMany({ where: { businessId, id: { in: customerIds } }, data: { priceListId: pl.id } });
  res.json({ assigned: r.count });
});

priceListsRouter.delete("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const pl = await prisma.priceList.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!pl) throw notFound("Price list");
  await prisma.priceList.delete({ where: { id: pl.id } });
  res.status(204).end();
});

// Prices a cart for a customer (or a given list) before the sale is made
const quoteSchema = z.object({
  customerId: zId.optional(),
  priceListId: zId.optional(),
  items: z.array(z.object({ productId: zId, quantity: zQty() })).min(1).max(500)
});
priceListsRouter.post("/quote", async (req, res) => {
  const data = quoteSchema.parse(req.body);
  const businessId = bid(req);
  let listId = data.priceListId ?? null;
  if (!listId && data.customerId) {
    const c = await prisma.customer.findFirst({ where: { id: data.customerId, businessId } });
    if (!c) throw badRequest("Customer not found");
    listId = c.priceListId;
  }
  const pl = listId ? await prisma.priceList.findFirst({ where: { id: listId, businessId, active: true } }) : null;
  const products = await prisma.product.findMany({ where: { businessId, id: { in: data.items.map((i) => i.productId) } }, select: { id: true, name: true, salePrice: true } });
  const byId = new Map(products.map((p) => [p.id, p]));
  const price = pl ? await listPrices(prisma, pl.id, data.items.map((i) => i.productId)) : null;
  res.json({
    priceList: pl ? { id: pl.id, name: pl.name } : null,
    items: data.items.map((i) => {
      const p = byId.get(i.productId);
      if (!p) throw badRequest("Product not found");
      const listed = price?.(p.id, i.quantity) ?? null;
      const unitPrice = listed ?? p.salePrice;
      return { productId: p.id, name: p.name, quantity: i.quantity, regularPrice: p.salePrice, unitPrice, fromList: listed !== null, total: unitPrice.mul(i.quantity).toDecimalPlaces(2) };
    })
  });
});

// ---------------- Coupons ----------------
export const couponsRouter = Router();
couponsRouter.use(requireFeature("loyalty"));

const couponFields = {
  code: z
    .string()
    .trim()
    .min(2)
    .max(40)
    .regex(/^[A-Za-z0-9_-]+$/, "Use letters, digits, - or _")
    .transform((v) => v.toUpperCase()),
  description: zOptText(200),
  type: z.enum(["PERCENT", "FIXED"]),
  value: zMoney(),
  minAmount: zMoney().optional().nullable(),
  maxDiscount: zMoney().optional().nullable(),
  startsAt: zDate.optional().nullable(),
  endsAt: zDate.optional().nullable(),
  usageLimit: z.number().int().min(1).optional().nullable(),
  active: z.boolean().optional()
};
const couponCreate = z
  .object(couponFields)
  .refine((c) => c.type !== "PERCENT" || c.value.lessThanOrEqualTo(100), { message: "A percent coupon cannot exceed 100", path: ["value"] })
  .refine((c) => !c.startsAt || !c.endsAt || c.startsAt < c.endsAt, { message: "endsAt must be after startsAt", path: ["endsAt"] });
const couponUpdate = z.object({ ...couponFields, code: couponFields.code.optional(), type: couponFields.type.optional(), value: couponFields.value.optional() }).partial();

const couponStatus = (c: { active: boolean; startsAt: Date | null; endsAt: Date | null; usageLimit: number | null; usedCount: number }, now = new Date()) =>
  !c.active ? "inactive" : c.startsAt && c.startsAt > now ? "scheduled" : c.endsAt && c.endsAt < now ? "expired" : c.usageLimit !== null && c.usedCount >= c.usageLimit ? "used_up" : "active";

couponsRouter.get("/", async (req, res) => {
  const q = pageQuery.extend({ status: z.enum(["active", "inactive", "scheduled", "expired", "used_up"]).optional() }).parse(req.query);
  const all = await prisma.coupon.findMany({ where: { businessId: bid(req) }, orderBy: { createdAt: "desc" } });
  const rows = all.map((c) => ({ ...c, status: couponStatus(c) })).filter((c) => !q.status || c.status === q.status);
  const { skip, take } = paging(q);
  res.json({ items: rows.slice(skip, skip + take), total: rows.length, page: q.page, pageSize: q.pageSize });
});

couponsRouter.post("/", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = couponCreate.parse(req.body);
  const businessId = bid(req);
  if (await prisma.coupon.findFirst({ where: { businessId, code: data.code } })) throw new HttpError(409, "A coupon with this code exists");
  const c = await withTx(async (tx) => {
    const created = await tx.coupon.create({ data: { ...data, businessId } });
    await logActivity(tx, req, "create", "coupon", created.id, { code: created.code });
    return created;
  });
  res.status(201).json({ ...c, status: couponStatus(c) });
});

couponsRouter.put("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = couponUpdate.parse(req.body);
  const businessId = bid(req);
  const c = await prisma.coupon.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!c) throw notFound("Coupon");
  if (data.code && data.code !== c.code && (await prisma.coupon.findFirst({ where: { businessId, code: data.code } }))) throw new HttpError(409, "A coupon with this code exists");
  const type = data.type ?? c.type;
  const value = data.value ?? c.value;
  if (type === "PERCENT" && value.greaterThan(100)) throw badRequest("A percent coupon cannot exceed 100");
  const u = await prisma.coupon.update({ where: { id: c.id }, data });
  res.json({ ...u, status: couponStatus(u) });
});

couponsRouter.delete("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const c = await prisma.coupon.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!c) throw notFound("Coupon");
  await prisma.coupon.delete({ where: { id: c.id } });
  res.status(204).end();
});

// Checks a code at the till before the sale
couponsRouter.post("/validate", async (req, res) => {
  const { code, amount } = z.object({ code: z.string().trim().min(1).max(40), amount: zMoney() }).parse(req.body);
  const r = await checkCoupon(prisma, bid(req), code, amount);
  res.json({ valid: true, code: r.coupon.code, type: r.coupon.type, value: r.coupon.value, discount: r.discount, payable: amount.sub(r.discount) });
});

// ---------------- Loyalty ----------------
export const loyaltyRouter = Router();
loyaltyRouter.use(requireFeature("loyalty"));

const loyaltySelect = { loyaltyEnabled: true, loyaltyEarnPer: true, loyaltyPointValue: true, loyaltyMinRedeem: true } as const;

loyaltyRouter.get("/settings", async (req, res) => {
  const b = await prisma.business.findUniqueOrThrow({ where: { id: bid(req) }, select: loyaltySelect });
  res.json({ ...b, example: `Spend ৳${b.loyaltyEarnPer} → 1 point; 1 point = ৳${b.loyaltyPointValue} off` });
});

loyaltyRouter.put("/settings", requireRole("OWNER"), async (req, res) => {
  const data = z
    .object({
      loyaltyEnabled: z.boolean().optional(),
      loyaltyEarnPer: zMoney().optional(),
      loyaltyPointValue: zMoney().optional(),
      loyaltyMinRedeem: z.number().int().min(0).max(1_000_000).optional()
    })
    .parse(req.body);
  if (data.loyaltyEarnPer?.lessThanOrEqualTo(0)) throw badRequest("loyaltyEarnPer must be more than 0");
  const b = await prisma.business.update({ where: { id: bid(req) }, data, select: loyaltySelect });
  await logActivity(prisma, req, "update", "loyalty_settings", bid(req), { enabled: b.loyaltyEnabled });
  res.json(b);
});

loyaltyRouter.get("/customers/:id", async (req, res) => {
  const q = pageQuery.parse(req.query);
  const businessId = bid(req);
  const c = await prisma.customer.findFirst({ where: { id: String(req.params.id), businessId }, select: { id: true, name: true, phone: true, loyaltyPoints: true } });
  if (!c) throw notFound("Customer");
  const b = await prisma.business.findUniqueOrThrow({ where: { id: businessId }, select: loyaltySelect });
  const where: Prisma.LoyaltyTransactionWhereInput = { businessId, customerId: c.id };
  const [items, total] = await Promise.all([
    prisma.loyaltyTransaction.findMany({ where, orderBy: { createdAt: "desc" }, ...paging(q) }),
    prisma.loyaltyTransaction.count({ where })
  ]);
  res.json({ customer: c, pointsValue: dec(c.loyaltyPoints).mul(b.loyaltyPointValue).toDecimalPlaces(2), items, total, page: q.page, pageSize: q.pageSize });
});

loyaltyRouter.post("/customers/:id/adjust", requireRole("OWNER"), async (req, res) => {
  const { points, note } = z.object({ points: z.number().int().refine((v) => v !== 0, "points must not be 0"), note: zOptText(200) }).parse(req.body);
  const businessId = bid(req);
  const c = await prisma.customer.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!c) throw notFound("Customer");
  const after = await withTx(async (tx) => {
    const n = await tx.$executeRaw`UPDATE "Customer" SET "loyaltyPoints" = "loyaltyPoints" + ${points} WHERE "id" = ${c.id} AND "loyaltyPoints" + ${points} >= 0`;
    if (n === 0) throw badRequest(`The customer has only ${c.loyaltyPoints} points`);
    await tx.loyaltyTransaction.create({ data: { businessId, customerId: c.id, type: "ADJUST", points, note: note ?? null } });
    await logActivity(tx, req, "adjust_points", "customer", c.id, { points });
    return tx.customer.findUniqueOrThrow({ where: { id: c.id }, select: { id: true, name: true, loyaltyPoints: true } });
  });
  res.json(after);
});

// Preview: how many points a bill earns
loyaltyRouter.get("/preview", async (req, res) => {
  const { amount } = z.object({ amount: zMoney() }).parse(req.query);
  const b = await prisma.business.findUniqueOrThrow({ where: { id: bid(req) }, select: loyaltySelect });
  res.json({ amount, points: pointsEarnedFor(b, amount) });
});
