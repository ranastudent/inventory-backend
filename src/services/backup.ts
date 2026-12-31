// Full data export of one business (JSON or Excel). Secrets are never included: password hashes,
// 2FA secrets, API key hashes, webhook secrets, courier credentials and chat channel tokens.
import ExcelJS from "exceljs";
import { prisma } from "../lib/prisma";

const omit = <T extends Record<string, unknown>>(row: T, keys: string[]) => {
  const out: Record<string, unknown> = { ...row };
  for (const k of keys) delete out[k];
  return out;
};

export const BACKUP_VERSION = 1;

export async function buildBackup(businessId: string) {
  const b = { businessId };
  const [business, users] = await Promise.all([
    prisma.business.findUniqueOrThrow({ where: { id: businessId } }),
    prisma.user.findMany({ where: b })
  ]);
  const t = {
    categories: () => prisma.category.findMany({ where: b }),
    suppliers: () => prisma.supplier.findMany({ where: b }),
    customers: () => prisma.customer.findMany({ where: b }),
    products: () => prisma.product.findMany({ where: b }),
    warehouses: () => prisma.warehouse.findMany({ where: b }),
    productStock: () => prisma.productStock.findMany({ where: { product: b } }),
    productBatches: () => prisma.productBatch.findMany({ where: b }),
    productSerials: () => prisma.productSerial.findMany({ where: b }),
    stockMovements: () => prisma.stockMovement.findMany({ where: b }),
    stockTransfers: () => prisma.stockTransfer.findMany({ where: b, include: { items: true } }),
    purchases: () => prisma.purchase.findMany({ where: b, include: { items: true } }),
    purchaseReturns: () => prisma.purchaseReturn.findMany({ where: b, include: { items: true } }),
    sales: () => prisma.sale.findMany({ where: b, include: { items: { include: { batches: true } } } }),
    saleReturns: () => prisma.saleReturn.findMany({ where: b, include: { items: true } }),
    payments: () => prisma.payment.findMany({ where: b }),
    expenseCategories: () => prisma.expenseCategory.findMany({ where: b }),
    expenses: () => prisma.expense.findMany({ where: b }),
    purchaseOrders: () => prisma.purchaseOrder.findMany({ where: b, include: { items: true } }),
    stockCounts: () => prisma.stockCount.findMany({ where: b, include: { items: true } }),
    priceLists: () => prisma.priceList.findMany({ where: b, include: { items: true } }),
    coupons: () => prisma.coupon.findMany({ where: b }),
    loyaltyTransactions: () => prisma.loyaltyTransaction.findMany({ where: b }),
    accounts: () => prisma.account.findMany({ where: b }),
    cashEntries: () => prisma.cashEntry.findMany({ where: b }),
    dayCloses: () => prisma.dayClose.findMany({ where: b }),
    installmentPlans: () => prisma.installmentPlan.findMany({ where: b, include: { installments: true } }),
    shipments: () => prisma.shipment.findMany({ where: b }),
    orderRequests: () => prisma.orderRequest.findMany({ where: b }),
    chatConversations: () => prisma.chatConversation.findMany({ where: b, include: { messages: true } }),
    alerts: () => prisma.alert.findMany({ where: b }),
    smsLogs: () => prisma.smsLog.findMany({ where: b }),
    activityLog: () => prisma.activityLog.findMany({ where: b }),
    sequences: () => prisma.sequence.findMany({ where: b }),
    prescriptions: async () =>
      (await prisma.prescription.findMany({ where: b })).map((p) => ({ ...omit(p, ["image"]), hasImage: !!p.image }))
  };
  const tables: Record<string, unknown[]> = {};
  // Sequential: keeps the database connection pool free for other requests
  for (const [name, load] of Object.entries(t)) tables[name] = await load();
  tables.users = users.map((u) => omit(u, ["passwordHash", "totpSecret", "totpPending", "recoveryCodes", "totpLastStep", "twoFactorFailures", "twoFactorLockedUntil"]));
  const counts = Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length]));
  return {
    format: "stocksathi-backup",
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    business: omit(business, ["demoIpHash"]),
    counts,
    excluded: "Password hashes, 2FA secrets, API keys, webhook secrets, courier credentials, chat channel tokens, login sessions and prescription images",
    tables
  };
}

type Col = { header: string; key: string; width?: number };
const sheetCols = (keys: string[]): Col[] => keys.map((k) => ({ header: k, key: k, width: Math.min(40, Math.max(10, k.length + 4)) }));

/** The main lists as an Excel workbook, for opening in Excel / Google Sheets */
export async function buildBackupXlsx(businessId: string) {
  const data = await buildBackup(businessId);
  const wb = new ExcelJS.Workbook();
  wb.creator = "StockSathi";
  const flat = (rows: unknown[]) =>
    rows.map((r) => Object.fromEntries(Object.entries(r as Record<string, unknown>).filter(([, v]) => !Array.isArray(v) && (v === null || typeof v !== "object" || v instanceof Date || (v as { toFixed?: unknown }).toFixed)).map(([k, v]) => [k, v instanceof Date ? v : v === null ? null : typeof v === "object" ? String(v) : v])));
  const add = (name: string, rows: unknown[]) => {
    const f = flat(rows);
    const ws = wb.addWorksheet(name);
    if (!f.length) return;
    ws.columns = sheetCols(Object.keys(f[0]));
    ws.addRows(f);
    ws.getRow(1).font = { bold: true };
  };
  const tb = data.tables;
  add("Products", tb.products);
  add("Customers", tb.customers);
  add("Suppliers", tb.suppliers);
  add("Sales", tb.sales);
  add("Sale items", (tb.sales as { items: unknown[] }[]).flatMap((s) => s.items));
  add("Purchases", tb.purchases);
  add("Purchase items", (tb.purchases as { items: unknown[] }[]).flatMap((p) => p.items));
  add("Payments", tb.payments);
  add("Expenses", tb.expenses);
  add("Stock movements", tb.stockMovements);
  add("Cashbook", tb.cashEntries);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
