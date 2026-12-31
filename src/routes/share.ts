// Digital invoice and statement links: a secret token gives anyone with the link a read-only view
// (JSON, a mobile-friendly HTML page and the PDF), plus a ready WhatsApp share link (wa.me, free).
import { Router, type Request, type Response } from "express";
import { randomBytes } from "node:crypto";
import { prisma } from "../lib/prisma";
import { notFound } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { requireFeature, hasFeature } from "../services/plans";
import { normalizeBdPhone } from "../lib/sms";
import { stripSensitive } from "../middleware/staffFilter";
import { saleInvoicePdf } from "./exports";
import { customerLedger } from "./parties";
import { logActivity } from "../lib/activity";

const newToken = () => randomBytes(18).toString("base64url");

function baseUrl(req: Request) {
  return (process.env.PUBLIC_API_URL || `${req.protocol}://${req.get("host")}`).replace(/\/$/, "");
}

function whatsappLink(phone: string | null | undefined, text: string) {
  const n = normalizeBdPhone(phone);
  return `https://wa.me/${n ?? ""}?text=${encodeURIComponent(text)}`;
}

function invoiceLinks(req: Request, token: string) {
  const base = `${baseUrl(req)}/api/p/invoice/${token}`;
  return { url: `${base}/view`, jsonUrl: base, pdfUrl: `${base}/pdf` };
}

function statementLinks(req: Request, token: string) {
  const base = `${baseUrl(req)}/api/p/statement/${token}`;
  return { url: `${base}/view`, jsonUrl: base };
}

// ---------------- Authenticated: create / revoke ----------------
export const shareRouter = Router();
shareRouter.use(requireFeature("shareLinks"));

shareRouter.post("/sales/:id", async (req, res) => {
  const businessId = bid(req);
  const sale = await prisma.sale.findFirst({ where: { id: String(req.params.id), businessId }, include: { customer: true, business: true } });
  if (!sale) throw notFound("Sale");
  const token = sale.shareToken ?? newToken();
  if (!sale.shareToken) await prisma.sale.update({ where: { id: sale.id }, data: { shareToken: token } });
  const links = invoiceLinks(req, token);
  const text = `${sale.business.name}\nInvoice ${sale.invoiceNo}: ৳${sale.total}${sale.due.greaterThan(0) ? ` (due ৳${sale.due})` : ""}\n${links.url}`;
  res.json({ token, ...links, whatsappUrl: whatsappLink(sale.customer?.phone, text), message: text });
});

shareRouter.delete("/sales/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const sale = await prisma.sale.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!sale) throw notFound("Sale");
  await prisma.sale.update({ where: { id: sale.id }, data: { shareToken: null } });
  await logActivity(prisma, req, "revoke_link", "sale", sale.id, { invoiceNo: sale.invoiceNo });
  res.status(204).end();
});

shareRouter.post("/customers/:id", async (req, res) => {
  const businessId = bid(req);
  const c = await prisma.customer.findFirst({ where: { id: String(req.params.id), businessId }, include: { business: true } });
  if (!c) throw notFound("Customer");
  const token = c.statementToken ?? newToken();
  if (!c.statementToken) await prisma.customer.update({ where: { id: c.id }, data: { statementToken: token } });
  const links = statementLinks(req, token);
  const text = `${c.business.name}\n${c.name}, your account statement${c.balanceDue.greaterThan(0) ? `: due ৳${c.balanceDue}` : ""}\n${links.url}`;
  res.json({ token, ...links, whatsappUrl: whatsappLink(c.phone, text), message: text });
});

shareRouter.delete("/customers/:id", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const c = await prisma.customer.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!c) throw notFound("Customer");
  await prisma.customer.update({ where: { id: c.id }, data: { statementToken: null } });
  await logActivity(prisma, req, "revoke_link", "customer", c.id, { name: c.name });
  res.status(204).end();
});

// ---------------- Public: view ----------------
export const publicShareRouter = Router();

const businessPublic = { name: true, address: true, phone: true, invoiceFooter: true } as const;

async function loadSharedSale(token: string) {
  const sale = await prisma.sale.findUnique({
    where: { shareToken: token },
    include: { customer: true, business: true, items: { include: { product: true } } }
  });
  // A link stops working when the plan no longer includes it, or the business is suspended
  if (!sale || sale.business.suspended || !(await hasFeature(prisma, sale.businessId, "shareLinks"))) throw notFound("Invoice");
  return sale;
}

function publicSale(sale: Awaited<ReturnType<typeof loadSharedSale>>) {
  return stripSensitive({
    business: { name: sale.business.name, address: sale.business.address, phone: sale.business.phone, invoiceFooter: sale.business.invoiceFooter },
    invoiceNo: sale.invoiceNo,
    date: sale.date,
    customer: sale.customer ? { name: sale.customer.name, phone: sale.customer.phone } : null,
    items: sale.items.map((i) => ({ name: i.product.name, unit: i.product.unit, quantity: i.quantity, unitPrice: i.unitPrice, total: i.total })),
    subtotal: sale.subtotal,
    discount: sale.discount,
    couponCode: sale.couponCode,
    couponDiscount: sale.couponDiscount,
    pointsRedeemed: sale.pointsRedeemed,
    pointsDiscount: sale.pointsDiscount,
    pointsEarned: sale.pointsEarned,
    vat: sale.vat,
    total: sale.total,
    paid: sale.paid,
    due: sale.due,
    paymentMethod: sale.paymentMethod,
    note: sale.note
  }) as Record<string, unknown>;
}

publicShareRouter.get("/invoice/:token", async (req, res) => {
  res.json(publicSale(await loadSharedSale(String(req.params.token))));
});

publicShareRouter.get("/invoice/:token/pdf", async (req, res) => {
  const sale = await loadSharedSale(String(req.params.token));
  const pdf = await saleInvoicePdf(sale);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${sale.invoiceNo}.pdf"`);
  res.send(pdf);
});

const esc = (v: unknown) =>
  String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(title: string, body: string) {
  return `<!doctype html><html lang="bn"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>body{font-family:system-ui,-apple-system,"Noto Sans Bengali",sans-serif;max-width:640px;margin:0 auto;padding:16px;color:#1a1a1a;background:#f6f7f9}
.card{background:#fff;border-radius:12px;padding:16px;box-shadow:0 1px 3px rgba(0,0,0,.08)}h1{font-size:20px;margin:0 0 4px}.muted{color:#666;font-size:13px}
table{width:100%;border-collapse:collapse;margin:12px 0;font-size:14px}th,td{padding:6px 4px;border-bottom:1px solid #eee;text-align:left}td.r,th.r{text-align:right}
.tot td{border:0;padding:3px 4px}.big{font-weight:700;font-size:16px}.due{color:#b42318;font-weight:700}a.btn{display:inline-block;margin-top:12px;padding:8px 14px;background:#1f6feb;color:#fff;border-radius:8px;text-decoration:none}
footer{margin-top:16px;text-align:center;color:#999;font-size:12px}</style></head><body><div class="card">${body}</div><footer>StockSathi</footer></body></html>`;
}

publicShareRouter.get("/invoice/:token/view", async (req, res) => {
  const s = await loadSharedSale(String(req.params.token));
  const rows = s.items
    .map((i) => `<tr><td>${esc(i.product.name)}</td><td class="r">${esc(i.quantity)} ${esc(i.product.unit)}</td><td class="r">${esc(i.unitPrice)}</td><td class="r">${esc(i.total)}</td></tr>`)
    .join("");
  const line = (k: string, v: unknown, cls = "") => `<tr class="${cls}"><td>${esc(k)}</td><td class="r">৳${esc(v)}</td></tr>`;
  const totals = [
    line("Subtotal", s.subtotal),
    s.discount.isZero() ? "" : line(s.couponCode ? `Discount (coupon ${s.couponCode})` : "Discount", s.discount),
    s.vat.isZero() ? "" : line("VAT", s.vat),
    line("Total", s.total, "big"),
    line("Paid", s.paid),
    s.due.isZero() ? "" : line("Due", s.due, "due")
  ].join("");
  const body = `<h1>${esc(s.business.name)}</h1><div class="muted">${esc([s.business.address, s.business.phone].filter(Boolean).join(" · "))}</div>
<p><b>Invoice ${esc(s.invoiceNo)}</b><br><span class="muted">${esc(s.date.toISOString().slice(0, 10))}${s.customer ? ` · ${esc(s.customer.name)}` : ""}</span></p>
<table><tr><th>Item</th><th class="r">Qty</th><th class="r">Price</th><th class="r">Total</th></tr>${rows}</table>
<table class="tot">${totals}</table>${s.pointsEarned ? `<p class="muted">Points earned: ${s.pointsEarned}</p>` : ""}
${s.business.invoiceFooter ? `<p class="muted">${esc(s.business.invoiceFooter)}</p>` : ""}<a class="btn" href="pdf">Download PDF</a>`;
  res.type("html").send(page(`${s.business.name} - ${s.invoiceNo}`, body));
});

async function loadStatement(token: string) {
  const c = await prisma.customer.findUnique({ where: { statementToken: token }, include: { business: { select: { ...businessPublic, suspended: true } } } });
  if (!c || c.business.suspended || !(await hasFeature(prisma, c.businessId, "shareLinks"))) throw notFound("Statement");
  const ledger = await customerLedger(c.businessId, c);
  const recent = ledger.entries.slice(-50);
  return { c, ledger: { ...ledger, entries: recent } };
}

function statementJson(c: Awaited<ReturnType<typeof loadStatement>>["c"], ledger: Awaited<ReturnType<typeof loadStatement>>["ledger"]) {
  return {
    business: { name: c.business.name, address: c.business.address, phone: c.business.phone },
    customer: { name: c.name, phone: c.phone },
    balanceDue: c.balanceDue,
    loyaltyPoints: c.loyaltyPoints,
    entries: ledger.entries.map((e) => ({ date: e.date, type: e.type, refNo: e.refNo, description: e.description, debit: e.debit, credit: e.credit, balance: e.balance }))
  };
}

publicShareRouter.get("/statement/:token", async (req, res) => {
  const { c, ledger } = await loadStatement(String(req.params.token));
  res.json(statementJson(c, ledger));
});

publicShareRouter.get("/statement/:token/view", async (req: Request, res: Response) => {
  const { c, ledger } = await loadStatement(String(req.params.token));
  const rows = ledger.entries
    .map((e) => `<tr><td>${esc(e.date.toISOString().slice(0, 10))}</td><td>${esc(e.description)}</td><td class="r">${e.debit.isZero() ? "" : esc(e.debit)}</td><td class="r">${e.credit.isZero() ? "" : esc(e.credit)}</td><td class="r">${esc(e.balance)}</td></tr>`)
    .join("");
  const body = `<h1>${esc(c.business.name)}</h1><div class="muted">${esc([c.business.address, c.business.phone].filter(Boolean).join(" · "))}</div>
<p><b>${esc(c.name)}</b> — Account statement</p>
<p class="${c.balanceDue.greaterThan(0) ? "due" : ""}">Current due: ৳${esc(c.balanceDue)}</p>${c.loyaltyPoints ? `<p class="muted">Loyalty points: ${c.loyaltyPoints}</p>` : ""}
<table><tr><th>Date</th><th>Details</th><th class="r">Bill</th><th class="r">Paid</th><th class="r">Balance</th></tr>${rows}</table>`;
  res.type("html").send(page(`${c.business.name} - ${c.name}`, body));
});
