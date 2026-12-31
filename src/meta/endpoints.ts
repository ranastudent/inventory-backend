// API contract: the single source for GET /api/meta, GET /api/meta/docs and docs/API.md (npm run docs).
export type Access = "public" | "any" | "OWNER" | "OWNER,MANAGER" | "cron" | "superadmin" | "webhook";

export interface Endpoint {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  phase: number;
  access: Access;
  summary: string;
  query?: string;
  body?: string;
  response?: string;
  notes?: string;
}

const page = "page?=1, pageSize?=20 (max 200)";
const list = (t: string) => `{ items: ${t}[], total, page, pageSize }`;

export const endpoints: Endpoint[] = [
  // ---- Phase 0 ----
  { method: "GET", path: "/health", phase: 0, access: "public", summary: "Liveness", response: "{ status: 'ok', time }" },
  { method: "GET", path: "/health/db", phase: 0, access: "public", summary: "Database readiness", response: "{ status, database }" },
  {
    method: "POST", path: "/api/auth/register", phase: 0, access: "public", summary: "Create a business with its OWNER account",
    body: "{ businessName, name, email, password (min 8), phone? }", response: "{ token, user, business: { id, name } }"
  },
  { method: "POST", path: "/api/auth/login", phase: 0, access: "public", summary: "Log in", body: "{ email, password }", response: "{ token, user, business }" },
  { method: "GET", path: "/api/auth/me", phase: 0, access: "any", summary: "Current user and business", response: "{ user: { id, name, email, role, businessId }, business }" },

  // ---- Phase 1 ----
  { method: "GET", path: "/api/meta", phase: 1, access: "public", summary: "Highest live phase and its endpoints", response: "{ phase, endpoints: Endpoint[] }" },
  { method: "GET", path: "/api/meta/docs", phase: 1, access: "public", summary: "Full API contract (all phases, incl. planned) as JSON + markdown", response: "{ livePhase, conventions, endpoints: Endpoint[], markdown }" },

  { method: "GET", path: "/api/categories", phase: 1, access: "any", summary: "List categories", response: "Category & { productCount }[]" },
  { method: "POST", path: "/api/categories", phase: 1, access: "OWNER,MANAGER", summary: "Create category", body: "{ name }", response: "Category", notes: "409 if the name exists" },
  { method: "PUT", path: "/api/categories/:id", phase: 1, access: "OWNER,MANAGER", summary: "Rename category", body: "{ name }", response: "Category" },
  { method: "DELETE", path: "/api/categories/:id", phase: 1, access: "OWNER,MANAGER", summary: "Delete category (products keep existing, categoryId becomes null)", response: "204" },

  {
    method: "GET", path: "/api/products", phase: 1, access: "any", summary: "List/search products",
    query: `q? (name/sku contains, barcode exact), categoryId?, lowStock?=true, includeInactive?=true, ${page}`,
    response: list("Product & { category, lowStock: boolean }")
  },
  { method: "GET", path: "/api/products/:id", phase: 1, access: "any", summary: "Get product", response: "Product & { category, lowStock }" },
  {
    method: "POST", path: "/api/products", phase: 1, access: "OWNER,MANAGER", summary: "Create product",
    body: "{ name, sku? (auto SKU-000001), barcode?, categoryId?, unit?='pcs', costPrice?, salePrice?, reorderLevel?, openingStock? }",
    response: "Product", notes: "openingStock > 0 writes an OPENING stock movement"
  },
  {
    method: "PUT", path: "/api/products/:id", phase: 1, access: "OWNER,MANAGER", summary: "Update product (partial)",
    body: "{ name?, sku?, barcode?, categoryId?, unit?, costPrice?, salePrice?, reorderLevel?, active? }", response: "Product",
    notes: "stock cannot be edited here: use /adjust, purchases or sales"
  },
  { method: "DELETE", path: "/api/products/:id", phase: 1, access: "OWNER,MANAGER", summary: "Soft delete (active=false)", response: "204" },
  {
    method: "POST", path: "/api/products/:id/adjust", phase: 1, access: "OWNER,MANAGER", summary: "Manual stock adjustment",
    body: "{ quantity (signed, non-zero), note? }", response: "{ product, movement }", notes: "400 if stock would go below zero"
  },
  { method: "GET", path: "/api/products/:id/movements", phase: 1, access: "any", summary: "Stock movement history (newest first)", query: page, response: list("StockMovement") },

  { method: "GET", path: "/api/customers", phase: 1, access: "any", summary: "List customers", query: `q? (name/phone), hasDue?=true, ${page}`, response: list("Customer") },
  { method: "GET", path: "/api/customers/:id", phase: 1, access: "any", summary: "Get customer", response: "Customer" },
  {
    method: "POST", path: "/api/customers", phase: 1, access: "any", summary: "Create customer",
    body: "{ name, phone?, address?, creditLimit? (null = unlimited), openingBalance? (existing baki) }", response: "Customer"
  },
  { method: "PUT", path: "/api/customers/:id", phase: 1, access: "any", summary: "Update customer", body: "{ name?, phone?, address?, creditLimit? (OWNER/MANAGER only) }", response: "Customer" },
  { method: "DELETE", path: "/api/customers/:id", phase: 1, access: "OWNER,MANAGER", summary: "Delete customer (only when balanceDue is 0)", response: "204" },
  {
    method: "GET", path: "/api/customers/:id/ledger", phase: 1, access: "any", summary: "Customer ledger with running balance", query: "from? (ISO date)",
    response: "{ customer, openingBalance, entries: { date, type: SALE|PAYMENT|SALE_RETURN, refId, refNo, description, debit, credit, balance }[], closingBalance }",
    notes: "debit increases what the customer owes; closingBalance == customer.balanceDue"
  },

  { method: "GET", path: "/api/suppliers", phase: 1, access: "any", summary: "List suppliers", query: `q?, hasDue?=true, ${page}`, response: list("Supplier") },
  { method: "GET", path: "/api/suppliers/:id", phase: 1, access: "any", summary: "Get supplier", response: "Supplier" },
  { method: "POST", path: "/api/suppliers", phase: 1, access: "OWNER,MANAGER", summary: "Create supplier", body: "{ name, phone?, email?, address?, openingBalance? }", response: "Supplier" },
  { method: "PUT", path: "/api/suppliers/:id", phase: 1, access: "OWNER,MANAGER", summary: "Update supplier", body: "{ name?, phone?, email?, address? }", response: "Supplier" },
  { method: "DELETE", path: "/api/suppliers/:id", phase: 1, access: "OWNER,MANAGER", summary: "Delete supplier (only when balanceDue is 0)", response: "204" },
  {
    method: "GET", path: "/api/suppliers/:id/ledger", phase: 1, access: "any", summary: "Supplier ledger with running balance", query: "from?",
    response: "{ supplier, openingBalance, entries: { date, type: PURCHASE|PAYMENT|PURCHASE_RETURN, refId, refNo, description, debit, credit, balance }[], closingBalance }",
    notes: "debit increases what we owe the supplier"
  },

  { method: "GET", path: "/api/purchases", phase: 1, access: "OWNER,MANAGER", summary: "List purchases", query: `from?, to? (YYYY-MM-DD, Bangladesh days), supplierId?, ${page}`, response: list("Purchase & { supplier, _count: { items } }") },
  {
    method: "POST", path: "/api/purchases", phase: 1, access: "OWNER,MANAGER", summary: "Record a purchase (stock in)",
    body: "{ supplierId?, date?, items: [{ productId, quantity, unitCost }], discount?, paid? (default = total), method?: PaymentMethod, note? }",
    response: "Purchase & { supplier, items: (PurchaseItem & { product })[] }",
    notes: "Adds stock (PURCHASE movements), sets product.costPrice to the latest unitCost, adds due to supplier.balanceDue (due requires supplierId), invoiceNo PUR-000001 per business"
  },
  { method: "GET", path: "/api/purchases/:id", phase: 1, access: "OWNER,MANAGER", summary: "Purchase detail", response: "Purchase & { supplier, items }" },

  { method: "GET", path: "/api/sales", phase: 1, access: "any", summary: "List sales", query: `from?, to?, customerId?, q? (invoice no), ${page}`, response: list("Sale & { customer, profit, _count }") },
  {
    method: "POST", path: "/api/sales", phase: 1, access: "any", summary: "Create a sale (POS checkout)",
    body: "{ customerId?, items: [{ productId, quantity, unitPrice? (default salePrice) }], discount?, vat? (amount), paid? (default = total), paymentMethod?, note? }",
    response: "Sale & { customer, items, profit, change }",
    notes: "total = subtotal - discount + vat. paid above total is treated as cash tendered: stored paid = total and `change` is returned. 400 on insufficient stock. Any due requires customerId and must fit the customer's creditLimit. invoiceNo INV-000001 per business. costTotal snapshot for profit"
  },
  { method: "GET", path: "/api/sales/:id", phase: 1, access: "any", summary: "Sale detail for printing", response: "Sale & { customer, items: (SaleItem & { product })[], profit, business }" },

  {
    method: "POST", path: "/api/payments", phase: 1, access: "any", summary: "Receive from a customer / pay a supplier",
    body: "{ partyType: 'CUSTOMER'|'SUPPLIER', customerId|supplierId, amount (>0), method?: PaymentMethod (not DUE), date?, note?, allowAdvance?=false }",
    response: "Payment & { customer, supplier }", notes: "Reduces balanceDue. 400 if amount > due unless allowAdvance. STAFF: customer payments only"
  },
  { method: "GET", path: "/api/payments", phase: 1, access: "any", summary: "List payments", query: `partyType?, customerId?, supplierId?, from?, to?, ${page}`, response: list("Payment & { customer, supplier }") },

  {
    method: "GET", path: "/api/dashboard", phase: 1, access: "any", summary: "Dashboard numbers",
    response: "{ todaySales, todaySalesCount, todayProfit, monthSales, monthSalesCount, monthProfit, stockValue, stockRetailValue, lowStockCount, customerDue, customersWithDue, supplierDue, suppliersWithDue, recentSales[], lowStock[], salesLast7Days: { date, total, count, profit }[] }",
    notes: "Days/months are Bangladesh time (UTC+6). STAFF responses omit profit and stockValue"
  },
  {
    method: "GET", path: "/api/reports/sales", phase: 1, access: "OWNER,MANAGER", summary: "Sales report with daily totals", query: "from?, to? (default last 30 days)",
    response: "{ from, to, totals: { count, total, vat, discount, paid, due, costTotal, profit }, days: { date, count, total, vat, due, costTotal, profit }[] }"
  },
  {
    method: "GET", path: "/api/reports/stock", phase: 1, access: "OWNER,MANAGER", summary: "Stock valuation", query: "categoryId?",
    response: "{ items: { id, name, sku, unit, category, stock, reorderLevel, costPrice, salePrice, stockValue, retailValue, lowStock }[], totals: { products, stockValue, retailValue, lowStockCount } }"
  },
  { method: "GET", path: "/api/reports/top-products", phase: 1, access: "OWNER,MANAGER", summary: "Best sellers by revenue", query: "from?, to?, limit?=10", response: "{ from, to, items: { productId, name, sku, unit, quantity, revenue, totalCost, profit }[] }" },
  { method: "GET", path: "/api/reports/dead-stock", phase: 1, access: "OWNER,MANAGER", summary: "In-stock products with no sale in N days", query: "days?=30", response: "{ days, since, items: { id, name, sku, unit, stock, costPrice, lastSaleAt, stockValue }[], totalValue }" },

  { method: "GET", path: "/api/users", phase: 1, access: "OWNER", summary: "List users of the business", response: "{ id, name, email, role, active, createdAt }[]" },
  { method: "POST", path: "/api/users", phase: 1, access: "OWNER", summary: "Create MANAGER/STAFF user", body: "{ name, email, password, role: 'MANAGER'|'STAFF' }", response: "User" },
  { method: "PATCH", path: "/api/users/:id", phase: 1, access: "OWNER", summary: "Change name/role/active/password", body: "{ name?, role?, active?, password? }", response: "User", notes: "The OWNER's role/active cannot be changed" },
  { method: "GET", path: "/api/activity", phase: 1, access: "OWNER,MANAGER", summary: "Activity log", query: `entity?, userId?, ${page}`, response: list("ActivityLog & { userName }") },

  { method: "POST", path: "/api/cron/daily-summary", phase: 1, access: "cron", summary: "Build and send per-business daily summaries", response: "{ job, businesses, results[] }", notes: "Header x-cron-secret: CRON_SECRET" },
  { method: "POST", path: "/api/cron/low-stock", phase: 1, access: "cron", summary: "Send low stock alerts", response: "{ job, businessesAlerted, results[] }", notes: "Header x-cron-secret" },

  // ---- Phase 2 ----
  {
    method: "GET", path: "/api/products/lookup", phase: 2, access: "any", summary: "POS barcode scan: exact barcode match, then SKU", query: "barcode",
    response: "Product & { category, lowStock }", notes: "404 if no active product matches"
  },
  {
    method: "POST", path: "/api/sale-returns", phase: 2, access: "any", summary: "Customer returns goods from a sale",
    body: "{ saleId, items: [{ saleItemId? | productId?, quantity }], refundMethod?: PaymentMethod (not DUE), note? }",
    response: "SaleReturn & { sale, customer, items }",
    notes: "Stock goes back (SALE_RETURN movement). amount = returned qty x price incl. its share of discount/VAT. It first reduces the customer's due (dueAdjusted), the rest is refunded in cash (refunded). Cannot return more than sold minus already returned. returnNo SRET-000001"
  },
  { method: "GET", path: "/api/sale-returns", phase: 2, access: "any", summary: "List sale returns", query: `saleId?, customerId?, from?, to?, ${page}`, response: list("SaleReturn") },
  { method: "GET", path: "/api/sale-returns/:id", phase: 2, access: "any", summary: "Sale return detail", response: "SaleReturn & { sale, customer, items }" },
  {
    method: "POST", path: "/api/purchase-returns", phase: 2, access: "OWNER,MANAGER", summary: "Return goods to the supplier",
    body: "{ purchaseId, items: [{ purchaseItemId? | productId?, quantity }], note? }", response: "PurchaseReturn & { purchase, supplier, items }",
    notes: "Stock goes out (PURCHASE_RETURN, must be in stock). Reduces supplier due first (dueAdjusted), the rest is cash received back (received). returnNo PRET-000001"
  },
  { method: "GET", path: "/api/purchase-returns", phase: 2, access: "OWNER,MANAGER", summary: "List purchase returns", query: `purchaseId?, supplierId?, from?, to?, ${page}`, response: list("PurchaseReturn") },
  { method: "GET", path: "/api/purchase-returns/:id", phase: 2, access: "OWNER,MANAGER", summary: "Purchase return detail", response: "PurchaseReturn" },

  { method: "GET", path: "/api/expense-categories", phase: 2, access: "OWNER,MANAGER", summary: "List expense categories", response: "ExpenseCategory[]" },
  { method: "POST", path: "/api/expense-categories", phase: 2, access: "OWNER,MANAGER", summary: "Create expense category", body: "{ name }", response: "ExpenseCategory" },
  { method: "PUT", path: "/api/expense-categories/:id", phase: 2, access: "OWNER,MANAGER", summary: "Rename expense category", body: "{ name }", response: "ExpenseCategory" },
  { method: "DELETE", path: "/api/expense-categories/:id", phase: 2, access: "OWNER,MANAGER", summary: "Delete expense category (expenses keep existing, uncategorized)", response: "204" },
  { method: "GET", path: "/api/expenses", phase: 2, access: "OWNER,MANAGER", summary: "List expenses", query: `from?, to?, categoryId?, ${page}`, response: "{ items: (Expense & { category })[], total, page, pageSize, sum }" },
  { method: "GET", path: "/api/expenses/:id", phase: 2, access: "OWNER,MANAGER", summary: "Get expense", response: "Expense & { category }" },
  { method: "POST", path: "/api/expenses", phase: 2, access: "OWNER,MANAGER", summary: "Record an expense (rent, salary, bills...)", body: "{ amount (>0), categoryId?, date?, method?, note? }", response: "Expense & { category }" },
  { method: "PUT", path: "/api/expenses/:id", phase: 2, access: "OWNER,MANAGER", summary: "Update expense", body: "{ amount?, categoryId?, date?, method?, note? }", response: "Expense" },
  { method: "DELETE", path: "/api/expenses/:id", phase: 2, access: "OWNER,MANAGER", summary: "Delete expense", response: "204" },

  {
    method: "GET", path: "/api/reports/profit-loss", phase: 2, access: "OWNER,MANAGER", summary: "Profit & loss statement", query: "from?, to?",
    response: "{ from, to, grossSales, returns, discount, vat, revenue, costOfGoodsSold, grossProfit, expenses: { categoryId, category, amount }[], totalExpenses, netProfit }",
    notes: "revenue = gross sales - returns - VAT. Sales report totals and dashboard profit are also net of returns from Phase 2 (new fields: returnsCount, returnsTotal, netTotal; daily rows: returns, netTotal)"
  },
  {
    method: "GET", path: "/api/reports/reorder", phase: 2, access: "OWNER,MANAGER", summary: "Statistical reorder suggestions (no AI needed)", query: "days?=30 (history), coverDays?=14",
    response: "{ method, days, coverDays, count, drafts: { supplierId, supplierName, total, lines: { productId, name, sku, unit, stock, reorderLevel, avgDailySales, stdDailySales, daysOfStockLeft, leadTimeDays, safetyStock, reorderPoint, quantity, unitCost, lineTotal, reason }[] }[] }",
    notes: "Each draft maps to POST /api/purchases { supplierId, items: lines -> { productId, quantity, unitCost } } after a human approves it"
  },

  {
    method: "GET", path: "/api/export/reports/:name", phase: 2, access: "OWNER,MANAGER", summary: "Download a report as CSV or PDF",
    query: "name = sales | stock | top-products | dead-stock | profit-loss | expenses; format=csv|pdf (default csv); from?, to?, days?",
    response: "file (text/csv with UTF-8 BOM, or application/pdf)", notes: "Use fetch with the Authorization header and save the blob"
  },
  { method: "GET", path: "/api/export/sales/:id", phase: 2, access: "any", summary: "Sale invoice PDF (or CSV of lines)", query: "format=pdf|csv (default pdf)", response: "file", notes: "Bangla product names render with Noto Sans Bengali" },
  { method: "GET", path: "/api/export/purchases/:id", phase: 2, access: "OWNER,MANAGER", summary: "Purchase invoice PDF", response: "application/pdf" },

  { method: "GET", path: "/api/settings", phase: 2, access: "any", summary: "Business settings", response: "{ id, name, phone, address, currency, vatPercent, invoiceFooter, language: 'bn'|'en', aiDailyLimit }" },
  {
    method: "PUT", path: "/api/settings", phase: 2, access: "OWNER", summary: "Update business settings",
    body: "{ name?, phone?, address?, vatPercent? (0-100), invoiceFooter?, language?: 'bn'|'en' }", response: "Settings",
    notes: "When a sale omits `vat`, VAT = (subtotal - discount) x vatPercent / 100"
  },
  { method: "PUT", path: "/api/suppliers/:id", phase: 2, access: "OWNER,MANAGER", summary: "Supplier gains leadTimeDays (days from order to delivery, default 7)", body: "{ leadTimeDays? } (in addition to the Phase 1 fields; also accepted on POST)", response: "Supplier" },

  { method: "GET", path: "/api/ai/status", phase: 2, access: "any", summary: "AI availability and today's usage", response: "{ available, limit, usedToday, models: { fast, smart } }", notes: "All /api/ai/* return 503 { error } when the server has no ANTHROPIC_API_KEY, and 429 when the business's daily AI limit is used up" },
  {
    method: "POST", path: "/api/ai/chat", phase: 2, access: "any", summary: "Business assistant (Bangla or English), answers from live data via read-only tools",
    body: "{ message, history?: { role: 'user'|'assistant', content }[] (max 20) }", response: "{ reply, toolsUsed: { name, input }[], model }",
    notes: "Never invents numbers; STAFF gets no cost/profit data. Counts 1 against the daily AI limit"
  },
  { method: "GET", path: "/api/ai/daily-summary", phase: 2, access: "OWNER,MANAGER", summary: "Today's numbers plus an AI-written summary", query: "lang?=bn|en (default: settings.language)", response: "{ date, language, data: DailySummary, summary, model }" },
  {
    method: "GET", path: "/api/ai/reorder-suggestions", phase: 2, access: "OWNER,MANAGER", summary: "Reorder suggestions (statistical) with an AI explanation", query: "days?, coverDays?, lang?",
    response: "/api/reports/reorder response & { explanation, model, approval }", notes: "Quantities come from statistics, the AI only explains. Drafts need human approval"
  }
];

export const conventions = [
  "Base URL: https://stocksathi-api.onrender.com. JSON in and out.",
  "Auth: `Authorization: Bearer <token>` from /api/auth/login or /register. Every business route is scoped to the token's business.",
  "Money and quantities are returned as Decimal STRINGS (e.g. \"120.50\", \"3.000\"). Send them as numbers or numeric strings.",
  "Dates are ISO-8601 UTC strings. `from`/`to` query values accept YYYY-MM-DD, interpreted as Bangladesh (UTC+6) calendar days; `to` is inclusive.",
  "Lists return { items, total, page, pageSize } unless noted.",
  "Errors: { error: string, details?: any } with 400 (validation/business rule), 401, 403 (role), 404, 409 (duplicate), 429 (limit), 503 (feature not configured).",
  "Roles: OWNER > MANAGER > STAFF. STAFF responses never include cost/profit fields (costPrice, unitCost, costTotal, profit, stockValue, ...).",
  "PaymentMethod: CASH | BKASH | NAGAD | CARD | BANK | DUE. MovementType: OPENING | PURCHASE | SALE | ADJUSTMENT | SALE_RETURN | PURCHASE_RETURN | TRANSFER_IN | TRANSFER_OUT."
];
