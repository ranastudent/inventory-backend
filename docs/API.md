# StockSathi API

<!-- Generated from src/meta/endpoints.ts by `npm run docs`. Do not edit by hand. -->

The same contract is served as JSON at `GET /api/meta/docs`; `GET /api/meta` reports the highest phase that is live.

## Conventions

- Base URL: https://stocksathi-api.onrender.com. JSON in and out.
- Auth: `Authorization: Bearer <token>` from /api/auth/login or /register. Every business route is scoped to the token's business.
- Money and quantities are returned as Decimal STRINGS (e.g. "120.50", "3.000"). Send them as numbers or numeric strings.
- Dates are ISO-8601 UTC strings. `from`/`to` query values accept YYYY-MM-DD, interpreted as Bangladesh (UTC+6) calendar days; `to` is inclusive.
- Lists return { items, total, page, pageSize } unless noted.
- Errors: { error: string, details?: any } with 400 (validation/business rule), 401, 403 (role), 404, 409 (duplicate), 429 (limit), 503 (feature not configured).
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
