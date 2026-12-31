import { Router } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { badRequest, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { boolQuery, pageQuery, paging, zMoney, zOptText, zId } from "../lib/validate";
import { buildLedger, type RawEntry } from "../services/ledger";
import { dec } from "../lib/decimal";

const listQuery = pageQuery.extend({ q: z.string().trim().max(100).optional(), hasDue: boolQuery });

// ---------------- Customers ----------------
export const customersRouter = Router();

const customerFields = {
  name: z.string().trim().min(1).max(120),
  phone: zOptText(30),
  address: zOptText(300),
  creditLimit: zMoney().optional().nullable(),
  priceListId: zId.optional().nullable()
};

async function assertPriceList(businessId: string, id: string | null | undefined) {
  if (!id) return;
  const pl = await prisma.priceList.findFirst({ where: { id, businessId } });
  if (!pl) throw badRequest("Price list not found");
}
const customerCreate = z.object({ ...customerFields, openingBalance: zMoney().optional() });
const customerUpdate = z.object({ ...customerFields, name: customerFields.name.optional() });

customersRouter.get("/", async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.CustomerWhereInput = { businessId: bid(req) };
  if (q.q) where.OR = [{ name: { contains: q.q, mode: "insensitive" } }, { phone: { contains: q.q } }];
  if (q.hasDue) where.balanceDue = { gt: 0 };
  const [items, total] = await Promise.all([
    prisma.customer.findMany({ where, orderBy: { name: "asc" }, ...paging(q) }),
    prisma.customer.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

customersRouter.get("/:id", async (req, res) => {
  const c = await prisma.customer.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!c) throw notFound("Customer");
  res.json(c);
});

customersRouter.post("/", async (req, res) => {
  const data = customerCreate.parse(req.body);
  await assertPriceList(bid(req), data.priceListId);
  const c = await withTx(async (tx) => {
    const created = await tx.customer.create({
      data: {
        businessId: bid(req),
        name: data.name,
        phone: data.phone ?? null,
        address: data.address ?? null,
        creditLimit: data.creditLimit ?? null,
        priceListId: data.priceListId ?? null,
        balanceDue: data.openingBalance ?? 0
      }
    });
    await logActivity(tx, req, "create", "customer", created.id, { name: created.name });
    return created;
  });
  res.status(201).json(c);
});

customersRouter.put("/:id", async (req, res) => {
  const data = customerUpdate.parse(req.body);
  const existing = await prisma.customer.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!existing) throw notFound("Customer");
  if (data.creditLimit !== undefined && req.user!.role === "STAFF") throw badRequest("Only an owner or manager can change a credit limit");
  if (data.priceListId !== undefined && req.user!.role === "STAFF") throw badRequest("Only an owner or manager can change a customer's price list");
  await assertPriceList(existing.businessId, data.priceListId);
  const c = await prisma.customer.update({
    where: { id: existing.id },
    data: { name: data.name, phone: data.phone, address: data.address, creditLimit: data.creditLimit, priceListId: data.priceListId }
  });
  res.json(c);
});

customersRouter.delete("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const existing = await prisma.customer.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!existing) throw notFound("Customer");
  if (!dec(existing.balanceDue).isZero()) throw badRequest("Customer has an outstanding balance and cannot be deleted");
  await withTx(async (tx) => {
    await tx.customer.delete({ where: { id: existing.id } });
    await logActivity(tx, req, "delete", "customer", existing.id, { name: existing.name });
  });
  res.status(204).end();
});

const ledgerQuery = z.object({ from: z.string().optional() });

customersRouter.get("/:id/ledger", async (req, res) => {
  const businessId = bid(req);
  const { from } = ledgerQuery.parse(req.query);
  const c = await prisma.customer.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!c) throw notFound("Customer");
  res.json({ customer: c, ...(await customerLedger(businessId, c, from ? new Date(from) : undefined)) });
});

/** Customer ledger (sales, payments, returns) with running balance. Also used by the public statement link. */
export async function customerLedger(businessId: string, c: { id: string; balanceDue: Prisma.Decimal }, since?: Date) {
  const [sales, payments, returns] = await Promise.all([
    prisma.sale.findMany({ where: { businessId, customerId: c.id } }),
    prisma.payment.findMany({ where: { businessId, customerId: c.id, partyType: "CUSTOMER" } }),
    customerReturns(businessId, c.id)
  ]);
  const entries: RawEntry[] = [
    ...sales.map((s) => ({
      date: s.date,
      type: "SALE",
      refId: s.id,
      refNo: s.invoiceNo,
      description: `Sale ${s.invoiceNo} (total ${s.total}, paid ${s.paid})`,
      debit: s.total,
      credit: s.paid
    })),
    ...payments.map((p) => ({
      date: p.date,
      type: "PAYMENT",
      refId: p.id,
      refNo: null,
      description: `Payment received (${p.method})${p.note ? ` - ${p.note}` : ""}`,
      debit: dec(0),
      credit: p.amount
    })),
    ...returns
  ];
  return buildLedger(entries, c.balanceDue, since);
}

// ---------------- Suppliers ----------------
export const suppliersRouter = Router();

const supplierFields = {
  name: z.string().trim().min(1).max(120),
  phone: zOptText(30),
  email: z.string().trim().email().optional().nullable().or(z.literal("").transform(() => null)),
  address: zOptText(300)
};
const supplierCreate = z.object({
  ...supplierFields,
  leadTimeDays: z.coerce.number().int().min(0).max(365).optional(),
  openingBalance: zMoney().optional()
});
const supplierUpdate = z.object({
  ...supplierFields,
  name: supplierFields.name.optional(),
  leadTimeDays: z.coerce.number().int().min(0).max(365).optional()
});

suppliersRouter.get("/", async (req, res) => {
  const q = listQuery.parse(req.query);
  const where: Prisma.SupplierWhereInput = { businessId: bid(req) };
  if (q.q) where.OR = [{ name: { contains: q.q, mode: "insensitive" } }, { phone: { contains: q.q } }];
  if (q.hasDue) where.balanceDue = { gt: 0 };
  const [items, total] = await Promise.all([
    prisma.supplier.findMany({ where, orderBy: { name: "asc" }, ...paging(q) }),
    prisma.supplier.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

suppliersRouter.get("/:id", async (req, res) => {
  const s = await prisma.supplier.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!s) throw notFound("Supplier");
  res.json(s);
});

suppliersRouter.post("/", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = supplierCreate.parse(req.body);
  const s = await withTx(async (tx) => {
    const created = await tx.supplier.create({
      data: {
        businessId: bid(req),
        name: data.name,
        phone: data.phone ?? null,
        email: data.email ?? null,
        address: data.address ?? null,
        leadTimeDays: data.leadTimeDays ?? 7,
        balanceDue: data.openingBalance ?? 0
      }
    });
    await logActivity(tx, req, "create", "supplier", created.id, { name: created.name });
    return created;
  });
  res.status(201).json(s);
});

suppliersRouter.put("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = supplierUpdate.parse(req.body);
  const existing = await prisma.supplier.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!existing) throw notFound("Supplier");
  const s = await prisma.supplier.update({
    where: { id: existing.id },
    data: { name: data.name, phone: data.phone, email: data.email, address: data.address, leadTimeDays: data.leadTimeDays }
  });
  res.json(s);
});

suppliersRouter.delete("/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const existing = await prisma.supplier.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!existing) throw notFound("Supplier");
  if (!dec(existing.balanceDue).isZero()) throw badRequest("Supplier has an outstanding balance and cannot be deleted");
  await withTx(async (tx) => {
    await tx.supplier.delete({ where: { id: existing.id } });
    await logActivity(tx, req, "delete", "supplier", existing.id, { name: existing.name });
  });
  res.status(204).end();
});

suppliersRouter.get("/:id/ledger", async (req, res) => {
  const businessId = bid(req);
  const { from } = ledgerQuery.parse(req.query);
  const s = await prisma.supplier.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!s) throw notFound("Supplier");
  const [purchases, payments, returns] = await Promise.all([
    prisma.purchase.findMany({ where: { businessId, supplierId: s.id } }),
    prisma.payment.findMany({ where: { businessId, supplierId: s.id, partyType: "SUPPLIER" } }),
    supplierReturns(businessId, s.id)
  ]);
  const entries: RawEntry[] = [
    ...purchases.map((p) => ({
      date: p.date,
      type: "PURCHASE",
      refId: p.id,
      refNo: p.invoiceNo,
      description: `Purchase ${p.invoiceNo} (total ${p.total}, paid ${p.paid})`,
      debit: p.total,
      credit: p.paid
    })),
    ...payments.map((p) => ({
      date: p.date,
      type: "PAYMENT",
      refId: p.id,
      refNo: null,
      description: `Payment made (${p.method})${p.note ? ` - ${p.note}` : ""}`,
      debit: dec(0),
      credit: p.amount
    })),
    ...returns
  ];
  res.json({ supplier: s, ...buildLedger(entries, s.balanceDue, from ? new Date(from) : undefined) });
});

async function customerReturns(businessId: string, customerId: string): Promise<RawEntry[]> {
  const rows = await prisma.saleReturn.findMany({ where: { businessId, customerId } });
  // Goods returned reduce the balance by `amount`; cash handed back (refunded) does not
  return rows.map((r) => ({
    date: r.date,
    type: "SALE_RETURN",
    refId: r.id,
    refNo: r.returnNo,
    description: `Return ${r.returnNo} (value ${r.amount}, refunded ${r.refunded})`,
    debit: r.refunded,
    credit: r.amount
  }));
}

async function supplierReturns(businessId: string, supplierId: string): Promise<RawEntry[]> {
  const rows = await prisma.purchaseReturn.findMany({ where: { businessId, supplierId } });
  return rows.map((r) => ({
    date: r.date,
    type: "PURCHASE_RETURN",
    refId: r.id,
    refNo: r.returnNo,
    description: `Return to supplier ${r.returnNo} (value ${r.amount}, received ${r.received})`,
    debit: r.received,
    credit: r.amount
  }));
}
