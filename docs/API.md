# StockSathi API

<!-- Generated from src/meta/endpoints.ts by `npm run docs`. Do not edit by hand. -->

The same contract is served as JSON at `GET /api/meta/docs`; `GET /api/meta` reports the highest phase that is live.

## Conventions

- Base URL: https://stocksathi-api.onrender.com. JSON in and out.
- Auth: `Authorization: Bearer <token>` from /api/auth/login or /register. Every business route is scoped to the token's business.
- Money and quantities are returned as Decimal STRINGS (e.g. "120.50", "3.000"). Send them as numbers or numeric strings.
- Dates are ISO-8601 UTC strings. `from`/`to` query values accept YYYY-MM-DD, interpreted as Bangladesh (UTC+6) calendar days; `to` is inclusive.
- Lists return { items, total, page, pageSize } unless noted.
- Errors: { error: string, details?: any } with 400 (validation/business rule), 401, 402 (plan limit), 403 (role or suspended), 404, 409 (duplicate), 422 (AI could not read the input), 429 (daily AI limit), 503 (feature not configured).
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
- Response: `{ available, limit, usedToday, models: { fast, smart } }`
- Notes: All /api/ai/* return 503 { error } when the server has no ANTHROPIC_API_KEY, and 429 when the business's daily AI limit is used up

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
