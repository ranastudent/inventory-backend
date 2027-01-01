# StockSathi API

<!-- Generated from src/meta/endpoints.ts by `npm run docs`. Do not edit by hand. -->

The same contract is served as JSON at `GET /api/meta/docs`; `GET /api/meta` reports the highest phase that is live.

## Conventions

- Base URL: https://stocksathi-api.onrender.com. JSON in and out.
- Auth: `Authorization: Bearer <token>` from /api/auth/login, /login/2fa, /register, /google or /api/demo. Every business route is scoped to the token's business. A 401 after logout, password change or revoke means: send the user to the login screen. PRO businesses can also use API keys (`X-API-Key`).
- Money and quantities are returned as Decimal STRINGS (e.g. "120.50", "3.000"). Send them as numbers or numeric strings.
- Dates are ISO-8601 UTC strings. `from`/`to` query values accept YYYY-MM-DD, interpreted as Bangladesh (UTC+6) calendar days; `to` is inclusive.
- Lists return { items, total, page, pageSize } unless noted.
- Errors: { error: string, details?: any } with 400 (validation/business rule), 401, 402 (plan limit), 403 (role or suspended), 404, 409 (duplicate), 422 (AI could not read the input), 429 (daily AI limit or too many login tries), 503 (feature not configured).
- Roles: OWNER > MANAGER > STAFF. STAFF responses never include cost/profit fields (costPrice, unitCost, costTotal, profit, stockValue, ...).
- PaymentMethod: CASH | BKASH | NAGAD | CARD | BANK | DUE. MovementType: OPENING | PURCHASE | SALE | ADJUSTMENT | SALE_RETURN | PURCHASE_RETURN | TRANSFER_IN | TRANSFER_OUT.

## Phase 0 - Foundation

### `GET /health`

Liveness. Access: **public**.
- Response: `{ status: 'ok', time }`

### `GET /health/db`

Database readiness. Access: **public**.
- Response: `{ status, database }`

### `POST /api/auth/register`

Create a business with its OWNER account. Access: **public**.
- Body: `{ businessName, name, email, password (min 8), phone? }`
- Response: `{ token, user, business: { id, name } }`

### `POST /api/auth/login`

Log in. Access: **public**.
- Body: `{ email, password }`
- Response: `{ token, user, business }`

### `GET /api/auth/me`

Current user and business. Access: **any**.
- Response: `{ user: { id, name, email, role, businessId }, business }`

## Phase 1 - MVP

### `GET /api/meta`

Highest live phase and its endpoints. Access: **public**.
- Response: `{ phase, endpoints: Endpoint[] }`

### `GET /api/meta/docs`

Full API contract (all phases, incl. planned) as JSON + markdown. Access: **public**.
- Response: `{ livePhase, conventions, endpoints: Endpoint[], markdown }`

### `GET /api/categories`

List categories. Access: **any**.
- Response: `Category & { productCount }[]`

### `POST /api/categories`

Create category. Access: **OWNER,MANAGER**.
- Body: `{ name }`
- Response: `Category`
- Notes: 409 if the name exists

### `PUT /api/categories/:id`

Rename category. Access: **OWNER,MANAGER**.
- Body: `{ name }`
- Response: `Category`

### `DELETE /api/categories/:id`

Delete category (products keep existing, categoryId becomes null). Access: **OWNER,MANAGER**.
- Response: `204`

### `GET /api/products`

List/search products. Access: **any**.

- Query: `q? (name/sku contains, barcode exact), categoryId?, lowStock?=true, includeInactive?=true, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Product & { category, lowStock: boolean }[], total, page, pageSize }`

### `GET /api/products/:id`

Get product. Access: **any**.
- Response: `Product & { category, lowStock }`

### `POST /api/products`

Create product. Access: **OWNER,MANAGER**.
- Body: `{ name, sku? (auto SKU-000001), barcode?, categoryId?, unit?='pcs', costPrice?, salePrice?, reorderLevel?, openingStock? }`
- Response: `Product`
- Notes: openingStock > 0 writes an OPENING stock movement

### `PUT /api/products/:id`

Update product (partial). Access: **OWNER,MANAGER**.
- Body: `{ name?, sku?, barcode?, categoryId?, unit?, costPrice?, salePrice?, reorderLevel?, active? }`
- Response: `Product`
- Notes: stock cannot be edited here: use /adjust, purchases or sales

### `DELETE /api/products/:id`

Soft delete (active=false). Access: **OWNER,MANAGER**.
- Response: `204`

### `POST /api/products/:id/adjust`

Manual stock adjustment. Access: **OWNER,MANAGER**.
- Body: `{ quantity (signed, non-zero), note? }`
- Response: `{ product, movement }`
- Notes: 400 if stock would go below zero

### `GET /api/products/:id/movements`

Stock movement history (newest first). Access: **any**.

- Query: `page?=1, pageSize?=20 (max 200)`
- Response: `{ items: StockMovement[], total, page, pageSize }`

### `GET /api/customers`

List customers. Access: **any**.

- Query: `q? (name/phone), hasDue?=true, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Customer[], total, page, pageSize }`

### `GET /api/customers/:id`

Get customer. Access: **any**.
- Response: `Customer`

### `POST /api/customers`

Create customer. Access: **any**.
- Body: `{ name, phone?, address?, creditLimit? (null = unlimited), openingBalance? (existing baki) }`
- Response: `Customer`

### `PUT /api/customers/:id`

Update customer. Access: **any**.
- Body: `{ name?, phone?, address?, creditLimit? (OWNER/MANAGER only) }`
- Response: `Customer`

### `DELETE /api/customers/:id`

Delete customer (only when balanceDue is 0). Access: **OWNER,MANAGER**.
- Response: `204`

### `GET /api/customers/:id/ledger`

Customer ledger with running balance. Access: **any**.

- Query: `from? (ISO date)`
- Response: `{ customer, openingBalance, entries: { date, type: SALE|PAYMENT|SALE_RETURN, refId, refNo, description, debit, credit, balance }[], closingBalance }`
- Notes: debit increases what the customer owes; closingBalance == customer.balanceDue

### `GET /api/suppliers`

List suppliers. Access: **any**.

- Query: `q?, hasDue?=true, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Supplier[], total, page, pageSize }`

### `GET /api/suppliers/:id`

Get supplier. Access: **any**.
- Response: `Supplier`

### `POST /api/suppliers`

Create supplier. Access: **OWNER,MANAGER**.
- Body: `{ name, phone?, email?, address?, openingBalance? }`
- Response: `Supplier`

### `PUT /api/suppliers/:id`

Update supplier. Access: **OWNER,MANAGER**.
- Body: `{ name?, phone?, email?, address? }`
- Response: `Supplier`

### `DELETE /api/suppliers/:id`

Delete supplier (only when balanceDue is 0). Access: **OWNER,MANAGER**.
- Response: `204`

### `GET /api/suppliers/:id/ledger`

Supplier ledger with running balance. Access: **any**.

- Query: `from?`
- Response: `{ supplier, openingBalance, entries: { date, type: PURCHASE|PAYMENT|PURCHASE_RETURN, refId, refNo, description, debit, credit, balance }[], closingBalance }`
- Notes: debit increases what we owe the supplier

### `GET /api/purchases`

List purchases. Access: **OWNER,MANAGER**.

- Query: `from?, to? (YYYY-MM-DD, Bangladesh days), supplierId?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Purchase & { supplier, _count: { items } }[], total, page, pageSize }`

### `POST /api/purchases`

Record a purchase (stock in). Access: **OWNER,MANAGER**.
- Body: `{ supplierId?, date?, items: [{ productId, quantity, unitCost }], discount?, paid? (default = total), method?: PaymentMethod, note? }`
- Response: `Purchase & { supplier, items: (PurchaseItem & { product })[] }`
- Notes: Adds stock (PURCHASE movements), sets product.costPrice to the latest unitCost, adds due to supplier.balanceDue (due requires supplierId), invoiceNo PUR-000001 per business

### `GET /api/purchases/:id`

Purchase detail. Access: **OWNER,MANAGER**.
- Response: `Purchase & { supplier, items }`

### `GET /api/sales`

List sales. Access: **any**.

- Query: `from?, to?, customerId?, q? (invoice no), page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Sale & { customer, profit, _count }[], total, page, pageSize }`

### `POST /api/sales`

Create a sale (POS checkout). Access: **any**.
- Body: `{ customerId?, items: [{ productId, quantity, unitPrice? (default salePrice) }], discount?, vat? (amount), paid? (default = total), paymentMethod?, note? }`
- Response: `Sale & { customer, items, profit, change }`
- Notes: total = subtotal - discount + vat. paid above total is treated as cash tendered: stored paid = total and `change` is returned. 400 on insufficient stock. Any due requires customerId and must fit the customer's creditLimit. invoiceNo INV-000001 per business. costTotal snapshot for profit

### `GET /api/sales/:id`

Sale detail for printing. Access: **any**.
- Response: `Sale & { customer, items: (SaleItem & { product })[], profit, business }`

### `POST /api/payments`

Receive from a customer / pay a supplier. Access: **any**.
- Body: `{ partyType: 'CUSTOMER'|'SUPPLIER', customerId|supplierId, amount (>0), method?: PaymentMethod (not DUE), date?, note?, allowAdvance?=false }`
- Response: `Payment & { customer, supplier }`
- Notes: Reduces balanceDue. 400 if amount > due unless allowAdvance. STAFF: customer payments only

### `GET /api/payments`

List payments. Access: **any**.

- Query: `partyType?, customerId?, supplierId?, from?, to?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Payment & { customer, supplier }[], total, page, pageSize }`

### `GET /api/dashboard`

Dashboard numbers. Access: **any**.
- Response: `{ todaySales, todaySalesCount, todayProfit, monthSales, monthSalesCount, monthProfit, stockValue, stockRetailValue, lowStockCount, customerDue, customersWithDue, supplierDue, suppliersWithDue, recentSales[], lowStock[], salesLast7Days: { date, total, count, profit }[] }`
- Notes: Days/months are Bangladesh time (UTC+6). STAFF responses omit profit and stockValue

### `GET /api/reports/sales`

Sales report with daily totals. Access: **OWNER,MANAGER**.

- Query: `from?, to? (default last 30 days)`
- Response: `{ from, to, totals: { count, total, vat, discount, paid, due, costTotal, profit }, days: { date, count, total, vat, due, costTotal, profit }[] }`

### `GET /api/reports/stock`

Stock valuation. Access: **OWNER,MANAGER**.

- Query: `categoryId?`
- Response: `{ items: { id, name, sku, unit, category, stock, reorderLevel, costPrice, salePrice, stockValue, retailValue, lowStock }[], totals: { products, stockValue, retailValue, lowStockCount } }`

### `GET /api/reports/top-products`

Best sellers by revenue. Access: **OWNER,MANAGER**.

- Query: `from?, to?, limit?=10`
- Response: `{ from, to, items: { productId, name, sku, unit, quantity, revenue, totalCost, profit }[] }`

### `GET /api/reports/dead-stock`

In-stock products with no sale in N days. Access: **OWNER,MANAGER**.

- Query: `days?=30`
- Response: `{ days, since, items: { id, name, sku, unit, stock, costPrice, lastSaleAt, stockValue }[], totalValue }`

### `GET /api/users`

List users of the business. Access: **OWNER**.
- Response: `{ id, name, email, role, active, createdAt }[]`

### `POST /api/users`

Create MANAGER/STAFF user. Access: **OWNER**.
- Body: `{ name, email, password, role: 'MANAGER'|'STAFF' }`
- Response: `User`

### `PATCH /api/users/:id`

Change name/role/active/password. Access: **OWNER**.
- Body: `{ name?, role?, active?, password? }`
- Response: `User`
- Notes: The OWNER's role/active cannot be changed

### `GET /api/activity`

Activity log. Access: **OWNER,MANAGER**.

- Query: `entity?, userId?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: ActivityLog & { userName }[], total, page, pageSize }`

### `POST /api/cron/daily-summary`

Build and send per-business daily summaries. Access: **cron**.
- Response: `{ job, businesses, results[] }`
- Notes: Header x-cron-secret: CRON_SECRET

### `POST /api/cron/low-stock`

Send low stock alerts. Access: **cron**.
- Response: `{ job, businessesAlerted, results[] }`
- Notes: Header x-cron-secret

## Phase 2 - Returns, expenses, exports, settings, AI

### `GET /api/products/lookup`

POS barcode scan: exact barcode match, then SKU. Access: **any**.

- Query: `barcode`
- Response: `Product & { category, lowStock }`
- Notes: 404 if no active product matches

### `POST /api/sale-returns`

Customer returns goods from a sale. Access: **any**.
- Body: `{ saleId, items: [{ saleItemId? | productId?, quantity }], refundMethod?: PaymentMethod (not DUE), note? }`
- Response: `SaleReturn & { sale, customer, items }`
- Notes: Stock goes back (SALE_RETURN movement). amount = returned qty x price incl. its share of discount/VAT. It first reduces the customer's due (dueAdjusted), the rest is refunded in cash (refunded). Cannot return more than sold minus already returned. returnNo SRET-000001

### `GET /api/sale-returns`

List sale returns. Access: **any**.

- Query: `saleId?, customerId?, from?, to?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: SaleReturn[], total, page, pageSize }`

### `GET /api/sale-returns/:id`

Sale return detail. Access: **any**.
- Response: `SaleReturn & { sale, customer, items }`

### `POST /api/purchase-returns`

Return goods to the supplier. Access: **OWNER,MANAGER**.
- Body: `{ purchaseId, items: [{ purchaseItemId? | productId?, quantity }], note? }`
- Response: `PurchaseReturn & { purchase, supplier, items }`
- Notes: Stock goes out (PURCHASE_RETURN, must be in stock). Reduces supplier due first (dueAdjusted), the rest is cash received back (received). returnNo PRET-000001

### `GET /api/purchase-returns`

List purchase returns. Access: **OWNER,MANAGER**.

- Query: `purchaseId?, supplierId?, from?, to?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: PurchaseReturn[], total, page, pageSize }`

### `GET /api/purchase-returns/:id`

Purchase return detail. Access: **OWNER,MANAGER**.
- Response: `PurchaseReturn`

### `GET /api/expense-categories`

List expense categories. Access: **OWNER,MANAGER**.
- Response: `ExpenseCategory[]`

### `POST /api/expense-categories`

Create expense category. Access: **OWNER,MANAGER**.
- Body: `{ name }`
- Response: `ExpenseCategory`

### `PUT /api/expense-categories/:id`

Rename expense category. Access: **OWNER,MANAGER**.
- Body: `{ name }`
- Response: `ExpenseCategory`

### `DELETE /api/expense-categories/:id`

Delete expense category (expenses keep existing, uncategorized). Access: **OWNER,MANAGER**.
- Response: `204`

### `GET /api/expenses`

List expenses. Access: **OWNER,MANAGER**.

- Query: `from?, to?, categoryId?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: (Expense & { category })[], total, page, pageSize, sum }`

### `GET /api/expenses/:id`

Get expense. Access: **OWNER,MANAGER**.
- Response: `Expense & { category }`

### `POST /api/expenses`

Record an expense (rent, salary, bills...). Access: **OWNER,MANAGER**.
- Body: `{ amount (>0), categoryId?, date?, method?, note? }`
- Response: `Expense & { category }`

### `PUT /api/expenses/:id`

Update expense. Access: **OWNER,MANAGER**.
- Body: `{ amount?, categoryId?, date?, method?, note? }`
- Response: `Expense`

### `DELETE /api/expenses/:id`

Delete expense. Access: **OWNER,MANAGER**.
- Response: `204`

### `GET /api/reports/profit-loss`

Profit & loss statement. Access: **OWNER,MANAGER**.

- Query: `from?, to?`
- Response: `{ from, to, grossSales, returns, discount, vat, revenue, costOfGoodsSold, grossProfit, expenses: { categoryId, category, amount }[], totalExpenses, netProfit }`
- Notes: revenue = gross sales - returns - VAT. Sales report totals and dashboard profit are also net of returns from Phase 2 (new fields: returnsCount, returnsTotal, netTotal; daily rows: returns, netTotal)

### `GET /api/reports/reorder`

Statistical reorder suggestions (no AI needed). Access: **OWNER,MANAGER**.

- Query: `days?=30 (history), coverDays?=14`
- Response: `{ method, days, coverDays, count, drafts: { supplierId, supplierName, total, lines: { productId, name, sku, unit, stock, reorderLevel, avgDailySales, stdDailySales, daysOfStockLeft, leadTimeDays, safetyStock, reorderPoint, quantity, unitCost, lineTotal, reason }[] }[] }`
- Notes: Each draft maps to POST /api/purchases { supplierId, items: lines -> { productId, quantity, unitCost } } after a human approves it

### `GET /api/export/reports/:name`

Download a report as CSV or PDF. Access: **OWNER,MANAGER**.

- Query: `name = sales | stock | top-products | dead-stock | profit-loss | expenses; format=csv|pdf (default csv); from?, to?, days?`
- Response: `file (text/csv with UTF-8 BOM, or application/pdf)`
- Notes: Use fetch with the Authorization header and save the blob

### `GET /api/export/sales/:id`

Sale invoice PDF (or CSV of lines). Access: **any**.

- Query: `format=pdf|csv (default pdf)`
- Response: `file`
- Notes: Bangla product names render with Noto Sans Bengali

### `GET /api/export/purchases/:id`

Purchase invoice PDF. Access: **OWNER,MANAGER**.
- Response: `application/pdf`

### `GET /api/settings`

Business settings. Access: **any**.
- Response: `{ id, name, phone, address, currency, vatPercent, invoiceFooter, language: 'bn'|'en', aiDailyLimit }`

### `PUT /api/settings`

Update business settings. Access: **OWNER**.
- Body: `{ name?, phone?, address?, vatPercent? (0-100), invoiceFooter?, language?: 'bn'|'en' }`
- Response: `Settings`
- Notes: When a sale omits `vat`, VAT = (subtotal - discount) x vatPercent / 100

### `PUT /api/suppliers/:id`

Supplier gains leadTimeDays (days from order to delivery, default 7). Access: **OWNER,MANAGER**.
- Body: `{ leadTimeDays? } (in addition to the Phase 1 fields; also accepted on POST)`
- Response: `Supplier`

### `GET /api/ai/status`

AI availability and today's usage. Access: **any**.
- Response: `{ available, provider: gemini|anthropic, limit, usedToday, models: { fast, smart } }`
- Notes: All /api/ai/* return 503 { error } when the server has no AI key (GEMINI_API_KEY or ANTHROPIC_API_KEY), and 429 when the business's daily AI limit is used up

### `POST /api/ai/chat`

Business assistant (Bangla or English), answers from live data via read-only tools. Access: **any**.
- Body: `{ message, history?: { role: 'user'|'assistant', content }[] (max 20) }`
- Response: `{ reply, toolsUsed: { name, input }[], model }`
- Notes: Never invents numbers; STAFF gets no cost/profit data. Counts 1 against the daily AI limit

### `GET /api/ai/daily-summary`

Today's numbers plus an AI-written summary. Access: **OWNER,MANAGER**.

- Query: `lang?=bn|en (default: settings.language)`
- Response: `{ date, language, data: DailySummary, summary, model }`

### `GET /api/ai/reorder-suggestions`

Reorder suggestions (statistical) with an AI explanation. Access: **OWNER,MANAGER**.

- Query: `days?, coverDays?, lang?`
- Response: `/api/reports/reorder response & { explanation, model, approval }`
- Notes: Quantities come from statistics, the AI only explains. Drafts need human approval

## Phase 3 - Warehouses, batches, variants, serials, SMS, AI scan/import, anomalies

### `GET /api/warehouses`

Warehouses/branches with totals. Access: **any**.
- Response: `(Warehouse & { isDefault, productCount, units, stockValue })[]`
- Notes: A default warehouse "Main" is created automatically and holds all stock that existed before. Sales, purchases, adjustments and returns use the default warehouse unless warehouseId is sent

### `POST /api/warehouses`

Create warehouse/branch. Access: **OWNER,MANAGER**.
- Body: `{ name, address? }`
- Response: `Warehouse`

### `PUT /api/warehouses/:id`

Rename / deactivate. Access: **OWNER,MANAGER**.
- Body: `{ name?, address?, active? }`
- Response: `Warehouse`
- Notes: 400 when deactivating the default warehouse or one that still holds stock

### `POST /api/warehouses/:id/default`

Make this the default warehouse. Access: **OWNER**.
- Response: `Warehouse & { isDefault: true }`

### `GET /api/warehouses/:id/stock`

Stock held in one warehouse. Access: **any**.

- Query: `q?, page?=1, pageSize?=20 (max 200)`
- Response: `{ warehouse, items: (Product & { quantity })[], total, page, pageSize }`

### `GET /api/products/:id/stock`

Per-warehouse stock, batches and serial count of a product. Access: **any**.
- Response: `{ productId, name, total, warehouses: { warehouseId, name, active, quantity }[], batches: { id, batchNo, expiryDate, quantity, warehouseId }[], serialsInStock? }`

### `GET /api/transfers`

Stock transfers. Access: **OWNER,MANAGER**.

- Query: `from?, to?, warehouseId?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Transfer[], total, page, pageSize }`

### `GET /api/transfers/:id`

Transfer detail. Access: **OWNER,MANAGER**.
- Response: `Transfer & { fromWarehouse, toWarehouse, items[] }`

### `POST /api/transfers`

Move stock between warehouses (TRF-000001). Access: **OWNER,MANAGER**.
- Body: `{ fromWarehouseId, toWarehouseId, date?, note?, items: { productId, quantity, serials?: string[] }[] }`
- Response: `Transfer`
- Notes: Writes TRANSFER_OUT + TRANSFER_IN movements; batches move first-expiry-first; serial-tracked products need their serials. 400 if the source lacks stock

### `POST /api/products`

Product create gains tracking and opening-stock placement. Access: **OWNER,MANAGER**.
- Body: `Phase 1 fields + { trackBatch?, trackSerial?, warehouseId?, batchNo?, expiryDate?, serials?: string[] }`
- Response: `Product`
- Notes: trackBatch: stock is kept in batches with expiry dates. trackSerial: every unit needs a unique serial/IMEI (quantity must be whole and equal the number of serials). The same flags are accepted on PUT; trackSerial can only be turned on while stock is 0

### `POST /api/products/:id/adjust`

Adjustment gains warehouse, batch and serials. Access: **OWNER,MANAGER**.
- Body: `{ quantity (signed), note?, warehouseId?, batchId? (negative only), batchNo?, expiryDate? (positive only), serials? }`
- Response: `{ product, movement }`
- Notes: Negative adjustments of serial-tracked products mark the serials DEFECTIVE. Large adjustments raise a LARGE_ADJUSTMENT alert

### `POST /api/purchases`

Purchase gains warehouse, batches and serials. Access: **OWNER,MANAGER**.
- Body: `Phase 1 body + { warehouseId?, items[].batchNo?, items[].expiryDate?, items[].serials? }`
- Response: `Purchase (items include batches and serials)`
- Notes: Each line of a trackBatch product creates a batch (batchNo defaults to the invoice number)

### `POST /api/sales`

Sale gains warehouse, batch choice and serials. Access: **any**.
- Body: `Phase 1 body + { warehouseId?, items[].batchId?, items[].serials? }`
- Response: `Sale (items[].batches: { quantity, batch: { batchNo, expiryDate } }[], items[].serials)`
- Notes: Batches are picked first-expiry-first-out; expired batches are never sold (400 explains how many units are expired). Selling below cost raises a SALE_BELOW_COST alert

### `POST /api/sale-returns`

Returns gain serials. Access: **any**.
- Body: `items[].serials? (required for serial-tracked products)`
- Response: `SaleReturn`
- Notes: Units go back to the sale's warehouse and the batches they were sold from. The same applies to /api/purchase-returns (serials become RETURNED_TO_SUPPLIER)

### `GET /api/products/:id/variants`

Variants of a base product. Access: **any**.
- Response: `{ parent: Product, totalStock, variants: Product[] }`

### `POST /api/products/:id/variants`

Add a size/colour variant (a product of its own with parentId). Access: **OWNER,MANAGER**.
- Body: `{ attributes: { size?: 'M', colour?: 'Red', ... }, name?, sku?, barcode?, costPrice?, salePrice?, reorderLevel?, openingStock?, warehouseId?, batchNo?, expiryDate?, serials? }`
- Response: `Product & { parentId, attributes }`
- Notes: Name defaults to "Parent (M, Red)", SKU to PARENTSKU-M-RED; prices and category come from the parent. 400 for duplicate attributes. GET /api/products accepts parentId= and baseOnly=true

### `GET /api/batches`

Batches. Access: **any**.

- Query: `productId?, warehouseId?, inStock?=true, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Batch & { product, warehouse }[], total, page, pageSize }`

### `GET /api/batches/near-expiry`

Batches in stock that expire within N days (or already expired). Access: **any**.

- Query: `days?=30`
- Response: `{ days, count, expiredCount, items: (Batch & { product, daysLeft, expired })[] }`

### `GET /api/serials`

Serial/IMEI numbers. Access: **any**.

- Query: `q?, productId?, status? = IN_STOCK|SOLD|RETURNED_TO_SUPPLIER|DEFECTIVE, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Serial & { product, warehouse }[], total, page, pageSize }`

### `GET /api/serials/:serial`

Warranty check: history of one serial/IMEI. Access: **any**.
- Response: `{ serial, status, product, warehouse, soldAt, purchase: { invoiceNo, date, supplier } | null, sale: { invoiceNo, date, customer, unitPrice } | null }`

### `GET /api/alerts`

Anomaly and expiry alerts. Access: **OWNER,MANAGER**.

- Query: `unread?=true, type?, severity?=INFO|WARNING|CRITICAL, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Alert[], total, unread, page, pageSize }`
- Notes: Types: SALE_BELOW_COST, LARGE_ADJUSTMENT, ODD_HOUR_ACTIVITY, NEAR_EXPIRY, EXPIRED_STOCK. Thresholds are in settings

### `POST /api/alerts/:id/read`

Mark one alert read. Access: **OWNER,MANAGER**.
- Response: `Alert`

### `POST /api/alerts/read-all`

Mark all alerts read. Access: **OWNER,MANAGER**.
- Response: `{ updated }`

### `POST /api/sms/due-reminder/:customerId`

Send a due-reminder SMS to one customer now. Access: **OWNER,MANAGER**.
- Response: `SmsLog { to, message, provider, delivered, error }`
- Notes: SMS goes through the configured gateway; in the default log mode nothing is sent but the message is logged

### `GET /api/sms/logs`

SMS history. Access: **OWNER,MANAGER**.

- Query: `customerId?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: SmsLog[], total, page, pageSize }`

### `PUT /api/settings`

Settings gain reminder and alert thresholds. Access: **OWNER**.
- Body: `{ dueReminderDays? (0 = off, default 7), largeAdjustmentValue? (৳, 0 = off, default 5000), oddHourStart?, oddHourEnd? (0-23 Bangladesh time, default 23-6) }`
- Response: `Settings (also includes defaultWarehouseId)`

### `POST /api/cron/due-reminders`

Automatic due reminders: SMS each customer with due at most once every dueReminderDays. Access: **cron**.
- Response: `{ job, businesses, results }`

### `POST /api/cron/expiry-alerts`

Create NEAR_EXPIRY / EXPIRED_STOCK alerts (one per batch per week). Access: **cron**.
- Response: `{ job, businesses, results }`

### `POST /api/ai/scan-invoice`

Read a photo of a purchase invoice/memo into a draft purchase. Access: **OWNER,MANAGER**.
- Body: `{ image: base64 (jpeg/png/webp), mediaType?, supplierId? }`
- Response: `{ scanned, supplier, lines: { scannedName, quantity, unitCost, match: { productId, name, score } | null }[], warnings, draft, requiresApproval: true }`
- Notes: Saves nothing. After the user checks it, send `draft` to POST /api/purchases. 422 if the image is not a readable memo

### `POST /api/import/products/preview`

Preview a CSV/Excel product import. Access: **OWNER,MANAGER**.
- Body: `{ csv?: text, file?: base64 (.xlsx or .csv), filename?, mapping?: { name: 'Header', costPrice: 'Header', ... }, useAi? }`
- Response: `{ headers, mapping, mappedBy: 'heuristic'|'ai'|'manual', rows: { row, name, ..., status: 'new'|'duplicate'|'error', errors, duplicateOf? }[], summary }`
- Notes: Columns are matched by name (English and Bangla headers; Bangla digits are understood). When headers are unclear and AI is configured, the AI proposes the mapping. Fields: name, sku, barcode, category, unit, costPrice, salePrice, stock, reorderLevel. Duplicates: same barcode, SKU or name, or repeated in the file. Max 2000 rows

### `POST /api/import/products/commit`

Import the products. Access: **OWNER,MANAGER**.
- Body: `preview body + { onDuplicate?: 'skip'|'update' (default skip), warehouseId? }`
- Response: `{ created, updated, skipped, summary, mappedBy }`
- Notes: Missing categories are created; stock becomes an OPENING movement. Rows with errors are skipped

## Phase 4 - SaaS plans, courier, chatbot, voice, forecasting

### `GET /api/plans`

Plan catalogue (FREE / BASIC / PRO) with prices and limits. Access: **public**.
- Response: `{ id, name, priceBdtPerMonth, limits: { products, users, warehouses, salesPerMonth, aiPerDay, smsPerMonth, shipmentsPerMonth, chatMessagesPerMonth } }[] (null = unlimited)`

### `GET /api/plan`

This business's plan, limits and current usage. Access: **any**.
- Response: `{ plan, effectivePlan, planExpiresAt, expired, limits, usage: { products, users, warehouses, salesPerMonth, smsPerMonth, shipmentsPerMonth, chatMessagesPerMonth, aiToday }, upgradeContact }`
- Notes: Going over a limit returns 402 { error, details: { plan, limit, used, key } }. An expired paid plan falls back to FREE limits. A suspended business gets 403 on every business route

### `GET /api/admin/stats`

Platform totals. Access: **superadmin**.
- Response: `{ businesses, suspended, users, salesThisMonth, activeLast7Days, byPlan, payingBusinesses, estimatedMrrBdt }`
- Notes: Super admins are the users whose e-mail is in the SUPERADMIN_EMAILS server variable; everyone else gets 403

### `GET /api/admin/businesses`

All businesses. Access: **superadmin**.

- Query: `q? (name or user e-mail), plan?, suspended?=true|false, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: { id, name, plan, effectivePlan, planExpiresAt, suspended, owner: { name, email }, counts: { users, products, sales } }[], total, page, pageSize }`

### `GET /api/admin/businesses/:id`

Business detail with usage. Access: **superadmin**.
- Response: `Business & { users[], effectivePlan, limits, usage }`

### `PUT /api/admin/businesses/:id`

Change plan, expiry, suspension or AI limit. Access: **superadmin**.
- Body: `{ plan?: FREE|BASIC|PRO, planExpiresAt?: ISO date | null, suspended?, aiDailyLimit? }`
- Response: `Business & { effectivePlan, limits }`

### `GET /api/couriers`

Courier providers and whether this business uses them live or in mock mode. Access: **any**.
- Response: `{ id: 'steadfast'|'pathao', name, mode: 'live'|'mock', credentialFields, updatedAt }[]`

### `PUT /api/couriers/:provider`

Save courier API credentials (switches that provider to live mode). Access: **OWNER**.
- Body: `steadfast: { apiKey, secretKey, baseUrl? }; pathao: { clientId, clientSecret, username, password, storeId, baseUrl? }`
- Response: `{ id, name, mode: 'live' }`
- Notes: Credentials are never returned. DELETE /api/couriers/:provider removes them (back to mock mode)

### `POST /api/shipments`

Book a courier consignment (order → consignment). Access: **OWNER,MANAGER**.
- Body: `{ provider: 'steadfast'|'pathao', saleId?, recipientName?, recipientPhone?, recipientAddress, codAmount?, note? }`
- Response: `Shipment { id, provider, mock, consignmentId, trackingCode, status, providerStatus, recipient*, codAmount, charge, events[] }`
- Notes: With saleId, name/phone default to the sale's customer and codAmount to the sale's due. 409 if the sale already has an active shipment. Mock mode (no credentials) needs no network: each refresh moves the status one step

### `GET /api/shipments`

Shipments. Access: **any**.

- Query: `status? = PENDING|PICKED_UP|IN_TRANSIT|DELIVERED|RETURNED|CANCELLED, provider?, saleId?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Shipment & { sale }[], total, page, pageSize }`

### `GET /api/shipments/:id`

Shipment with status history. Access: **any**.
- Response: `Shipment`

### `POST /api/shipments/:id/refresh`

Fetch the latest status from the courier. Access: **any**.
- Response: `Shipment`

### `POST /api/shipments/:id/cancel`

Cancel a shipment that is not picked up yet. Access: **OWNER,MANAGER**.
- Response: `Shipment`

### `POST /api/webhooks/courier/:provider`

Courier status push. Access: **webhook**.
- Body: `{ consignment_id, status } (Steadfast) or { consignment_id, order_status } (Pathao)`
- Response: `{ received, matched, status }`
- Notes: Requires `Authorization: Bearer <COURIER_WEBHOOK_SECRET>` (or x-webhook-secret); 503 when the server has no secret

### `GET /api/chatbot/settings`

Chatbot settings and the URLs to paste into Meta / the website. Access: **OWNER,MANAGER**.
- Response: `{ enabled, greeting, channelKey, verifyToken, messengerConfigured, whatsappConfigured, urls: { messengerWebhook, whatsappWebhook, webChat } }`

### `PUT /api/chatbot/settings`

Update chatbot settings. Access: **OWNER**.
- Body: `{ enabled?, greeting?, messengerPageToken?, whatsappToken?, whatsappPhoneNumberId?, regenerateKey? }`
- Response: `settings`
- Notes: Tokens are write-only. Without tokens replies are stored but not delivered (log mode)

### `GET /api/chatbot/conversations`

Chat inbox. Access: **any**.

- Query: `handoff?=true|false, channel?=WEB|MESSENGER|WHATSAPP, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Conversation & { lastMessage, _count: { orderRequests } }[], total, page, pageSize }`

### `GET /api/chatbot/conversations/:id`

Conversation with messages and its order requests. Access: **any**.
- Response: `Conversation & { messages: { direction, sender: customer|bot|staff, text, createdAt }[], orderRequests[] }`

### `POST /api/chatbot/conversations/:id/reply`

Reply as the shop (keeps the bot quiet unless release=true). Access: **any**.
- Body: `{ text, release? }`
- Response: `{ delivered, error, handoff }`

### `POST /api/chatbot/conversations/:id/release`

Hand the conversation back to the bot. Access: **any**.
- Response: `Conversation`

### `GET /api/order-requests`

Orders customers placed through the chatbot. Access: **any**.

- Query: `status?=PENDING|CONFIRMED|REJECTED, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: OrderRequest { source, customerName, phone, address, items: { productId, name, quantity, unitPrice, inStock }[], estimatedTotal, status, saleId }[], total, page, pageSize }`

### `GET /api/order-requests/:id`

Order request. Access: **any**.
- Response: `OrderRequest`

### `POST /api/order-requests/:id/confirm`

Confirm: creates the sale (and the customer from the phone number). Access: **OWNER,MANAGER**.
- Body: `{ items?: { productId, quantity, unitPrice? }[] (override), customerId?, paid?, paymentMethod?, discount?, note?, notifyCustomer?=true }`
- Response: `{ orderRequestId, status, sale, notified }`
- Notes: paid defaults to the full total, send paid: 0 for cash-on-delivery due. Then book delivery with POST /api/shipments { saleId }

### `POST /api/order-requests/:id/reject`

Reject (the customer is told). Access: **OWNER,MANAGER**.
- Body: `{ reason?, notifyCustomer?=true }`
- Response: `OrderRequest`

### `GET /api/public/chat/:key`

Website chat widget: shop name and status. Access: **public**.
- Response: `{ shop, enabled, greeting }`

### `POST /api/public/chat/:key`

Website chat widget: send a customer message. Access: **public**.
- Body: `{ sessionId (8-100 chars, random per visitor), message, name?, phone? }`
- Response: `{ reply: string | null, intent, handoff }`
- Notes: Intents: greeting, product (price + stock from live data, never cost), order (creates an order request, then asks for phone/address), order_details, handoff (a person takes over; the bot stays silent), ai (free-form answer when AI is configured), unknown. reply is null while a person handles the chat

### `GET /api/public/chat/:key/messages`

Website chat widget: poll for replies typed by the shop. Access: **public**.

- Query: `sessionId, after? (ISO time)`
- Response: `{ handoff, messages: { direction, sender, text, createdAt }[] }`

### `GET /api/webhooks/messenger/:key`

Meta webhook verification (also /api/webhooks/whatsapp/:key). Access: **webhook**.

- Query: `hub.mode=subscribe, hub.verify_token, hub.challenge`
- Response: `hub.challenge as text, or 403`

### `POST /api/webhooks/messenger/:key`

Messenger messages in (WhatsApp Cloud API: POST /api/webhooks/whatsapp/:key). Access: **webhook**.
- Body: `Meta webhook payload`
- Response: `{ received, handled }`
- Notes: When META_APP_SECRET is set on the server, X-Hub-Signature-256 is verified (401 if wrong)

### `POST /api/voice/draft-sale`

Transcribed voice (Bangla/English) → draft sale. Access: **any**.
- Body: `{ text, useAi? }`
- Response: `{ text, parsedBy: 'heuristic'|'ai', customer, items: { productId, name, unit, quantity, unitPrice, heard, score }[], payment: { mode: due|cash|partial|null, amount, method }, unmatched, warnings, estimatedSubtotal, draft, requiresApproval: true }`
- Notes: Speech-to-text runs on the phone; send the text. Understands Bangla digits and number words (দুই, দেড়, আধা...), units (কেজি, লিটার, টা, গ্রাম, ডজন), the customer ("রহিমকে") and payment (বাকি, নগদ, বিকাশ, "২০০ টাকা দিয়েছে"). Saves nothing: send `draft` to POST /api/sales after review. 422 if no product is recognised

### `GET /api/forecast`

Demand forecast for the best-selling products. Access: **any**.

- Query: `history?=56 (days, 14-365), horizon?=14 (1-90), limit?=20`
- Response: `{ history, horizon, items: { product, method, level, trend, trendPerDay, seasonality: { Sun..Sat }, total, daysOfCover, stockoutDate }[], stockoutSoon[] }`

### `GET /api/forecast/products/:id`

Daily forecast for one product. Access: **any**.

- Query: `history?, horizon?`
- Response: `{ product, history: { date, units }[], days: { date, units, low, high }[] (80% band), level, trend, seasonality, total, daysOfCover, stockoutDate }`
- Notes: 14-day moving average with a damped trend and Bangladesh weekday seasonality (needs 2+ weeks of sales)

## Phase 5 - Premium: share links, purchase orders, stock count, price lists, loyalty, cashbook, installments, labels, advanced reports

### `GET /api/plans`

Plans now list included features. Access: **public**.
- Response: `{ id, name, priceBdtPerMonth, limits, features: Feature[] }[]`
- Notes: Features: shareLinks, stockCount, cashbook, labels (FREE+); purchaseOrders, priceLists, loyalty (incl. coupons), installments, advancedReports (BASIC+); apiAccess (PRO). GET /api/plan also returns `features`

### `POST /api/share/sales/:id`

Public invoice link for a sale (+ WhatsApp share link) [shareLinks]. Access: **any**.
- Response: `{ token, url (HTML page), jsonUrl, pdfUrl, whatsappUrl (wa.me with the customer's number), message }`
- Notes: Idempotent: returns the same token until revoked

### `DELETE /api/share/sales/:id`

Revoke an invoice link. Access: **OWNER,MANAGER**.
- Response: `204`

### `POST /api/share/customers/:id`

Public account-statement link for a customer [shareLinks]. Access: **any**.
- Response: `{ token, url, jsonUrl, whatsappUrl, message }`

### `DELETE /api/share/customers/:id`

Revoke a statement link. Access: **OWNER,MANAGER**.
- Response: `204`

### `GET /api/p/invoice/:token`

Shared invoice (JSON). Also /view (mobile HTML page) and /pdf. Access: **public**.
- Response: `{ business, invoiceNo, date, customer: { name, phone }, items: { name, unit, quantity, unitPrice, total }[], subtotal, discount, couponCode, couponDiscount, pointsRedeemed, pointsDiscount, pointsEarned, vat, total, paid, due, paymentMethod, note }`
- Notes: Never includes cost or profit. 404 when revoked, the plan lost the feature, or the business is suspended

### `GET /api/p/statement/:token`

Shared customer statement (JSON). Also /view (HTML). Access: **public**.
- Response: `{ business, customer: { name, phone }, balanceDue, loyaltyPoints, entries: { date, type, refNo, description, debit, credit, balance }[] (last 50) }`

### `GET /api/purchase-orders`

List purchase orders [purchaseOrders]. Access: **OWNER,MANAGER**.

- Query: `status?=DRAFT|APPROVED|SENT|PARTIAL|RECEIVED|CANCELLED, supplierId?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: PurchaseOrder & { supplier, _count: { items } }[], total, page, pageSize }`

### `GET /api/purchase-orders/:id`

Purchase order detail. Access: **OWNER,MANAGER**.
- Response: `PurchaseOrder & { supplier, purchases: { id, invoiceNo, date, total, due }[], items: { productId, product, quantity, unitCost, receivedQty, remainingQty, lineTotal }[] }`

### `POST /api/purchase-orders`

Create a draft (PO-000001). Access: **OWNER,MANAGER**.
- Body: `{ supplierId?, warehouseId?, expectedDate?, note?, items: { productId, quantity, unitCost? (default: product cost) }[] }`
- Response: `PurchaseOrder detail`

### `POST /api/purchase-orders/from-reorder`

Draft orders from reorder suggestions, one per supplier. Access: **OWNER,MANAGER**.
- Body: `{ days?, coverDays?, supplierId?, productIds? }`
- Response: `{ created: PurchaseOrder detail[] }`
- Notes: 400 if nothing needs reordering

### `PUT /api/purchase-orders/:id`

Edit a draft (items replace all lines). Access: **OWNER,MANAGER**.
- Body: `same as POST, all optional`
- Response: `PurchaseOrder detail`

### `DELETE /api/purchase-orders/:id`

Delete a draft. Access: **OWNER,MANAGER**.
- Response: `204`

### `POST /api/purchase-orders/:id/approve`

Approve a draft. Access: **OWNER**.
- Response: `PurchaseOrder detail`

### `POST /api/purchase-orders/:id/send`

Mark as sent; returns the supplier message. Access: **OWNER,MANAGER**.
- Response: `{ purchaseOrder, message, whatsappUrl, mailto }`
- Notes: PDF for the supplier: GET /api/purchase-orders/:id/pdf

### `GET /api/purchase-orders/:id/pdf`

Purchase order PDF. Access: **OWNER,MANAGER**.
- Response: `application/pdf`

### `POST /api/purchase-orders/:id/receive`

Receive goods (partial or full): creates a purchase. Access: **OWNER,MANAGER**.
- Body: `{ items?: { productId, quantity, unitCost?, batchNo?, expiryDate?, serials? }[] (omit = everything remaining), date?, discount?, paid?, method?, note? }`
- Response: `{ purchaseOrder, purchase }`
- Notes: Status becomes PARTIAL or RECEIVED. 400 when receiving more than ordered

### `POST /api/purchase-orders/:id/cancel`

Cancel (not once fully received). Access: **OWNER,MANAGER**.
- Response: `PurchaseOrder detail`

### `GET /api/stock-counts`

List stock counts [stockCount]. Access: **any**.

- Query: `status?=OPEN|COMPLETED|CANCELLED, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: StockCount[], total, page, pageSize }`

### `POST /api/stock-counts`

Open a count (CNT-000001) for a warehouse. Access: **OWNER,MANAGER**.
- Body: `{ warehouseId?, categoryId?, productIds?, note? }`
- Response: `StockCount detail`
- Notes: One open count per warehouse

### `GET /api/stock-counts/:id`

Count with variance. Access: **any**.
- Response: `StockCount & { warehouse, items: { productId, product, currentQty, expectedQty, countedQty, difference, valueDifference, countedAt }[], summary: { totalProducts, counted, remaining, withDifference, shortValue, excessValue, netValue } }`
- Notes: expectedQty is the warehouse stock when the product was first counted, so sales during the count are not differences

### `POST /api/stock-counts/:id/scan`

Scan to count (mobile). Access: **any**.
- Body: `{ barcode | productId, quantity?=1, mode?=add|set }`
- Response: `{ product, countedQty, expectedQty }`

### `PUT /api/stock-counts/:id/items`

Set counted quantities. Access: **any**.
- Body: `{ items: { productId, countedQty }[] }`
- Response: `StockCount detail`

### `DELETE /api/stock-counts/:id/items/:productId`

Clear one counted value. Access: **any**.
- Response: `204`

### `POST /api/stock-counts/:id/complete`

Finish; apply differences as adjustments. Access: **OWNER,MANAGER**.
- Body: `{ apply?=true, note? }`
- Response: `StockCount detail & { adjusted: { productId, name, quantity }[], skipped: { productId, name, difference, reason }[] }`
- Notes: Serial-tracked products are skipped (adjust them with serial numbers)

### `POST /api/stock-counts/:id/cancel`

Cancel an open count. Access: **OWNER,MANAGER**.
- Response: `204`

### `GET /api/price-lists`

Price lists [priceLists]. Access: **any**.
- Response: `PriceList & { _count: { items, customers } }[]`

### `GET /api/price-lists/:id`

Price list with entries. Access: **any**.
- Response: `PriceList & { items: { productId, product, minQty, price }[] }`

### `POST /api/price-lists`

Create (e.g. Wholesale, Dealer). Access: **OWNER,MANAGER**.
- Body: `{ name, note?, items?: { productId, minQty?=1, price }[] }`
- Response: `PriceList detail`
- Notes: Quantity breaks: the entry with the highest minQty not above the quantity applies

### `PUT /api/price-lists/:id`

Rename / activate. Access: **OWNER,MANAGER**.
- Body: `{ name?, note?, active? }`
- Response: `PriceList detail`

### `PUT /api/price-lists/:id/items`

Replace all entries. Access: **OWNER,MANAGER**.
- Body: `{ items: { productId, minQty?, price }[] }`
- Response: `PriceList detail`

### `PUT /api/price-lists/:id/customers`

Assign customers. Access: **OWNER,MANAGER**.
- Body: `{ customerIds }`
- Response: `{ assigned }`
- Notes: Customers also accept priceListId on POST/PUT /api/customers (owner/manager)

### `DELETE /api/price-lists/:id`

Delete. Access: **OWNER,MANAGER**.
- Response: `204`

### `POST /api/price-lists/quote`

Price a cart for a customer before selling. Access: **any**.
- Body: `{ customerId? | priceListId?, items: { productId, quantity }[] }`
- Response: `{ priceList, items: { productId, name, quantity, regularPrice, unitPrice, fromList, total }[] }`

### `POST /api/sales`

Sales gain price lists, coupons and loyalty. Access: **any**.
- Body: `Phase 1-3 body + { couponCode?, redeemPoints? }`
- Response: `Sale & { couponCode, couponDiscount, pointsRedeemed, pointsDiscount, pointsEarned }`
- Notes: Without unitPrice, the customer's price list price applies. discount = manual + coupon + points. Points are earned on total excluding VAT; returns take back earned points. Every sale, payment, purchase, expense and return also writes a cashbook entry

### `GET /api/coupons`

Coupons [loyalty]. Access: **any**.

- Query: `status?=active|inactive|scheduled|expired|used_up, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: Coupon & { status }[], total, page, pageSize }`

### `POST /api/coupons`

Create a coupon (code is upper-cased). Access: **OWNER,MANAGER**.
- Body: `{ code, description?, type: PERCENT|FIXED, value, minAmount?, maxDiscount?, startsAt?, endsAt?, usageLimit?, active? }`
- Response: `Coupon & { status }`

### `PUT /api/coupons/:id`

Update a coupon. Access: **OWNER,MANAGER**.
- Body: `any POST field`
- Response: `Coupon & { status }`

### `DELETE /api/coupons/:id`

Delete a coupon. Access: **OWNER,MANAGER**.
- Response: `204`

### `POST /api/coupons/validate`

Check a code at the till. Access: **any**.
- Body: `{ code, amount }`
- Response: `{ valid, code, type, value, discount, payable }`
- Notes: 400 with the reason when it cannot be used

### `GET /api/loyalty/settings`

Loyalty settings [loyalty]. Access: **any**.
- Response: `{ loyaltyEnabled, loyaltyEarnPer, loyaltyPointValue, loyaltyMinRedeem, example }`

### `PUT /api/loyalty/settings`

Update loyalty settings. Access: **OWNER**.
- Body: `{ loyaltyEnabled?, loyaltyEarnPer? (taka per point), loyaltyPointValue? (taka per point), loyaltyMinRedeem? }`
- Response: `settings`

### `GET /api/loyalty/customers/:id`

Customer points and history. Access: **any**.

- Query: `page?=1, pageSize?=20 (max 200)`
- Response: `{ customer: { id, name, phone, loyaltyPoints }, pointsValue, items: LoyaltyTransaction (EARN|REDEEM|RETURN|ADJUST)[], total, page, pageSize }`

### `POST /api/loyalty/customers/:id/adjust`

Add or remove points. Access: **OWNER**.
- Body: `{ points (non-zero integer), note? }`
- Response: `{ id, name, loyaltyPoints }`

### `GET /api/loyalty/preview`

Points a bill would earn. Access: **any**.

- Query: `amount`
- Response: `{ amount, points }`

### `GET /api/cashbook/accounts`

Money accounts and balances [cashbook]. Access: **any**.
- Response: `{ items: Account { id, name, type: CASH|BKASH|NAGAD|CARD|BANK, isDefault, openingBalance, balance, active }[], total }`
- Notes: A default account per payment method is created on first use

### `POST /api/cashbook/accounts`

Add an account (e.g. a second bank). Access: **OWNER**.
- Body: `{ name, type, openingBalance?, isDefault? }`
- Response: `Account`

### `PUT /api/cashbook/accounts/:id`

Rename / deactivate / make default / set opening balance. Access: **OWNER**.
- Body: `{ name?, active?, isDefault?: true, openingBalance? (money held before the cashbook started; shifts the balance) }`
- Response: `Account`

### `GET /api/cashbook/entries`

Cashbook entries. Access: **OWNER,MANAGER**.

- Query: `accountId?, from?, to?, refType? (SALE|PAYMENT|PURCHASE|EXPENSE|SALE_RETURN|PURCHASE_RETURN|MANUAL|TRANSFER|DAY_CLOSE), direction?=IN|OUT, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: CashEntry & { account }[], total, page, pageSize, totalIn, totalOut, net, opening, closing (opening/closing only with accountId) }`

### `POST /api/cashbook/entries`

Manual entry (capital in, owner withdrawal...). Access: **OWNER,MANAGER**.
- Body: `{ accountId, direction: IN|OUT, amount, note, date? }`
- Response: `CashEntry`

### `POST /api/cashbook/transfer`

Move money between accounts (e.g. bKash → Bank). Access: **OWNER,MANAGER**.
- Body: `{ fromAccountId, toAccountId, amount, note?, date? }`
- Response: `{ from, to, amount }`

### `GET /api/cashbook/day-close`

End-of-day figures for an account (default Cash, today). Access: **any**.

- Query: `accountId?, date?=YYYY-MM-DD`
- Response: `{ account, date, opening, expected, breakdown: { refType, direction, count, amount }[], closed: DayClose | null }`

### `POST /api/cashbook/day-close`

Close the day with the counted cash. Access: **any**.
- Body: `{ accountId?, date?, counted, note?, adjust?=true }`
- Response: `DayClose & { status: matched|short|over }`
- Notes: With adjust, the difference is booked (DAY_CLOSE entry) so the book matches the drawer. 409 if already closed

### `GET /api/cashbook/day-closes`

Past day closings. Access: **OWNER,MANAGER**.

- Query: `accountId?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: DayClose & { account }[], total, page, pageSize }`

### `POST /api/installments`

Split a customer's due into installments [installments]. Access: **OWNER,MANAGER**.
- Body: `{ customerId, saleId?, totalAmount? (default: sale due or customer due), count (2-60), frequency?=MONTHLY|WEEKLY|BIWEEKLY|DAILY, startDate?, note? }`
- Response: `InstallmentPlan view`
- Notes: Cannot exceed the due not already in another active plan

### `GET /api/installments`

Installment plans. Access: **any**.

- Query: `status?=ACTIVE|COMPLETED|CANCELLED, customerId?, page?=1, pageSize?=20 (max 200)`
- Response: `{ items: InstallmentPlan & { customer, installments: { seq, dueDate, amount, paidAmount, status: PENDING|PARTIAL|PAID, overdue, remaining }[], paidAmount, remainingAmount, nextDue, overdueCount, overdueAmount }[], total, page, pageSize }`

### `GET /api/installments/due`

Overdue and due-soon installments. Access: **any**.

- Query: `days?=7`
- Response: `{ items: { installmentId, planId, customer, seq, dueDate, remaining, overdue, daysLate }[], overdueTotal }`

### `GET /api/installments/:id`

Plan detail. Access: **any**.
- Response: `InstallmentPlan view`

### `POST /api/installments/:id/pay`

Take an installment payment. Access: **any**.
- Body: `{ amount, method?, note?, date? }`
- Response: `{ payment, allocated: { installmentId, seq, amount }[], unallocated, plan }`
- Notes: Customer payments through POST /api/payments are also applied to the earliest unpaid installments

### `POST /api/installments/:id/cancel`

Cancel a plan (the due stays). Access: **OWNER,MANAGER**.
- Response: `InstallmentPlan view`

### `GET /api/labels/layouts`

Label sheet layouts [labels]. Access: **any**.
- Response: `{ id, description, perPage, widthMm, heightMm }[]`

### `POST /api/labels`

Barcode label PDF (Code 128). Access: **any**.
- Body: `{ items: { productId, copies?=1 }[], layout?=a4-3x8|a4-4x10|a4-5x13|roll-50x30|roll-38x25, showName?=true, showPrice?=true, showBusiness?=false, skip?=0 }`
- Response: `application/pdf (header X-Label-Count)`
- Notes: Uses the product barcode, or the SKU when it has none. `skip` reuses a partly used sheet

### `GET /api/reports/hourly`

Sales by hour and weekday [advancedReports]. Access: **OWNER,MANAGER**.

- Query: `from?, to?`
- Response: `{ hours: { hour, sales, revenue, profit }[24], heatmap: { day, hours: number[24], revenue }[7], busiestHours, bestDay }`

### `GET /api/reports/staff`

Sales and commission per staff member. Access: **OWNER,MANAGER**.

- Query: `from?, to?`
- Response: `{ items: { user, sales, revenue, returns, netRevenue, discountGiven, dueGiven, averageSale, profit, commissionPercent, commission }[], totalCommission }`
- Notes: Commission = % of sales excluding VAT, after returns. Set the rate with PATCH /api/users/:id { commissionPercent }

### `GET /api/reports/margins`

Profit margin per product. Access: **OWNER,MANAGER**.

- Query: `from?, to?, categoryId?, sort?=profit|margin|revenue|lowMargin`
- Response: `{ items: { product, quantitySold, revenue, cost, profit, marginPercent, currentMarginPercent, currentMarkupPercent }[], totals, lossMaking }`

### `GET /api/reports/abc`

ABC analysis. Access: **OWNER,MANAGER**.

- Query: `from?, to? (default 90 days), by?=revenue|profit, a?=80, b?=15`
- Response: `{ by, thresholds, summary: { class, products, productSharePercent, value, stockValue }[], items: { product, quantitySold, revenue, profit, stockValue, class, sharePercent, cumulativePercent }[], advice }`

### `GET /api/reports/vat`

VAT collected and refunded. Access: **OWNER,MANAGER**.

- Query: `from?, to?`
- Response: `{ currentVatPercent, months: { month, sales, grossSales, taxableValue, vatCollected, vatRefunded, netVat }[], totals, split: { withVat, withoutVat } }`

### `PATCH /api/users/:id`

Users gain commissionPercent. Access: **OWNER**.
- Body: `Phase 1 fields + { commissionPercent? (0-100) }`
- Response: `User`

## Phase 6 - Pharmacy edition and demo, two-step login, sessions, backup, API keys and webhooks

### `POST /api/auth/login`

Log in (two-step aware). Access: **public**.
- Body: `{ email, password }`
- Response: `{ token, user: { ..., twoFactorEnabled }, business: { id, name, businessType, isDemo, demoExpiresAt } } | { twoFactorRequired: true, challengeToken, expiresInSeconds: 300 }`
- Notes: When two-step login is on, show a 6-digit code box and call POST /api/auth/login/2fa. register also accepts businessType?=GENERAL|PHARMACY. Every login is a session (see /api/auth/sessions).

### `POST /api/auth/login/2fa`

Second step of login. Access: **public**.
- Body: `{ challengeToken, code (6 digits from the app, or a recovery code) }`
- Response: `{ token, user, business, recoveryCodesLeft? }`
- Notes: 401 wrong code or expired step; 429 after 5 wrong codes (15 minutes). A code works only once.

### `GET /api/auth/2fa`

Two-step login status. Access: **any**.
- Response: `{ enabled, recoveryCodesLeft, setupPending }`

### `POST /api/auth/2fa/setup`

Start two-step login setup. Access: **any**.
- Response: `{ secret, otpauthUri }`
- Notes: Show otpauthUri as a QR code for Google Authenticator / Microsoft Authenticator / Authy, plus the secret for typing. Not active until enable.

### `POST /api/auth/2fa/enable`

Confirm setup with a code. Access: **any**.
- Body: `{ code }`
- Response: `{ enabled: true, recoveryCodes: string[10] }`
- Notes: Show the recovery codes once and ask the user to write them down. Other sessions are logged out.

### `POST /api/auth/2fa/disable`

Turn off two-step login. Access: **any**.
- Body: `{ password, code }`
- Response: `{ enabled: false }`

### `POST /api/auth/2fa/recovery-codes`

New recovery codes (old ones stop working). Access: **any**.
- Body: `{ code }`
- Response: `{ recoveryCodes }`

### `GET /api/auth/sessions`

Devices I am logged in on. Access: **any**.
- Response: `{ id, device, ip, createdAt, lastSeenAt, expiresAt, current }[]`

### `DELETE /api/auth/sessions/:id`

Log out one device. Access: **any**.
- Response: `204`

### `POST /api/auth/sessions/revoke-others`

Log out all other devices. Access: **any**.
- Response: `{ revoked }`

### `POST /api/auth/logout`

Log out this device (the token stops working). Access: **any**.
- Response: `204`

### `POST /api/auth/change-password`

Change my password; other devices are logged out. Access: **any**.
- Body: `{ currentPassword (omit when user.hasPassword is false), newPassword (min 8) }`
- Response: `{ changed, otherSessionsEnded }`

### `GET /api/users/:id/sessions`

A member's devices. Access: **OWNER**.
- Response: `Session[]`

### `DELETE /api/users/:id/sessions`

Log a member out everywhere. Access: **OWNER**.
- Response: `{ revoked }`
- Notes: Deactivating a user or setting a new password for them also ends their sessions; role changes apply immediately.

### `POST /api/users/:id/2fa/reset`

Turn off a member's two-step login (lost phone). Access: **OWNER**.
- Response: `{ twoFactorEnabled: false }`

### `GET /api/developer/api-keys`

API keys (PRO). Access: **OWNER**.
- Response: `{ id, name, prefix, role, readOnly, lastUsedAt, revokedAt, createdAt }[]`

### `POST /api/developer/api-keys`

Create an API key (shown once). Access: **OWNER**.
- Body: `{ name, role?=MANAGER|STAFF, readOnly?=true }`
- Response: `ApiKey + { key }`
- Notes: Use as `X-API-Key: ss_live_...` or `Authorization: Bearer ss_live_...` on any business endpoint. Keys act with their role, read-only keys allow only GET, and keys cannot reach /api/developer, /api/users, /api/backup or /api/auth. Max 10 active.

### `DELETE /api/developer/api-keys/:id`

Revoke an API key. Access: **OWNER**.
- Response: `204`

### `GET /api/developer/events`

Webhook events and signature format. Access: **OWNER**.
- Response: `{ events, signature, retries }`

### `GET /api/developer/webhooks`

Webhook endpoints. Access: **OWNER**.
- Response: `{ id, url, events, active, description, failures, lastStatus, lastError, lastSentAt }[]`

### `POST /api/developer/webhooks`

Add a webhook endpoint (secret shown once). Access: **OWNER**.
- Body: `{ url (https), events: ('sale.created'|'sale_return.created'|'purchase.created'|'payment.created'|'stock.low'|'order_request.created'|'*')[], description?, active? }`
- Response: `Webhook + { secret }`
- Notes: POST JSON { id, event, createdAt, businessId, data }. Headers X-StockSathi-Event, -Delivery, -Timestamp and -Signature = 'sha256=' + HMAC-SHA256(secret, timestamp + '.' + body). Private/local addresses are refused. Max 5.

### `PUT /api/developer/webhooks/:id`

Edit a webhook endpoint. Access: **OWNER**.
- Body: `{ url?, events?, description?, active? }`
- Response: `Webhook`

### `DELETE /api/developer/webhooks/:id`

Delete a webhook endpoint. Access: **OWNER**.
- Response: `204`

### `POST /api/developer/webhooks/:id/rotate-secret`

New signing secret. Access: **OWNER**.
- Response: `{ secret }`

### `POST /api/developer/webhooks/:id/test`

Send a ping now. Access: **OWNER**.
- Response: `{ delivered, responseStatus, error }`

### `GET /api/developer/webhooks/:id/deliveries`

Delivery log. Access: **OWNER**.

- Query: `page?=1, pageSize?=20 (max 200), status?=PENDING|SENDING|DELIVERED|FAILED`
- Response: `{ items: { id, event, payload, status, attempts, responseStatus, error, nextAttemptAt, deliveredAt, createdAt }[], total, page, pageSize }`

### `POST /api/developer/deliveries/:id/redeliver`

Send a delivery again now. Access: **OWNER**.
- Response: `{ delivered, responseStatus, error }`

### `GET /api/backup`

Download all business data. Access: **OWNER**.

- Query: `format?=json|xlsx`
- Response: `JSON { format: 'stocksathi-backup', version, exportedAt, business, counts, excluded, tables: { products, sales (with items), ... } } or an .xlsx workbook`
- Notes: Never includes password hashes, 2FA secrets, API keys, webhook secrets, courier credentials, chat tokens or prescription images.

### `PUT /api/settings`

Settings gain pharmacy mode. Access: **OWNER**.
- Body: `earlier fields + { businessType?=GENERAL|PHARMACY, rxEnforce? }`
- Response: `Settings + { businessType, rxEnforce, isDemo, demoExpiresAt }`

### `POST /api/products`

Products gain medicine fields. Access: **OWNER,MANAGER**.
- Body: `earlier fields + { genericName?, strength?, dosageForm?, manufacturer?, rxRequired? }`
- Response: `Product`
- Notes: Also on PUT /api/products/:id. GET /api/products?q= also matches the generic name.

### `POST /api/sales`

Sales gain prescriptionId. Access: **any**.
- Body: `earlier fields + { prescriptionId? }`
- Response: `Sale + { prescriptionId }`
- Notes: In a PHARMACY with rxEnforce on, selling an rxRequired product without prescriptionId returns 400 with details.rxRequired = product ids.

### `GET /api/pharmacy/search`

Find medicines by brand or generic name. Access: **any**.

- Query: `q, inStock?=true`
- Response: `{ q, count, groups: { genericName, products: Medicine[] }[] }`
- Notes: All /api/pharmacy routes need businessType PHARMACY (400 otherwise).

### `GET /api/pharmacy/alternatives/:productId`

Other brands of the same generic and strength. Access: **any**.
- Response: `{ product, alternatives: (Medicine + { priceDifference, inStock })[], otherStrengths, note }`
- Notes: In-stock first, then cheapest.

### `POST /api/pharmacy/prescriptions`

Save a prescription. Access: **any**.
- Body: `{ patientName, patientAge?, customerId?, doctorName?, doctorRegNo?, issuedAt?, notes?, image? (data URL or base64 JPEG/PNG/WebP, max 1.5 MB) }`
- Response: `Prescription + { hasImage }`

### `GET /api/pharmacy/prescriptions`

Prescriptions. Access: **any**.

- Query: `page?=1, pageSize?=20 (max 200), q? (patient or doctor), customerId?`
- Response: `{ items: Prescription[], total, page, pageSize }`

### `GET /api/pharmacy/prescriptions/:id`

Prescription with its sales. Access: **any**.
- Response: `Prescription + { sales: { id, invoiceNo, date, total }[] }`

### `GET /api/pharmacy/prescriptions/:id/image`

Prescription photo. Access: **any**.
- Response: `image bytes`

### `GET /api/pharmacy/dashboard`

Expiry buckets, prescriptions and top generics. Access: **any**.
- Response: `{ expiry: { expired, within30Days, within60Days, within90Days: { batches, value, items } }, last30Days: { prescriptionSales, prescriptions }, topGenerics, productsWithoutGenericName }`

### `GET /api/demo/types`

Demo shop types. Access: **public**.
- Response: `{ hours: 24, plan: 'PRO', types: { type, name, description }[] }`

### `POST /api/demo`

Open a private demo shop with 30 days of sample data. Access: **public**.
- Body: `{ type?=pharmacy|general }`
- Response: `{ token, user, business: { ..., isDemo: true }, expiresAt, note }`
- Notes: Use the token like a login. The shop is on PRO and is deleted after 24 hours. SMS, AI, API keys/webhooks, courier/chatbot setup, adding users, 2FA and password change are off (403). 5 per network per hour (429).

### `POST /api/cron/demo-cleanup`

Delete expired demo shops. Access: **cron**.
- Response: `{ job, deleted }`

### `POST /api/cron/webhooks`

Send due webhook retries. Access: **cron**.
- Response: `{ job, sent }`
- Notes: The server also does this every 30 seconds while it is awake.

### `GET /api/auth/config`

Public login options (show or hide the Google button). Access: **public**.
- Response: `{ googleEnabled: boolean, googleClientId: string | null, passwordLogin: true }`
- Notes: googleClientId is the public Web OAuth client ID for Google Identity Services (the frontend may also use NEXT_PUBLIC_GOOGLE_CLIENT_ID). googleEnabled is false when the server has no GOOGLE_CLIENT_ID.

### `POST /api/auth/google`

Sign in / sign up with Google (GIS ID token). Access: **public**.
- Body: `{ credential: string (the ID token from Google Identity Services), businessName?: string (2-120), businessType?: GENERAL|PHARMACY, phone?: string }`
- Response: `200 { token, user, business } (existing user; same shape as /login) | 200 { twoFactorRequired: true, challengeToken, expiresInSeconds: 300 } (then POST /api/auth/login/2fa) | 200 { needsBusiness: true, email, name } (new person, no businessName sent) | 201 { token, user, business } (new business + OWNER created)`
- Notes: Flow: send the credential alone first. On needsBusiness, ask for the shop name/type and send the SAME credential again with businessName (the ID token is valid for about an hour). An existing account is matched by email (case-insensitive) and its Google account is linked on first use. user now also has hasPassword and googleLinked. Errors: 401 invalid/expired token or unverified Google email, 401 disabled account, 409 email linked to a different Google account (or the Google account is linked to another user), 503 'Google sign-in is not configured', 429 after 20 login tries per network in 10 minutes (shared with /login).

### `POST /api/auth/login`

Password login for Google-only accounts. Access: **public**.
- Body: `{ email, password }`
- Response: `401 { error, details: { googleOnly: true } }`
- Notes: Accounts created with Google have no password (user.hasPassword=false): show the Google button. They can set one with POST /api/auth/change-password { newPassword } (no currentPassword needed while none is set). 2fa/disable likewise needs only the code for them.
