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

  { method: "GET", path: "/api/ai/status", phase: 2, access: "any", summary: "AI availability and today's usage", response: "{ available, provider: gemini|anthropic, limit, usedToday, models: { fast, smart } }", notes: "All /api/ai/* return 503 { error } when the server has no AI key (GEMINI_API_KEY or ANTHROPIC_API_KEY), and 429 when the business's daily AI limit is used up" },
  {
    method: "POST", path: "/api/ai/chat", phase: 2, access: "any", summary: "Business assistant (Bangla or English), answers from live data via read-only tools",
    body: "{ message, history?: { role: 'user'|'assistant', content }[] (max 20) }", response: "{ reply, toolsUsed: { name, input }[], model }",
    notes: "Never invents numbers; STAFF gets no cost/profit data. Counts 1 against the daily AI limit"
  },
  { method: "GET", path: "/api/ai/daily-summary", phase: 2, access: "OWNER,MANAGER", summary: "Today's numbers plus an AI-written summary", query: "lang?=bn|en (default: settings.language)", response: "{ date, language, data: DailySummary, summary, model }" },
  {
    method: "GET", path: "/api/ai/reorder-suggestions", phase: 2, access: "OWNER,MANAGER", summary: "Reorder suggestions (statistical) with an AI explanation", query: "days?, coverDays?, lang?",
    response: "/api/reports/reorder response & { explanation, model, approval }", notes: "Quantities come from statistics, the AI only explains. Drafts need human approval"
  },

  // ---- Phase 3 ----
  {
    method: "GET", path: "/api/warehouses", phase: 3, access: "any", summary: "Warehouses/branches with totals",
    response: "(Warehouse & { isDefault, productCount, units, stockValue })[]",
    notes: "A default warehouse \"Main\" is created automatically and holds all stock that existed before. Sales, purchases, adjustments and returns use the default warehouse unless warehouseId is sent"
  },
  { method: "POST", path: "/api/warehouses", phase: 3, access: "OWNER,MANAGER", summary: "Create warehouse/branch", body: "{ name, address? }", response: "Warehouse" },
  { method: "PUT", path: "/api/warehouses/:id", phase: 3, access: "OWNER,MANAGER", summary: "Rename / deactivate", body: "{ name?, address?, active? }", response: "Warehouse", notes: "400 when deactivating the default warehouse or one that still holds stock" },
  { method: "POST", path: "/api/warehouses/:id/default", phase: 3, access: "OWNER", summary: "Make this the default warehouse", response: "Warehouse & { isDefault: true }" },
  { method: "GET", path: "/api/warehouses/:id/stock", phase: 3, access: "any", summary: "Stock held in one warehouse", query: `q?, ${page}`, response: "{ warehouse, items: (Product & { quantity })[], total, page, pageSize }" },
  {
    method: "GET", path: "/api/products/:id/stock", phase: 3, access: "any", summary: "Per-warehouse stock, batches and serial count of a product",
    response: "{ productId, name, total, warehouses: { warehouseId, name, active, quantity }[], batches: { id, batchNo, expiryDate, quantity, warehouseId }[], serialsInStock? }"
  },
  { method: "GET", path: "/api/transfers", phase: 3, access: "OWNER,MANAGER", summary: "Stock transfers", query: `from?, to?, warehouseId?, ${page}`, response: list("Transfer") },
  { method: "GET", path: "/api/transfers/:id", phase: 3, access: "OWNER,MANAGER", summary: "Transfer detail", response: "Transfer & { fromWarehouse, toWarehouse, items[] }" },
  {
    method: "POST", path: "/api/transfers", phase: 3, access: "OWNER,MANAGER", summary: "Move stock between warehouses (TRF-000001)",
    body: "{ fromWarehouseId, toWarehouseId, date?, note?, items: { productId, quantity, serials?: string[] }[] }", response: "Transfer",
    notes: "Writes TRANSFER_OUT + TRANSFER_IN movements; batches move first-expiry-first; serial-tracked products need their serials. 400 if the source lacks stock"
  },
  {
    method: "POST", path: "/api/products", phase: 3, access: "OWNER,MANAGER", summary: "Product create gains tracking and opening-stock placement",
    body: "Phase 1 fields + { trackBatch?, trackSerial?, warehouseId?, batchNo?, expiryDate?, serials?: string[] }", response: "Product",
    notes: "trackBatch: stock is kept in batches with expiry dates. trackSerial: every unit needs a unique serial/IMEI (quantity must be whole and equal the number of serials). The same flags are accepted on PUT; trackSerial can only be turned on while stock is 0"
  },
  {
    method: "POST", path: "/api/products/:id/adjust", phase: 3, access: "OWNER,MANAGER", summary: "Adjustment gains warehouse, batch and serials",
    body: "{ quantity (signed), note?, warehouseId?, batchId? (negative only), batchNo?, expiryDate? (positive only), serials? }", response: "{ product, movement }",
    notes: "Negative adjustments of serial-tracked products mark the serials DEFECTIVE. Large adjustments raise a LARGE_ADJUSTMENT alert"
  },
  {
    method: "POST", path: "/api/purchases", phase: 3, access: "OWNER,MANAGER", summary: "Purchase gains warehouse, batches and serials",
    body: "Phase 1 body + { warehouseId?, items[].batchNo?, items[].expiryDate?, items[].serials? }", response: "Purchase (items include batches and serials)",
    notes: "Each line of a trackBatch product creates a batch (batchNo defaults to the invoice number)"
  },
  {
    method: "POST", path: "/api/sales", phase: 3, access: "any", summary: "Sale gains warehouse, batch choice and serials",
    body: "Phase 1 body + { warehouseId?, items[].batchId?, items[].serials? }", response: "Sale (items[].batches: { quantity, batch: { batchNo, expiryDate } }[], items[].serials)",
    notes: "Batches are picked first-expiry-first-out; expired batches are never sold (400 explains how many units are expired). Selling below cost raises a SALE_BELOW_COST alert"
  },
  {
    method: "POST", path: "/api/sale-returns", phase: 3, access: "any", summary: "Returns gain serials", body: "items[].serials? (required for serial-tracked products)",
    response: "SaleReturn", notes: "Units go back to the sale's warehouse and the batches they were sold from. The same applies to /api/purchase-returns (serials become RETURNED_TO_SUPPLIER)"
  },
  { method: "GET", path: "/api/products/:id/variants", phase: 3, access: "any", summary: "Variants of a base product", response: "{ parent: Product, totalStock, variants: Product[] }" },
  {
    method: "POST", path: "/api/products/:id/variants", phase: 3, access: "OWNER,MANAGER", summary: "Add a size/colour variant (a product of its own with parentId)",
    body: "{ attributes: { size?: 'M', colour?: 'Red', ... }, name?, sku?, barcode?, costPrice?, salePrice?, reorderLevel?, openingStock?, warehouseId?, batchNo?, expiryDate?, serials? }",
    response: "Product & { parentId, attributes }",
    notes: "Name defaults to \"Parent (M, Red)\", SKU to PARENTSKU-M-RED; prices and category come from the parent. 400 for duplicate attributes. GET /api/products accepts parentId= and baseOnly=true"
  },
  { method: "GET", path: "/api/batches", phase: 3, access: "any", summary: "Batches", query: `productId?, warehouseId?, inStock?=true, ${page}`, response: list("Batch & { product, warehouse }") },
  { method: "GET", path: "/api/batches/near-expiry", phase: 3, access: "any", summary: "Batches in stock that expire within N days (or already expired)", query: "days?=30", response: "{ days, count, expiredCount, items: (Batch & { product, daysLeft, expired })[] }" },
  { method: "GET", path: "/api/serials", phase: 3, access: "any", summary: "Serial/IMEI numbers", query: `q?, productId?, status? = IN_STOCK|SOLD|RETURNED_TO_SUPPLIER|DEFECTIVE, ${page}`, response: list("Serial & { product, warehouse }") },
  { method: "GET", path: "/api/serials/:serial", phase: 3, access: "any", summary: "Warranty check: history of one serial/IMEI", response: "{ serial, status, product, warehouse, soldAt, purchase: { invoiceNo, date, supplier } | null, sale: { invoiceNo, date, customer, unitPrice } | null }" },
  {
    method: "GET", path: "/api/alerts", phase: 3, access: "OWNER,MANAGER", summary: "Anomaly and expiry alerts", query: `unread?=true, type?, severity?=INFO|WARNING|CRITICAL, ${page}`,
    response: "{ items: Alert[], total, unread, page, pageSize }",
    notes: "Types: SALE_BELOW_COST, LARGE_ADJUSTMENT, ODD_HOUR_ACTIVITY, NEAR_EXPIRY, EXPIRED_STOCK. Thresholds are in settings"
  },
  { method: "POST", path: "/api/alerts/:id/read", phase: 3, access: "OWNER,MANAGER", summary: "Mark one alert read", response: "Alert" },
  { method: "POST", path: "/api/alerts/read-all", phase: 3, access: "OWNER,MANAGER", summary: "Mark all alerts read", response: "{ updated }" },
  {
    method: "POST", path: "/api/sms/due-reminder/:customerId", phase: 3, access: "OWNER,MANAGER", summary: "Send a due-reminder SMS to one customer now",
    response: "SmsLog { to, message, provider, delivered, error }", notes: "SMS goes through the configured gateway; in the default log mode nothing is sent but the message is logged"
  },
  { method: "GET", path: "/api/sms/logs", phase: 3, access: "OWNER,MANAGER", summary: "SMS history", query: `customerId?, ${page}`, response: list("SmsLog") },
  {
    method: "PUT", path: "/api/settings", phase: 3, access: "OWNER", summary: "Settings gain reminder and alert thresholds",
    body: "{ dueReminderDays? (0 = off, default 7), largeAdjustmentValue? (৳, 0 = off, default 5000), oddHourStart?, oddHourEnd? (0-23 Bangladesh time, default 23-6) }",
    response: "Settings (also includes defaultWarehouseId)"
  },
  { method: "POST", path: "/api/cron/due-reminders", phase: 3, access: "cron", summary: "Automatic due reminders: SMS each customer with due at most once every dueReminderDays", response: "{ job, businesses, results }" },
  { method: "POST", path: "/api/cron/expiry-alerts", phase: 3, access: "cron", summary: "Create NEAR_EXPIRY / EXPIRED_STOCK alerts (one per batch per week)", response: "{ job, businesses, results }" },
  {
    method: "POST", path: "/api/ai/scan-invoice", phase: 3, access: "OWNER,MANAGER", summary: "Read a photo of a purchase invoice/memo into a draft purchase",
    body: "{ image: base64 (jpeg/png/webp), mediaType?, supplierId? }",
    response: "{ scanned, supplier, lines: { scannedName, quantity, unitCost, match: { productId, name, score } | null }[], warnings, draft, requiresApproval: true }",
    notes: "Saves nothing. After the user checks it, send `draft` to POST /api/purchases. 422 if the image is not a readable memo"
  },
  {
    method: "POST", path: "/api/import/products/preview", phase: 3, access: "OWNER,MANAGER", summary: "Preview a CSV/Excel product import",
    body: "{ csv?: text, file?: base64 (.xlsx or .csv), filename?, mapping?: { name: 'Header', costPrice: 'Header', ... }, useAi? }",
    response: "{ headers, mapping, mappedBy: 'heuristic'|'ai'|'manual', rows: { row, name, ..., status: 'new'|'duplicate'|'error', errors, duplicateOf? }[], summary }",
    notes: "Columns are matched by name (English and Bangla headers; Bangla digits are understood). When headers are unclear and AI is configured, the AI proposes the mapping. Fields: name, sku, barcode, category, unit, costPrice, salePrice, stock, reorderLevel. Duplicates: same barcode, SKU or name, or repeated in the file. Max 2000 rows"
  },
  {
    method: "POST", path: "/api/import/products/commit", phase: 3, access: "OWNER,MANAGER", summary: "Import the products",
    body: "preview body + { onDuplicate?: 'skip'|'update' (default skip), warehouseId? }", response: "{ created, updated, skipped, summary, mappedBy }",
    notes: "Missing categories are created; stock becomes an OPENING movement. Rows with errors are skipped"
  },

  // ---- Phase 4 ----
  { method: "GET", path: "/api/plans", phase: 4, access: "public", summary: "Plan catalogue (FREE / BASIC / PRO) with prices and limits", response: "{ id, name, priceBdtPerMonth, limits: { products, users, warehouses, salesPerMonth, aiPerDay, smsPerMonth, shipmentsPerMonth, chatMessagesPerMonth } }[] (null = unlimited)" },
  {
    method: "GET", path: "/api/plan", phase: 4, access: "any", summary: "This business's plan, limits and current usage",
    response: "{ plan, effectivePlan, planExpiresAt, expired, limits, usage: { products, users, warehouses, salesPerMonth, smsPerMonth, shipmentsPerMonth, chatMessagesPerMonth, aiToday }, upgradeContact }",
    notes: "Going over a limit returns 402 { error, details: { plan, limit, used, key } }. An expired paid plan falls back to FREE limits. A suspended business gets 403 on every business route"
  },
  { method: "GET", path: "/api/admin/stats", phase: 4, access: "superadmin", summary: "Platform totals", response: "{ businesses, suspended, users, salesThisMonth, activeLast7Days, byPlan, payingBusinesses, estimatedMrrBdt }", notes: "Super admins are the users whose e-mail is in the SUPERADMIN_EMAILS server variable; everyone else gets 403" },
  { method: "GET", path: "/api/admin/businesses", phase: 4, access: "superadmin", summary: "All businesses", query: `q? (name or user e-mail), plan?, suspended?=true|false, ${page}`, response: list("{ id, name, plan, effectivePlan, planExpiresAt, suspended, owner: { name, email }, counts: { users, products, sales } }") },
  { method: "GET", path: "/api/admin/businesses/:id", phase: 4, access: "superadmin", summary: "Business detail with usage", response: "Business & { users[], effectivePlan, limits, usage }" },
  { method: "PUT", path: "/api/admin/businesses/:id", phase: 4, access: "superadmin", summary: "Change plan, expiry, suspension or AI limit", body: "{ plan?: FREE|BASIC|PRO, planExpiresAt?: ISO date | null, suspended?, aiDailyLimit? }", response: "Business & { effectivePlan, limits }" },

  { method: "GET", path: "/api/couriers", phase: 4, access: "any", summary: "Courier providers and whether this business uses them live or in mock mode", response: "{ id: 'steadfast'|'pathao', name, mode: 'live'|'mock', credentialFields, updatedAt }[]" },
  {
    method: "PUT", path: "/api/couriers/:provider", phase: 4, access: "OWNER", summary: "Save courier API credentials (switches that provider to live mode)",
    body: "steadfast: { apiKey, secretKey, baseUrl? }; pathao: { clientId, clientSecret, username, password, storeId, baseUrl? }", response: "{ id, name, mode: 'live' }",
    notes: "Credentials are never returned. DELETE /api/couriers/:provider removes them (back to mock mode)"
  },
  {
    method: "POST", path: "/api/shipments", phase: 4, access: "OWNER,MANAGER", summary: "Book a courier consignment (order → consignment)",
    body: "{ provider: 'steadfast'|'pathao', saleId?, recipientName?, recipientPhone?, recipientAddress, codAmount?, note? }",
    response: "Shipment { id, provider, mock, consignmentId, trackingCode, status, providerStatus, recipient*, codAmount, charge, events[] }",
    notes: "With saleId, name/phone default to the sale's customer and codAmount to the sale's due. 409 if the sale already has an active shipment. Mock mode (no credentials) needs no network: each refresh moves the status one step"
  },
  { method: "GET", path: "/api/shipments", phase: 4, access: "any", summary: "Shipments", query: `status? = PENDING|PICKED_UP|IN_TRANSIT|DELIVERED|RETURNED|CANCELLED, provider?, saleId?, ${page}`, response: list("Shipment & { sale }") },
  { method: "GET", path: "/api/shipments/:id", phase: 4, access: "any", summary: "Shipment with status history", response: "Shipment" },
  { method: "POST", path: "/api/shipments/:id/refresh", phase: 4, access: "any", summary: "Fetch the latest status from the courier", response: "Shipment" },
  { method: "POST", path: "/api/shipments/:id/cancel", phase: 4, access: "OWNER,MANAGER", summary: "Cancel a shipment that is not picked up yet", response: "Shipment" },
  { method: "POST", path: "/api/webhooks/courier/:provider", phase: 4, access: "webhook", summary: "Courier status push", body: "{ consignment_id, status } (Steadfast) or { consignment_id, order_status } (Pathao)", response: "{ received, matched, status }", notes: "Requires `Authorization: Bearer <COURIER_WEBHOOK_SECRET>` (or x-webhook-secret); 503 when the server has no secret" },

  {
    method: "GET", path: "/api/chatbot/settings", phase: 4, access: "OWNER,MANAGER", summary: "Chatbot settings and the URLs to paste into Meta / the website",
    response: "{ enabled, greeting, channelKey, verifyToken, messengerConfigured, whatsappConfigured, urls: { messengerWebhook, whatsappWebhook, webChat } }"
  },
  { method: "PUT", path: "/api/chatbot/settings", phase: 4, access: "OWNER", summary: "Update chatbot settings", body: "{ enabled?, greeting?, messengerPageToken?, whatsappToken?, whatsappPhoneNumberId?, regenerateKey? }", response: "settings", notes: "Tokens are write-only. Without tokens replies are stored but not delivered (log mode)" },
  { method: "GET", path: "/api/chatbot/conversations", phase: 4, access: "any", summary: "Chat inbox", query: `handoff?=true|false, channel?=WEB|MESSENGER|WHATSAPP, ${page}`, response: list("Conversation & { lastMessage, _count: { orderRequests } }") },
  { method: "GET", path: "/api/chatbot/conversations/:id", phase: 4, access: "any", summary: "Conversation with messages and its order requests", response: "Conversation & { messages: { direction, sender: customer|bot|staff, text, createdAt }[], orderRequests[] }" },
  { method: "POST", path: "/api/chatbot/conversations/:id/reply", phase: 4, access: "any", summary: "Reply as the shop (keeps the bot quiet unless release=true)", body: "{ text, release? }", response: "{ delivered, error, handoff }" },
  { method: "POST", path: "/api/chatbot/conversations/:id/release", phase: 4, access: "any", summary: "Hand the conversation back to the bot", response: "Conversation" },
  { method: "GET", path: "/api/order-requests", phase: 4, access: "any", summary: "Orders customers placed through the chatbot", query: `status?=PENDING|CONFIRMED|REJECTED, ${page}`, response: list("OrderRequest { source, customerName, phone, address, items: { productId, name, quantity, unitPrice, inStock }[], estimatedTotal, status, saleId }") },
  { method: "GET", path: "/api/order-requests/:id", phase: 4, access: "any", summary: "Order request", response: "OrderRequest" },
  {
    method: "POST", path: "/api/order-requests/:id/confirm", phase: 4, access: "OWNER,MANAGER", summary: "Confirm: creates the sale (and the customer from the phone number)",
    body: "{ items?: { productId, quantity, unitPrice? }[] (override), customerId?, paid?, paymentMethod?, discount?, note?, notifyCustomer?=true }", response: "{ orderRequestId, status, sale, notified }",
    notes: "paid defaults to the full total, send paid: 0 for cash-on-delivery due. Then book delivery with POST /api/shipments { saleId }"
  },
  { method: "POST", path: "/api/order-requests/:id/reject", phase: 4, access: "OWNER,MANAGER", summary: "Reject (the customer is told)", body: "{ reason?, notifyCustomer?=true }", response: "OrderRequest" },
  { method: "GET", path: "/api/public/chat/:key", phase: 4, access: "public", summary: "Website chat widget: shop name and status", response: "{ shop, enabled, greeting }" },
  {
    method: "POST", path: "/api/public/chat/:key", phase: 4, access: "public", summary: "Website chat widget: send a customer message",
    body: "{ sessionId (8-100 chars, random per visitor), message, name?, phone? }", response: "{ reply: string | null, intent, handoff }",
    notes: "Intents: greeting, product (price + stock from live data, never cost), order (creates an order request, then asks for phone/address), order_details, handoff (a person takes over; the bot stays silent), ai (free-form answer when AI is configured), unknown. reply is null while a person handles the chat"
  },
  { method: "GET", path: "/api/public/chat/:key/messages", phase: 4, access: "public", summary: "Website chat widget: poll for replies typed by the shop", query: "sessionId, after? (ISO time)", response: "{ handoff, messages: { direction, sender, text, createdAt }[] }" },
  { method: "GET", path: "/api/webhooks/messenger/:key", phase: 4, access: "webhook", summary: "Meta webhook verification (also /api/webhooks/whatsapp/:key)", query: "hub.mode=subscribe, hub.verify_token, hub.challenge", response: "hub.challenge as text, or 403" },
  {
    method: "POST", path: "/api/webhooks/messenger/:key", phase: 4, access: "webhook", summary: "Messenger messages in (WhatsApp Cloud API: POST /api/webhooks/whatsapp/:key)",
    body: "Meta webhook payload", response: "{ received, handled }", notes: "When META_APP_SECRET is set on the server, X-Hub-Signature-256 is verified (401 if wrong)"
  },

  {
    method: "POST", path: "/api/voice/draft-sale", phase: 4, access: "any", summary: "Transcribed voice (Bangla/English) → draft sale",
    body: "{ text, useAi? }", response: "{ text, parsedBy: 'heuristic'|'ai', customer, items: { productId, name, unit, quantity, unitPrice, heard, score }[], payment: { mode: due|cash|partial|null, amount, method }, unmatched, warnings, estimatedSubtotal, draft, requiresApproval: true }",
    notes: "Speech-to-text runs on the phone; send the text. Understands Bangla digits and number words (দুই, দেড়, আধা...), units (কেজি, লিটার, টা, গ্রাম, ডজন), the customer (\"রহিমকে\") and payment (বাকি, নগদ, বিকাশ, \"২০০ টাকা দিয়েছে\"). Saves nothing: send `draft` to POST /api/sales after review. 422 if no product is recognised"
  },
  {
    method: "GET", path: "/api/forecast", phase: 4, access: "any", summary: "Demand forecast for the best-selling products", query: "history?=56 (days, 14-365), horizon?=14 (1-90), limit?=20",
    response: "{ history, horizon, items: { product, method, level, trend, trendPerDay, seasonality: { Sun..Sat }, total, daysOfCover, stockoutDate }[], stockoutSoon[] }"
  },
  {
    method: "GET", path: "/api/forecast/products/:id", phase: 4, access: "any", summary: "Daily forecast for one product", query: "history?, horizon?",
    response: "{ product, history: { date, units }[], days: { date, units, low, high }[] (80% band), level, trend, seasonality, total, daysOfCover, stockoutDate }",
    notes: "14-day moving average with a damped trend and Bangladesh weekday seasonality (needs 2+ weeks of sales)"
  },

  // ---- Phase 5 ---- (feature per plan in brackets; 402 { details: { plan, feature, requiredPlan } } when not included)
  {
    method: "GET", path: "/api/plans", phase: 5, access: "public", summary: "Plans now list included features",
    response: "{ id, name, priceBdtPerMonth, limits, features: Feature[] }[]",
    notes: "Features: shareLinks, stockCount, cashbook, labels (FREE+); purchaseOrders, priceLists, loyalty (incl. coupons), installments, advancedReports (BASIC+); apiAccess (PRO). GET /api/plan also returns `features`"
  },
  {
    method: "POST", path: "/api/share/sales/:id", phase: 5, access: "any", summary: "Public invoice link for a sale (+ WhatsApp share link) [shareLinks]",
    response: "{ token, url (HTML page), jsonUrl, pdfUrl, whatsappUrl (wa.me with the customer's number), message }", notes: "Idempotent: returns the same token until revoked"
  },
  { method: "DELETE", path: "/api/share/sales/:id", phase: 5, access: "OWNER,MANAGER", summary: "Revoke an invoice link", response: "204" },
  {
    method: "POST", path: "/api/share/customers/:id", phase: 5, access: "any", summary: "Public account-statement link for a customer [shareLinks]",
    response: "{ token, url, jsonUrl, whatsappUrl, message }"
  },
  { method: "DELETE", path: "/api/share/customers/:id", phase: 5, access: "OWNER,MANAGER", summary: "Revoke a statement link", response: "204" },
  {
    method: "GET", path: "/api/p/invoice/:token", phase: 5, access: "public", summary: "Shared invoice (JSON). Also /view (mobile HTML page) and /pdf",
    response: "{ business, invoiceNo, date, customer: { name, phone }, items: { name, unit, quantity, unitPrice, total }[], subtotal, discount, couponCode, couponDiscount, pointsRedeemed, pointsDiscount, pointsEarned, vat, total, paid, due, paymentMethod, note }",
    notes: "Never includes cost or profit. 404 when revoked, the plan lost the feature, or the business is suspended"
  },
  {
    method: "GET", path: "/api/p/statement/:token", phase: 5, access: "public", summary: "Shared customer statement (JSON). Also /view (HTML)",
    response: "{ business, customer: { name, phone }, balanceDue, loyaltyPoints, entries: { date, type, refNo, description, debit, credit, balance }[] (last 50) }"
  },

  { method: "GET", path: "/api/purchase-orders", phase: 5, access: "OWNER,MANAGER", summary: "List purchase orders [purchaseOrders]", query: `status?=DRAFT|APPROVED|SENT|PARTIAL|RECEIVED|CANCELLED, supplierId?, ${page}`, response: list("PurchaseOrder & { supplier, _count: { items } }") },
  {
    method: "GET", path: "/api/purchase-orders/:id", phase: 5, access: "OWNER,MANAGER", summary: "Purchase order detail",
    response: "PurchaseOrder & { supplier, purchases: { id, invoiceNo, date, total, due }[], items: { productId, product, quantity, unitCost, receivedQty, remainingQty, lineTotal }[] }"
  },
  {
    method: "POST", path: "/api/purchase-orders", phase: 5, access: "OWNER,MANAGER", summary: "Create a draft (PO-000001)",
    body: "{ supplierId?, warehouseId?, expectedDate?, note?, items: { productId, quantity, unitCost? (default: product cost) }[] }", response: "PurchaseOrder detail"
  },
  {
    method: "POST", path: "/api/purchase-orders/from-reorder", phase: 5, access: "OWNER,MANAGER", summary: "Draft orders from reorder suggestions, one per supplier",
    body: "{ days?, coverDays?, supplierId?, productIds? }", response: "{ created: PurchaseOrder detail[] }", notes: "400 if nothing needs reordering"
  },
  { method: "PUT", path: "/api/purchase-orders/:id", phase: 5, access: "OWNER,MANAGER", summary: "Edit a draft (items replace all lines)", body: "same as POST, all optional", response: "PurchaseOrder detail" },
  { method: "DELETE", path: "/api/purchase-orders/:id", phase: 5, access: "OWNER,MANAGER", summary: "Delete a draft", response: "204" },
  { method: "POST", path: "/api/purchase-orders/:id/approve", phase: 5, access: "OWNER", summary: "Approve a draft", response: "PurchaseOrder detail" },
  {
    method: "POST", path: "/api/purchase-orders/:id/send", phase: 5, access: "OWNER,MANAGER", summary: "Mark as sent; returns the supplier message",
    response: "{ purchaseOrder, message, whatsappUrl, mailto }", notes: "PDF for the supplier: GET /api/purchase-orders/:id/pdf"
  },
  { method: "GET", path: "/api/purchase-orders/:id/pdf", phase: 5, access: "OWNER,MANAGER", summary: "Purchase order PDF", response: "application/pdf" },
  {
    method: "POST", path: "/api/purchase-orders/:id/receive", phase: 5, access: "OWNER,MANAGER", summary: "Receive goods (partial or full): creates a purchase",
    body: "{ items?: { productId, quantity, unitCost?, batchNo?, expiryDate?, serials? }[] (omit = everything remaining), date?, discount?, paid?, method?, note? }",
    response: "{ purchaseOrder, purchase }", notes: "Status becomes PARTIAL or RECEIVED. 400 when receiving more than ordered"
  },
  { method: "POST", path: "/api/purchase-orders/:id/cancel", phase: 5, access: "OWNER,MANAGER", summary: "Cancel (not once fully received)", response: "PurchaseOrder detail" },

  { method: "GET", path: "/api/stock-counts", phase: 5, access: "any", summary: "List stock counts [stockCount]", query: `status?=OPEN|COMPLETED|CANCELLED, ${page}`, response: list("StockCount") },
  {
    method: "POST", path: "/api/stock-counts", phase: 5, access: "OWNER,MANAGER", summary: "Open a count (CNT-000001) for a warehouse",
    body: "{ warehouseId?, categoryId?, productIds?, note? }", response: "StockCount detail", notes: "One open count per warehouse"
  },
  {
    method: "GET", path: "/api/stock-counts/:id", phase: 5, access: "any", summary: "Count with variance",
    response: "StockCount & { warehouse, items: { productId, product, currentQty, expectedQty, countedQty, difference, valueDifference, countedAt }[], summary: { totalProducts, counted, remaining, withDifference, shortValue, excessValue, netValue } }",
    notes: "expectedQty is the warehouse stock when the product was first counted, so sales during the count are not differences"
  },
  { method: "POST", path: "/api/stock-counts/:id/scan", phase: 5, access: "any", summary: "Scan to count (mobile)", body: "{ barcode | productId, quantity?=1, mode?=add|set }", response: "{ product, countedQty, expectedQty }" },
  { method: "PUT", path: "/api/stock-counts/:id/items", phase: 5, access: "any", summary: "Set counted quantities", body: "{ items: { productId, countedQty }[] }", response: "StockCount detail" },
  { method: "DELETE", path: "/api/stock-counts/:id/items/:productId", phase: 5, access: "any", summary: "Clear one counted value", response: "204" },
  {
    method: "POST", path: "/api/stock-counts/:id/complete", phase: 5, access: "OWNER,MANAGER", summary: "Finish; apply differences as adjustments",
    body: "{ apply?=true, note? }", response: "StockCount detail & { adjusted: { productId, name, quantity }[], skipped: { productId, name, difference, reason }[] }",
    notes: "Serial-tracked products are skipped (adjust them with serial numbers)"
  },
  { method: "POST", path: "/api/stock-counts/:id/cancel", phase: 5, access: "OWNER,MANAGER", summary: "Cancel an open count", response: "204" },

  { method: "GET", path: "/api/price-lists", phase: 5, access: "any", summary: "Price lists [priceLists]", response: "PriceList & { _count: { items, customers } }[]" },
  { method: "GET", path: "/api/price-lists/:id", phase: 5, access: "any", summary: "Price list with entries", response: "PriceList & { items: { productId, product, minQty, price }[] }" },
  {
    method: "POST", path: "/api/price-lists", phase: 5, access: "OWNER,MANAGER", summary: "Create (e.g. Wholesale, Dealer)",
    body: "{ name, note?, items?: { productId, minQty?=1, price }[] }", response: "PriceList detail", notes: "Quantity breaks: the entry with the highest minQty not above the quantity applies"
  },
  { method: "PUT", path: "/api/price-lists/:id", phase: 5, access: "OWNER,MANAGER", summary: "Rename / activate", body: "{ name?, note?, active? }", response: "PriceList detail" },
  { method: "PUT", path: "/api/price-lists/:id/items", phase: 5, access: "OWNER,MANAGER", summary: "Replace all entries", body: "{ items: { productId, minQty?, price }[] }", response: "PriceList detail" },
  { method: "PUT", path: "/api/price-lists/:id/customers", phase: 5, access: "OWNER,MANAGER", summary: "Assign customers", body: "{ customerIds }", response: "{ assigned }", notes: "Customers also accept priceListId on POST/PUT /api/customers (owner/manager)" },
  { method: "DELETE", path: "/api/price-lists/:id", phase: 5, access: "OWNER,MANAGER", summary: "Delete", response: "204" },
  {
    method: "POST", path: "/api/price-lists/quote", phase: 5, access: "any", summary: "Price a cart for a customer before selling",
    body: "{ customerId? | priceListId?, items: { productId, quantity }[] }", response: "{ priceList, items: { productId, name, quantity, regularPrice, unitPrice, fromList, total }[] }"
  },
  {
    method: "POST", path: "/api/sales", phase: 5, access: "any", summary: "Sales gain price lists, coupons and loyalty",
    body: "Phase 1-3 body + { couponCode?, redeemPoints? }",
    response: "Sale & { couponCode, couponDiscount, pointsRedeemed, pointsDiscount, pointsEarned }",
    notes: "Without unitPrice, the customer's price list price applies. discount = manual + coupon + points. Points are earned on total excluding VAT; returns take back earned points. Every sale, payment, purchase, expense and return also writes a cashbook entry"
  },

  { method: "GET", path: "/api/coupons", phase: 5, access: "any", summary: "Coupons [loyalty]", query: `status?=active|inactive|scheduled|expired|used_up, ${page}`, response: list("Coupon & { status }") },
  {
    method: "POST", path: "/api/coupons", phase: 5, access: "OWNER,MANAGER", summary: "Create a coupon (code is upper-cased)",
    body: "{ code, description?, type: PERCENT|FIXED, value, minAmount?, maxDiscount?, startsAt?, endsAt?, usageLimit?, active? }", response: "Coupon & { status }"
  },
  { method: "PUT", path: "/api/coupons/:id", phase: 5, access: "OWNER,MANAGER", summary: "Update a coupon", body: "any POST field", response: "Coupon & { status }" },
  { method: "DELETE", path: "/api/coupons/:id", phase: 5, access: "OWNER,MANAGER", summary: "Delete a coupon", response: "204" },
  { method: "POST", path: "/api/coupons/validate", phase: 5, access: "any", summary: "Check a code at the till", body: "{ code, amount }", response: "{ valid, code, type, value, discount, payable }", notes: "400 with the reason when it cannot be used" },
  { method: "GET", path: "/api/loyalty/settings", phase: 5, access: "any", summary: "Loyalty settings [loyalty]", response: "{ loyaltyEnabled, loyaltyEarnPer, loyaltyPointValue, loyaltyMinRedeem, example }" },
  { method: "PUT", path: "/api/loyalty/settings", phase: 5, access: "OWNER", summary: "Update loyalty settings", body: "{ loyaltyEnabled?, loyaltyEarnPer? (taka per point), loyaltyPointValue? (taka per point), loyaltyMinRedeem? }", response: "settings" },
  { method: "GET", path: "/api/loyalty/customers/:id", phase: 5, access: "any", summary: "Customer points and history", query: page, response: "{ customer: { id, name, phone, loyaltyPoints }, pointsValue, items: LoyaltyTransaction (EARN|REDEEM|RETURN|ADJUST)[], total, page, pageSize }" },
  { method: "POST", path: "/api/loyalty/customers/:id/adjust", phase: 5, access: "OWNER", summary: "Add or remove points", body: "{ points (non-zero integer), note? }", response: "{ id, name, loyaltyPoints }" },
  { method: "GET", path: "/api/loyalty/preview", phase: 5, access: "any", summary: "Points a bill would earn", query: "amount", response: "{ amount, points }" },

  { method: "GET", path: "/api/cashbook/accounts", phase: 5, access: "any", summary: "Money accounts and balances [cashbook]", response: "{ items: Account { id, name, type: CASH|BKASH|NAGAD|CARD|BANK, isDefault, openingBalance, balance, active }[], total }", notes: "A default account per payment method is created on first use" },
  { method: "POST", path: "/api/cashbook/accounts", phase: 5, access: "OWNER", summary: "Add an account (e.g. a second bank)", body: "{ name, type, openingBalance?, isDefault? }", response: "Account" },
  { method: "PUT", path: "/api/cashbook/accounts/:id", phase: 5, access: "OWNER", summary: "Rename / deactivate / make default / set opening balance", body: "{ name?, active?, isDefault?: true, openingBalance? (money held before the cashbook started; shifts the balance) }", response: "Account" },
  {
    method: "GET", path: "/api/cashbook/entries", phase: 5, access: "OWNER,MANAGER", summary: "Cashbook entries",
    query: `accountId?, from?, to?, refType? (SALE|PAYMENT|PURCHASE|EXPENSE|SALE_RETURN|PURCHASE_RETURN|MANUAL|TRANSFER|DAY_CLOSE), direction?=IN|OUT, ${page}`,
    response: "{ items: CashEntry & { account }[], total, page, pageSize, totalIn, totalOut, net, opening, closing (opening/closing only with accountId) }"
  },
  { method: "POST", path: "/api/cashbook/entries", phase: 5, access: "OWNER,MANAGER", summary: "Manual entry (capital in, owner withdrawal...)", body: "{ accountId, direction: IN|OUT, amount, note, date? }", response: "CashEntry" },
  { method: "POST", path: "/api/cashbook/transfer", phase: 5, access: "OWNER,MANAGER", summary: "Move money between accounts (e.g. bKash → Bank)", body: "{ fromAccountId, toAccountId, amount, note?, date? }", response: "{ from, to, amount }" },
  {
    method: "GET", path: "/api/cashbook/day-close", phase: 5, access: "any", summary: "End-of-day figures for an account (default Cash, today)",
    query: "accountId?, date?=YYYY-MM-DD", response: "{ account, date, opening, expected, breakdown: { refType, direction, count, amount }[], closed: DayClose | null }"
  },
  {
    method: "POST", path: "/api/cashbook/day-close", phase: 5, access: "any", summary: "Close the day with the counted cash",
    body: "{ accountId?, date?, counted, note?, adjust?=true }", response: "DayClose & { status: matched|short|over }",
    notes: "With adjust, the difference is booked (DAY_CLOSE entry) so the book matches the drawer. 409 if already closed"
  },
  { method: "GET", path: "/api/cashbook/day-closes", phase: 5, access: "OWNER,MANAGER", summary: "Past day closings", query: `accountId?, ${page}`, response: list("DayClose & { account }") },

  {
    method: "POST", path: "/api/installments", phase: 5, access: "OWNER,MANAGER", summary: "Split a customer's due into installments [installments]",
    body: "{ customerId, saleId?, totalAmount? (default: sale due or customer due), count (2-60), frequency?=MONTHLY|WEEKLY|BIWEEKLY|DAILY, startDate?, note? }",
    response: "InstallmentPlan view", notes: "Cannot exceed the due not already in another active plan"
  },
  {
    method: "GET", path: "/api/installments", phase: 5, access: "any", summary: "Installment plans", query: `status?=ACTIVE|COMPLETED|CANCELLED, customerId?, ${page}`,
    response: list("InstallmentPlan & { customer, installments: { seq, dueDate, amount, paidAmount, status: PENDING|PARTIAL|PAID, overdue, remaining }[], paidAmount, remainingAmount, nextDue, overdueCount, overdueAmount }")
  },
  { method: "GET", path: "/api/installments/due", phase: 5, access: "any", summary: "Overdue and due-soon installments", query: "days?=7", response: "{ items: { installmentId, planId, customer, seq, dueDate, remaining, overdue, daysLate }[], overdueTotal }" },
  { method: "GET", path: "/api/installments/:id", phase: 5, access: "any", summary: "Plan detail", response: "InstallmentPlan view" },
  {
    method: "POST", path: "/api/installments/:id/pay", phase: 5, access: "any", summary: "Take an installment payment",
    body: "{ amount, method?, note?, date? }", response: "{ payment, allocated: { installmentId, seq, amount }[], unallocated, plan }",
    notes: "Customer payments through POST /api/payments are also applied to the earliest unpaid installments"
  },
  { method: "POST", path: "/api/installments/:id/cancel", phase: 5, access: "OWNER,MANAGER", summary: "Cancel a plan (the due stays)", response: "InstallmentPlan view" },

  { method: "GET", path: "/api/labels/layouts", phase: 5, access: "any", summary: "Label sheet layouts [labels]", response: "{ id, description, perPage, widthMm, heightMm }[]" },
  {
    method: "POST", path: "/api/labels", phase: 5, access: "any", summary: "Barcode label PDF (Code 128)",
    body: "{ items: { productId, copies?=1 }[], layout?=a4-3x8|a4-4x10|a4-5x13|roll-50x30|roll-38x25, showName?=true, showPrice?=true, showBusiness?=false, skip?=0 }",
    response: "application/pdf (header X-Label-Count)", notes: "Uses the product barcode, or the SKU when it has none. `skip` reuses a partly used sheet"
  },

  { method: "GET", path: "/api/reports/hourly", phase: 5, access: "OWNER,MANAGER", summary: "Sales by hour and weekday [advancedReports]", query: "from?, to?", response: "{ hours: { hour, sales, revenue, profit }[24], heatmap: { day, hours: number[24], revenue }[7], busiestHours, bestDay }" },
  {
    method: "GET", path: "/api/reports/staff", phase: 5, access: "OWNER,MANAGER", summary: "Sales and commission per staff member", query: "from?, to?",
    response: "{ items: { user, sales, revenue, returns, netRevenue, discountGiven, dueGiven, averageSale, profit, commissionPercent, commission }[], totalCommission }",
    notes: "Commission = % of sales excluding VAT, after returns. Set the rate with PATCH /api/users/:id { commissionPercent }"
  },
  {
    method: "GET", path: "/api/reports/margins", phase: 5, access: "OWNER,MANAGER", summary: "Profit margin per product", query: "from?, to?, categoryId?, sort?=profit|margin|revenue|lowMargin",
    response: "{ items: { product, quantitySold, revenue, cost, profit, marginPercent, currentMarginPercent, currentMarkupPercent }[], totals, lossMaking }"
  },
  {
    method: "GET", path: "/api/reports/abc", phase: 5, access: "OWNER,MANAGER", summary: "ABC analysis", query: "from?, to? (default 90 days), by?=revenue|profit, a?=80, b?=15",
    response: "{ by, thresholds, summary: { class, products, productSharePercent, value, stockValue }[], items: { product, quantitySold, revenue, profit, stockValue, class, sharePercent, cumulativePercent }[], advice }"
  },
  {
    method: "GET", path: "/api/reports/vat", phase: 5, access: "OWNER,MANAGER", summary: "VAT collected and refunded", query: "from?, to?",
    response: "{ currentVatPercent, months: { month, sales, grossSales, taxableValue, vatCollected, vatRefunded, netVat }[], totals, split: { withVat, withoutVat } }"
  },
  { method: "PATCH", path: "/api/users/:id", phase: 5, access: "OWNER", summary: "Users gain commissionPercent", body: "Phase 1 fields + { commissionPercent? (0-100) }", response: "User" },

  // ---- Phase 6 ----
  {
    method: "POST", path: "/api/auth/login", phase: 6, access: "public", summary: "Log in (two-step aware)", body: "{ email, password }",
    response: "{ token, user: { ..., twoFactorEnabled }, business: { id, name, businessType, isDemo, demoExpiresAt } } | { twoFactorRequired: true, challengeToken, expiresInSeconds: 300 }",
    notes: "When two-step login is on, show a 6-digit code box and call POST /api/auth/login/2fa. register also accepts businessType?=GENERAL|PHARMACY. Every login is a session (see /api/auth/sessions)."
  },
  {
    method: "POST", path: "/api/auth/login/2fa", phase: 6, access: "public", summary: "Second step of login", body: "{ challengeToken, code (6 digits from the app, or a recovery code) }",
    response: "{ token, user, business, recoveryCodesLeft? }", notes: "401 wrong code or expired step; 429 after 5 wrong codes (15 minutes). A code works only once."
  },
  { method: "GET", path: "/api/auth/2fa", phase: 6, access: "any", summary: "Two-step login status", response: "{ enabled, recoveryCodesLeft, setupPending }" },
  {
    method: "POST", path: "/api/auth/2fa/setup", phase: 6, access: "any", summary: "Start two-step login setup",
    response: "{ secret, otpauthUri }", notes: "Show otpauthUri as a QR code for Google Authenticator / Microsoft Authenticator / Authy, plus the secret for typing. Not active until enable."
  },
  { method: "POST", path: "/api/auth/2fa/enable", phase: 6, access: "any", summary: "Confirm setup with a code", body: "{ code }", response: "{ enabled: true, recoveryCodes: string[10] }", notes: "Show the recovery codes once and ask the user to write them down. Other sessions are logged out." },
  { method: "POST", path: "/api/auth/2fa/disable", phase: 6, access: "any", summary: "Turn off two-step login", body: "{ password, code }", response: "{ enabled: false }" },
  { method: "POST", path: "/api/auth/2fa/recovery-codes", phase: 6, access: "any", summary: "New recovery codes (old ones stop working)", body: "{ code }", response: "{ recoveryCodes }" },
  { method: "GET", path: "/api/auth/sessions", phase: 6, access: "any", summary: "Devices I am logged in on", response: "{ id, device, ip, createdAt, lastSeenAt, expiresAt, current }[]" },
  { method: "DELETE", path: "/api/auth/sessions/:id", phase: 6, access: "any", summary: "Log out one device", response: "204" },
  { method: "POST", path: "/api/auth/sessions/revoke-others", phase: 6, access: "any", summary: "Log out all other devices", response: "{ revoked }" },
  { method: "POST", path: "/api/auth/logout", phase: 6, access: "any", summary: "Log out this device (the token stops working)", response: "204" },
  { method: "POST", path: "/api/auth/change-password", phase: 6, access: "any", summary: "Change my password; other devices are logged out", body: "{ currentPassword (omit when user.hasPassword is false), newPassword (min 8) }", response: "{ changed, otherSessionsEnded }" },
  { method: "GET", path: "/api/users/:id/sessions", phase: 6, access: "OWNER", summary: "A member's devices", response: "Session[]" },
  { method: "DELETE", path: "/api/users/:id/sessions", phase: 6, access: "OWNER", summary: "Log a member out everywhere", response: "{ revoked }", notes: "Deactivating a user or setting a new password for them also ends their sessions; role changes apply immediately." },
  { method: "POST", path: "/api/users/:id/2fa/reset", phase: 6, access: "OWNER", summary: "Turn off a member's two-step login (lost phone)", response: "{ twoFactorEnabled: false }" },

  { method: "GET", path: "/api/developer/api-keys", phase: 6, access: "OWNER", summary: "API keys (PRO)", response: "{ id, name, prefix, role, readOnly, lastUsedAt, revokedAt, createdAt }[]" },
  {
    method: "POST", path: "/api/developer/api-keys", phase: 6, access: "OWNER", summary: "Create an API key (shown once)", body: "{ name, role?=MANAGER|STAFF, readOnly?=true }",
    response: "ApiKey + { key }", notes: "Use as `X-API-Key: ss_live_...` or `Authorization: Bearer ss_live_...` on any business endpoint. Keys act with their role, read-only keys allow only GET, and keys cannot reach /api/developer, /api/users, /api/backup or /api/auth. Max 10 active."
  },
  { method: "DELETE", path: "/api/developer/api-keys/:id", phase: 6, access: "OWNER", summary: "Revoke an API key", response: "204" },
  { method: "GET", path: "/api/developer/events", phase: 6, access: "OWNER", summary: "Webhook events and signature format", response: "{ events, signature, retries }" },
  { method: "GET", path: "/api/developer/webhooks", phase: 6, access: "OWNER", summary: "Webhook endpoints", response: "{ id, url, events, active, description, failures, lastStatus, lastError, lastSentAt }[]" },
  {
    method: "POST", path: "/api/developer/webhooks", phase: 6, access: "OWNER", summary: "Add a webhook endpoint (secret shown once)",
    body: "{ url (https), events: ('sale.created'|'sale_return.created'|'purchase.created'|'payment.created'|'stock.low'|'order_request.created'|'*')[], description?, active? }",
    response: "Webhook + { secret }",
    notes: "POST JSON { id, event, createdAt, businessId, data }. Headers X-StockSathi-Event, -Delivery, -Timestamp and -Signature = 'sha256=' + HMAC-SHA256(secret, timestamp + '.' + body). Private/local addresses are refused. Max 5."
  },
  { method: "PUT", path: "/api/developer/webhooks/:id", phase: 6, access: "OWNER", summary: "Edit a webhook endpoint", body: "{ url?, events?, description?, active? }", response: "Webhook" },
  { method: "DELETE", path: "/api/developer/webhooks/:id", phase: 6, access: "OWNER", summary: "Delete a webhook endpoint", response: "204" },
  { method: "POST", path: "/api/developer/webhooks/:id/rotate-secret", phase: 6, access: "OWNER", summary: "New signing secret", response: "{ secret }" },
  { method: "POST", path: "/api/developer/webhooks/:id/test", phase: 6, access: "OWNER", summary: "Send a ping now", response: "{ delivered, responseStatus, error }" },
  { method: "GET", path: "/api/developer/webhooks/:id/deliveries", phase: 6, access: "OWNER", summary: "Delivery log", query: `${page}, status?=PENDING|SENDING|DELIVERED|FAILED`, response: list("{ id, event, payload, status, attempts, responseStatus, error, nextAttemptAt, deliveredAt, createdAt }") },
  { method: "POST", path: "/api/developer/deliveries/:id/redeliver", phase: 6, access: "OWNER", summary: "Send a delivery again now", response: "{ delivered, responseStatus, error }" },

  {
    method: "GET", path: "/api/backup", phase: 6, access: "OWNER", summary: "Download all business data", query: "format?=json|xlsx",
    response: "JSON { format: 'stocksathi-backup', version, exportedAt, business, counts, excluded, tables: { products, sales (with items), ... } } or an .xlsx workbook",
    notes: "Never includes password hashes, 2FA secrets, API keys, webhook secrets, courier credentials, chat tokens or prescription images."
  },

  { method: "PUT", path: "/api/settings", phase: 6, access: "OWNER", summary: "Settings gain pharmacy mode", body: "earlier fields + { businessType?=GENERAL|PHARMACY, rxEnforce? }", response: "Settings + { businessType, rxEnforce, isDemo, demoExpiresAt }" },
  { method: "POST", path: "/api/products", phase: 6, access: "OWNER,MANAGER", summary: "Products gain medicine fields", body: "earlier fields + { genericName?, strength?, dosageForm?, manufacturer?, rxRequired? }", response: "Product", notes: "Also on PUT /api/products/:id. GET /api/products?q= also matches the generic name." },
  { method: "POST", path: "/api/sales", phase: 6, access: "any", summary: "Sales gain prescriptionId", body: "earlier fields + { prescriptionId? }", response: "Sale + { prescriptionId }", notes: "In a PHARMACY with rxEnforce on, selling an rxRequired product without prescriptionId returns 400 with details.rxRequired = product ids." },
  { method: "GET", path: "/api/pharmacy/search", phase: 6, access: "any", summary: "Find medicines by brand or generic name", query: "q, inStock?=true", response: "{ q, count, groups: { genericName, products: Medicine[] }[] }", notes: "All /api/pharmacy routes need businessType PHARMACY (400 otherwise)." },
  { method: "GET", path: "/api/pharmacy/alternatives/:productId", phase: 6, access: "any", summary: "Other brands of the same generic and strength", response: "{ product, alternatives: (Medicine + { priceDifference, inStock })[], otherStrengths, note }", notes: "In-stock first, then cheapest." },
  {
    method: "POST", path: "/api/pharmacy/prescriptions", phase: 6, access: "any", summary: "Save a prescription",
    body: "{ patientName, patientAge?, customerId?, doctorName?, doctorRegNo?, issuedAt?, notes?, image? (data URL or base64 JPEG/PNG/WebP, max 1.5 MB) }", response: "Prescription + { hasImage }"
  },
  { method: "GET", path: "/api/pharmacy/prescriptions", phase: 6, access: "any", summary: "Prescriptions", query: `${page}, q? (patient or doctor), customerId?`, response: list("Prescription") },
  { method: "GET", path: "/api/pharmacy/prescriptions/:id", phase: 6, access: "any", summary: "Prescription with its sales", response: "Prescription + { sales: { id, invoiceNo, date, total }[] }" },
  { method: "GET", path: "/api/pharmacy/prescriptions/:id/image", phase: 6, access: "any", summary: "Prescription photo", response: "image bytes" },
  {
    method: "GET", path: "/api/pharmacy/dashboard", phase: 6, access: "any", summary: "Expiry buckets, prescriptions and top generics",
    response: "{ expiry: { expired, within30Days, within60Days, within90Days: { batches, value, items } }, last30Days: { prescriptionSales, prescriptions }, topGenerics, productsWithoutGenericName }"
  },

  { method: "GET", path: "/api/demo/types", phase: 6, access: "public", summary: "Demo shop types", response: "{ hours: 24, plan: 'PRO', types: { type, name, description }[] }" },
  {
    method: "POST", path: "/api/demo", phase: 6, access: "public", summary: "Open a private demo shop with 30 days of sample data", body: "{ type?=pharmacy|general }",
    response: "{ token, user, business: { ..., isDemo: true }, expiresAt, note }",
    notes: "Use the token like a login. The shop is on PRO and is deleted after 24 hours. SMS, AI, API keys/webhooks, courier/chatbot setup, adding users, 2FA and password change are off (403). 5 per network per hour (429)."
  },
  { method: "POST", path: "/api/cron/demo-cleanup", phase: 6, access: "cron", summary: "Delete expired demo shops", response: "{ job, deleted }" },
  { method: "POST", path: "/api/cron/webhooks", phase: 6, access: "cron", summary: "Send due webhook retries", response: "{ job, sent }", notes: "The server also does this every 30 seconds while it is awake." },

  // ---- Sign in with Google (added on top of phase 6) ----
  {
    method: "GET", path: "/api/auth/config", phase: 6, access: "public", summary: "Public login options (show or hide the Google button)",
    response: "{ googleEnabled: boolean, googleClientId: string | null, passwordLogin: true }",
    notes: "googleClientId is the public Web OAuth client ID for Google Identity Services (the frontend may also use NEXT_PUBLIC_GOOGLE_CLIENT_ID). googleEnabled is false when the server has no GOOGLE_CLIENT_ID."
  },
  {
    method: "POST", path: "/api/auth/google", phase: 6, access: "public", summary: "Sign in / sign up with Google (GIS ID token)",
    body: "{ credential: string (the ID token from Google Identity Services), businessName?: string (2-120), businessType?: GENERAL|PHARMACY, phone?: string }",
    response:
      "200 { token, user, business } (existing user; same shape as /login) | 200 { twoFactorRequired: true, challengeToken, expiresInSeconds: 300 } (then POST /api/auth/login/2fa) | 200 { needsBusiness: true, email, name } (new person, no businessName sent) | 201 { token, user, business } (new business + OWNER created)",
    notes:
      "Flow: send the credential alone first. On needsBusiness, ask for the shop name/type and send the SAME credential again with businessName (the ID token is valid for about an hour). An existing account is matched by email (case-insensitive) and its Google account is linked on first use. user now also has hasPassword and googleLinked. Errors: 401 invalid/expired token or unverified Google email, 401 disabled account, 409 email linked to a different Google account (or the Google account is linked to another user), 503 'Google sign-in is not configured', 429 after 20 login tries per network in 10 minutes (shared with /login)."
  },
  {
    method: "POST", path: "/api/auth/login", phase: 6, access: "public", summary: "Password login for Google-only accounts",
    body: "{ email, password }", response: "401 { error, details: { googleOnly: true } }",
    notes: "Accounts created with Google have no password (user.hasPassword=false): show the Google button. They can set one with POST /api/auth/change-password { newPassword } (no currentPassword needed while none is set). 2fa/disable likewise needs only the code for them."
  }
];

export const conventions = [
  "Base URL: https://stocksathi-api.onrender.com. JSON in and out.",
  "Auth: `Authorization: Bearer <token>` from /api/auth/login, /login/2fa, /register, /google or /api/demo. Every business route is scoped to the token's business. A 401 after logout, password change or revoke means: send the user to the login screen. PRO businesses can also use API keys (`X-API-Key`).",
  "Money and quantities are returned as Decimal STRINGS (e.g. \"120.50\", \"3.000\"). Send them as numbers or numeric strings.",
  "Dates are ISO-8601 UTC strings. `from`/`to` query values accept YYYY-MM-DD, interpreted as Bangladesh (UTC+6) calendar days; `to` is inclusive.",
  "Lists return { items, total, page, pageSize } unless noted.",
  "Errors: { error: string, details?: any } with 400 (validation/business rule), 401, 402 (plan limit), 403 (role or suspended), 404, 409 (duplicate), 422 (AI could not read the input), 429 (daily AI limit or too many login tries), 503 (feature not configured).",
  "Roles: OWNER > MANAGER > STAFF. STAFF responses never include cost/profit fields (costPrice, unitCost, costTotal, profit, stockValue, ...).",
  "PaymentMethod: CASH | BKASH | NAGAD | CARD | BANK | DUE. MovementType: OPENING | PURCHASE | SALE | ADJUSTMENT | SALE_RETURN | PURCHASE_RETURN | TRANSFER_IN | TRANSFER_OUT."
];
