import { Router, type Response } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError, notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { bdDateKey } from "../lib/time";
import { type Column, invoicePdf, reportPdf, toCsv } from "../services/exporters";
import { deadStock, profitLoss, range, salesReport, stockReport, topProducts } from "./reports";

export const exportsRouter = Router();

const formatQuery = z.object({ format: z.enum(["csv", "pdf"]).default("csv") });

function send(res: Response, filename: string, format: "csv" | "pdf", body: string | Buffer) {
  res.setHeader("Content-Type", format === "csv" ? "text/csv; charset=utf-8" : "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}.${format}"`);
  res.send(body);
}

const rangeLabel = (from: Date, to: Date) => `${bdDateKey(from)} to ${bdDateKey(new Date(to.getTime() - 1))}`;

interface Built {
  title: string;
  subtitle?: string;
  columns: Column[];
  rows: Record<string, unknown>[];
  summary?: [string, string][];
}

const builders: Record<string, (businessId: string, query: unknown) => Promise<Built>> = {
  sales: async (businessId, query) => {
    const { from, to } = range(query);
    const r = await salesReport(businessId, from, to);
    return {
      title: "Sales report",
      subtitle: rangeLabel(from, to),
      columns: [
        { key: "date", label: "Date", width: 1.3 },
        { key: "count", label: "Invoices", align: "right" },
        { key: "total", label: "Sales", align: "right" },
        { key: "returns", label: "Returns", align: "right" },
        { key: "vat", label: "VAT", align: "right" },
        { key: "due", label: "Due", align: "right" },
        { key: "profit", label: "Profit", align: "right" }
      ],
      rows: r.days,
      summary: [
        ["Invoices", String(r.totals.count)],
        ["Gross sales", String(r.totals.total)],
        ["Returns", String(r.totals.returnsTotal)],
        ["Net sales", String(r.totals.netTotal)],
        ["Profit", String(r.totals.profit)]
      ]
    };
  },
  stock: async (businessId) => {
    const r = await stockReport(businessId);
    return {
      title: "Stock valuation",
      columns: [
        { key: "name", label: "Product", width: 3 },
        { key: "sku", label: "SKU", width: 1.3 },
        { key: "stock", label: "Stock", align: "right" },
        { key: "unit", label: "Unit", width: 0.7 },
        { key: "costPrice", label: "Cost", align: "right" },
        { key: "salePrice", label: "Price", align: "right" },
        { key: "stockValue", label: "Value", align: "right", width: 1.3 }
      ],
      rows: r.items,
      summary: [
        ["Products", String(r.totals.products)],
        ["Stock value (cost)", String(r.totals.stockValue)],
        ["Retail value", String(r.totals.retailValue)]
      ]
    };
  },
  "top-products": async (businessId, query) => {
    const { from, to } = range(query);
    const items = await topProducts(businessId, from, to, 100);
    return {
      title: "Top products",
      subtitle: rangeLabel(from, to),
      columns: [
        { key: "name", label: "Product", width: 3 },
        { key: "sku", label: "SKU", width: 1.3 },
        { key: "quantity", label: "Qty", align: "right" },
        { key: "revenue", label: "Revenue", align: "right" },
        { key: "profit", label: "Profit", align: "right" }
      ],
      rows: items
    };
  },
  "dead-stock": async (businessId, query) => {
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(3650).default(30) }).parse(query);
    const r = await deadStock(businessId, days);
    return {
      title: `Dead stock (no sale in ${days} days)`,
      columns: [
        { key: "name", label: "Product", width: 3 },
        { key: "sku", label: "SKU", width: 1.3 },
        { key: "stock", label: "Stock", align: "right" },
        { key: "stockValue", label: "Value", align: "right" },
        { key: "lastSaleAt", label: "Last sale", width: 1.8 }
      ],
      rows: r.items,
      summary: [["Total value", String(r.totalValue)]]
    };
  },
  "profit-loss": async (businessId, query) => {
    const { from, to } = range(query);
    const r = await profitLoss(businessId, from, to);
    const rows = [
      { item: "Gross sales", amount: r.grossSales },
      { item: "Less: returns", amount: r.returns },
      { item: "Less: VAT collected", amount: r.vat },
      { item: "Revenue", amount: r.revenue },
      { item: "Cost of goods sold", amount: r.costOfGoodsSold },
      { item: "Gross profit", amount: r.grossProfit },
      ...r.expenses.map((e) => ({ item: `Expense: ${e.category}`, amount: e.amount })),
      { item: "Total expenses", amount: r.totalExpenses },
      { item: "Net profit", amount: r.netProfit }
    ];
    return { title: "Profit & loss", subtitle: rangeLabel(from, to), columns: [{ key: "item", label: "Item", width: 3 }, { key: "amount", label: "Amount", align: "right" }], rows };
  },
  expenses: async (businessId, query) => {
    const { from, to } = range(query);
    const items = await prisma.expense.findMany({ where: { businessId, date: { gte: from, lt: to } }, orderBy: { date: "asc" }, include: { category: true } });
    return {
      title: "Expenses",
      subtitle: rangeLabel(from, to),
      columns: [
        { key: "date", label: "Date", width: 1.3 },
        { key: "category", label: "Category", width: 1.5 },
        { key: "method", label: "Method" },
        { key: "note", label: "Note", width: 2.5 },
        { key: "amount", label: "Amount", align: "right" }
      ],
      rows: items.map((e) => ({ date: bdDateKey(e.date), category: e.category?.name ?? "", method: e.method, note: e.note ?? "", amount: e.amount })),
      summary: [["Total", String(items.reduce((a, e) => a + Number(e.amount), 0).toFixed(2))]]
    };
  }
};

exportsRouter.get("/reports/:name", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const name = String(req.params.name);
  const builder = builders[name];
  if (!builder) throw new HttpError(404, `Unknown report. Available: ${Object.keys(builders).join(", ")}`);
  const { format } = formatQuery.parse(req.query);
  const businessId = bid(req);
  const built = await builder(businessId, req.query);
  const filename = `${name}-${bdDateKey(new Date())}`;
  if (format === "csv") return send(res, filename, "csv", toCsv(built.columns, built.rows));
  const business = await prisma.business.findUniqueOrThrow({ where: { id: businessId } });
  send(res, filename, "pdf", await reportPdf({ ...built, business: business.name }));
});

const money = (v: unknown) => `Tk ${String(v)}`;

type SaleForPdf = Prisma.SaleGetPayload<{ include: { customer: true; items: { include: { product: true } }; business: true } }>;

/** Customer-facing invoice PDF (also served by public share links) */
export function saleInvoicePdf(s: SaleForPdf) {
  const items = s.items.map((i) => ({ name: i.product.name, quantity: String(i.quantity), unit: i.product.unit, price: String(i.unitPrice), total: String(i.total) }));
  const totals: [string, string][] = [["Subtotal", money(s.subtotal)]];
  if (!s.couponDiscount.isZero()) totals.push([`Coupon ${s.couponCode ?? ""}`.trim(), money(s.couponDiscount)]);
  if (!s.pointsDiscount.isZero()) totals.push([`Points (${s.pointsRedeemed})`, money(s.pointsDiscount)]);
  const other = s.discount.sub(s.couponDiscount).sub(s.pointsDiscount);
  if (!other.isZero()) totals.push(["Discount", money(other)]);
  if (!s.vat.isZero()) totals.push(["VAT", money(s.vat)]);
  totals.push(["Total", money(s.total)], ["Paid", money(s.paid)]);
  if (!s.due.isZero()) totals.push(["Due", money(s.due)]);
  if (s.pointsEarned) totals.push(["Points earned", String(s.pointsEarned)]);
  return invoicePdf({
    kind: "INVOICE",
    number: s.invoiceNo,
    date: s.date,
    business: s.business,
    party: s.customer ? { label: "Customer", name: s.customer.name, phone: s.customer.phone, address: s.customer.address } : null,
    items,
    totals,
    note: s.note
  });
}

exportsRouter.get("/sales/:id", async (req, res) => {
  const { format } = formatQuery.extend({ format: z.enum(["csv", "pdf"]).default("pdf") }).parse(req.query);
  const businessId = bid(req);
  const s = await prisma.sale.findFirst({
    where: { id: String(req.params.id), businessId },
    include: { customer: true, items: { include: { product: true } }, business: true }
  });
  if (!s) throw notFound("Sale");
  const items = s.items.map((i) => ({ name: i.product.name, quantity: String(i.quantity), unit: i.product.unit, price: String(i.unitPrice), total: String(i.total) }));
  if (format === "csv") {
    return send(res, s.invoiceNo, "csv", toCsv([{ key: "name", label: "Item" }, { key: "quantity", label: "Qty" }, { key: "unit", label: "Unit" }, { key: "price", label: "Price" }, { key: "total", label: "Total" }], items));
  }
  send(res, s.invoiceNo, "pdf", await saleInvoicePdf(s));
});

exportsRouter.get("/purchases/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const businessId = bid(req);
  const p = await prisma.purchase.findFirst({
    where: { id: String(req.params.id), businessId },
    include: { supplier: true, items: { include: { product: true } }, business: true }
  });
  if (!p) throw notFound("Purchase");
  const totals: [string, string][] = [["Subtotal", money(p.subtotal)]];
  if (!p.discount.isZero()) totals.push(["Discount", money(p.discount)]);
  totals.push(["Total", money(p.total)], ["Paid", money(p.paid)], ["Due", money(p.due)]);
  const pdf = await invoicePdf({
    kind: "PURCHASE",
    number: p.invoiceNo,
    date: p.date,
    business: p.business,
    party: p.supplier ? { label: "Supplier", name: p.supplier.name, phone: p.supplier.phone, address: p.supplier.address } : null,
    items: p.items.map((i) => ({ name: i.product.name, quantity: String(i.quantity), unit: i.product.unit, price: String(i.unitCost), total: String(i.total) })),
    totals,
    note: p.note
  });
  send(res, p.invoiceNo, "pdf", pdf);
});
