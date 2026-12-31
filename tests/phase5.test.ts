import { describe, expect, it } from "vitest";
import request from "supertest";
import { app, authed, createCustomer, createMember, createProduct, createSupplier, registerBusiness, stockOf } from "./helpers";
import { prisma } from "../src/lib/prisma";
import { code128Modules, code128Values } from "../src/services/barcode";
import { scheduleDates, splitAmount } from "../src/services/installments";
import { Prisma } from "@prisma/client";
import { addDays } from "../src/lib/time";

async function proShop(name: string) {
  const shop = await registerBusiness(name);
  await prisma.business.update({ where: { id: shop.businessId }, data: { plan: "PRO", planExpiresAt: addDays(new Date(), 30) } });
  return shop;
}

describe("plan feature gating", () => {
  it("keeps premium features behind BASIC/PRO and lists features per plan", async () => {
    const free = await registerBusiness("Free Shop");
    const plans = await request(app).get("/api/plans");
    const byId = Object.fromEntries(plans.body.map((p: { id: string; features: string[] }) => [p.id, p.features]));
    expect(byId.FREE).toEqual(expect.arrayContaining(["shareLinks", "stockCount", "cashbook", "labels"]));
    expect(byId.FREE).not.toContain("purchaseOrders");
    expect(byId.BASIC).toEqual(expect.arrayContaining(["purchaseOrders", "priceLists", "loyalty", "installments", "advancedReports"]));

    const blocked = await authed(free.token).get("/api/purchase-orders");
    expect(blocked.status).toBe(402);
    expect(blocked.body.details).toMatchObject({ plan: "FREE", feature: "purchaseOrders", requiredPlan: "BASIC" });
    for (const url of ["/api/price-lists", "/api/coupons", "/api/installments", "/api/reports/abc", "/api/loyalty/settings"]) {
      expect((await authed(free.token).get(url)).status).toBe(402);
    }
    // FREE keeps the basics
    expect((await authed(free.token).get("/api/cashbook/accounts")).status).toBe(200);
    expect((await authed(free.token).get("/api/stock-counts")).status).toBe(200);
    expect((await authed(free.token).get("/api/plan")).body.features).toContain("labels");
  });
});

describe("digital invoice and statement links", () => {
  it("shares an invoice publicly without cost data, with WhatsApp link, and revokes it", async () => {
    const shop = await registerBusiness("Link Shop");
    const t = shop.token;
    const p = await createProduct(t, { name: "চিনি", openingStock: 50, costPrice: 80, salePrice: 100 });
    const c = await createCustomer(t, { name: "Rahim", phone: "01711111111" });
    const sale = await authed(t).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 2 }], paid: 150 });
    expect(sale.status).toBe(201);

    const link = await authed(t).post(`/api/share/sales/${sale.body.id}`);
    expect(link.status).toBe(200);
    expect(link.body.url).toMatch(/\/api\/p\/invoice\/[\w-]{20,}\/view$/);
    expect(link.body.whatsappUrl).toMatch(/^https:\/\/wa\.me\/8801711111111\?text=/);
    // Same token on a second call
    expect((await authed(t).post(`/api/share/sales/${sale.body.id}`)).body.token).toBe(link.body.token);

    const pub = await request(app).get(`/api/p/invoice/${link.body.token}`);
    expect(pub.status).toBe(200);
    expect(pub.body).toMatchObject({ invoiceNo: sale.body.invoiceNo, total: "200", due: "50", customer: { name: "Rahim" } });
    const raw = JSON.stringify(pub.body);
    expect(raw).not.toMatch(/costPrice|unitCost|costTotal|profit/);
    const html = await request(app).get(`/api/p/invoice/${link.body.token}/view`);
    expect(html.status).toBe(200);
    expect(html.text).toContain("চিনি");
    const pdf = await request(app).get(`/api/p/invoice/${link.body.token}/pdf`);
    expect(pdf.headers["content-type"]).toBe("application/pdf");

    // Statement link
    const st = await authed(t).post(`/api/share/customers/${c.id}`);
    const stmt = await request(app).get(`/api/p/statement/${st.body.token}`);
    expect(stmt.status).toBe(200);
    expect(stmt.body).toMatchObject({ customer: { name: "Rahim" }, balanceDue: "50" });
    expect((await request(app).get(`/api/p/statement/${st.body.token}/view`)).text).toContain("Current due");

    // Another business cannot create links for this sale
    const other = await registerBusiness("Other");
    expect((await authed(other.token).post(`/api/share/sales/${sale.body.id}`)).status).toBe(404);

    // Revoke
    expect((await authed(t).delete(`/api/share/sales/${sale.body.id}`)).status).toBe(204);
    expect((await request(app).get(`/api/p/invoice/${link.body.token}`)).status).toBe(404);
    expect((await request(app).get(`/api/p/invoice/not-a-real-token`)).status).toBe(404);
  });
});

describe("purchase orders", () => {
  it("draft → approve → send → partial and full receipt with stock and supplier due", async () => {
    const shop = await proShop("PO Shop");
    const t = shop.token;
    const sup = await createSupplier(t, { phone: "01822222222" });
    const a = await createProduct(t, { costPrice: 50 });
    const b = await createProduct(t, { costPrice: 20 });
    const po = await authed(t).post("/api/purchase-orders").send({ supplierId: sup.id, items: [{ productId: a.id, quantity: 10 }, { productId: b.id, quantity: 5, unitCost: 22 }] });
    expect(po.status).toBe(201);
    expect(po.body).toMatchObject({ status: "DRAFT", subtotal: "610" });
    expect(po.body.poNo).toMatch(/^PO-\d{6}$/);

    // Cannot receive before approval; managers cannot approve
    expect((await authed(t).post(`/api/purchase-orders/${po.body.id}/receive`).send({})).status).toBe(400);
    const mgr = await createMember(t, "MANAGER");
    expect((await authed(mgr.token).post(`/api/purchase-orders/${po.body.id}/approve`)).status).toBe(403);
    const staff = await createMember(t, "STAFF");
    expect((await authed(staff.token).get("/api/purchase-orders")).status).toBe(403);

    expect((await authed(t).put(`/api/purchase-orders/${po.body.id}`).send({ note: "Urgent" })).body.note).toBe("Urgent");
    expect((await authed(t).post(`/api/purchase-orders/${po.body.id}/approve`)).body.status).toBe("APPROVED");
    expect((await authed(t).put(`/api/purchase-orders/${po.body.id}`).send({ note: "x" })).status).toBe(400);
    const sent = await authed(mgr.token).post(`/api/purchase-orders/${po.body.id}/send`);
    expect(sent.body.purchaseOrder.status).toBe("SENT");
    expect(sent.body.whatsappUrl).toMatch(/^https:\/\/wa\.me\/8801822222222\?text=/);
    expect((await authed(t).get(`/api/purchase-orders/${po.body.id}/pdf`)).headers["content-type"]).toBe("application/pdf");

    // Partial receipt, paid in full
    const r1 = await authed(t).post(`/api/purchase-orders/${po.body.id}/receive`).send({ items: [{ productId: a.id, quantity: 4 }] });
    expect(r1.status).toBe(201);
    expect(r1.body.purchaseOrder.status).toBe("PARTIAL");
    expect(r1.body.purchase.total).toBe("200");
    expect(await stockOf(t, a.id)).toBe("4");
    // Over-receiving is refused
    expect((await authed(t).post(`/api/purchase-orders/${po.body.id}/receive`).send({ items: [{ productId: a.id, quantity: 7 }] })).status).toBe(400);
    // Receive the rest on credit
    const r2 = await authed(t).post(`/api/purchase-orders/${po.body.id}/receive`).send({ paid: 0 });
    expect(r2.body.purchaseOrder.status).toBe("RECEIVED");
    expect(r2.body.purchase.total).toBe("410"); // 6 x 50 + 5 x 22
    expect(await stockOf(t, a.id)).toBe("10");
    expect(await stockOf(t, b.id)).toBe("5");
    expect((await authed(t).get(`/api/suppliers/${sup.id}`)).body.balanceDue).toBe("410");
    expect(r2.body.purchaseOrder.purchases).toHaveLength(2);
    expect((await authed(t).post(`/api/purchase-orders/${po.body.id}/cancel`)).status).toBe(400);

    // Tenant isolation
    const other = await proShop("Other PO");
    expect((await authed(other.token).get(`/api/purchase-orders/${po.body.id}`)).status).toBe(404);
  });

  it("creates draft orders from reorder suggestions", async () => {
    const shop = await proShop("Reorder PO");
    const t = shop.token;
    await createProduct(t, { openingStock: 1, reorderLevel: 10 });
    const r = await authed(t).post("/api/purchase-orders/from-reorder").send({});
    expect(r.status).toBe(201);
    expect(r.body.created[0]).toMatchObject({ status: "DRAFT" });
    expect(r.body.created[0].items[0].quantity).not.toBe("0");
  });
});

describe("stock counting", () => {
  it("counts by barcode scan, reports variance and applies adjustments", async () => {
    const shop = await registerBusiness("Count Shop");
    const t = shop.token;
    const a = await createProduct(t, { barcode: "8900000000011", openingStock: 10, costPrice: 50 });
    const b = await createProduct(t, { openingStock: 5, costPrice: 20 });
    const c = await createProduct(t, { openingStock: 3 });
    const count = await authed(t).post("/api/stock-counts").send({ productIds: [a.id, b.id, c.id] });
    expect(count.status).toBe(201);
    expect(count.body.summary).toMatchObject({ totalProducts: 3, counted: 0 });
    // Only one open count per warehouse
    expect((await authed(t).post("/api/stock-counts").send({})).status).toBe(400);

    const staff = await createMember(t, "STAFF");
    for (let i = 0; i < 8; i++) {
      const s = await authed(staff.token).post(`/api/stock-counts/${count.body.id}/scan`).send({ barcode: "8900000000011" });
      expect(s.status).toBe(200);
    }
    // A sale during the count does not distort the result for already-counted items
    await authed(t).post("/api/sales").send({ items: [{ productId: a.id, quantity: 1 }] });
    await authed(t).put(`/api/stock-counts/${count.body.id}/items`).send({ items: [{ productId: b.id, countedQty: 7 }] });

    const d = await authed(t).get(`/api/stock-counts/${count.body.id}`);
    const itemA = d.body.items.find((i: { productId: string }) => i.productId === a.id);
    expect(itemA).toMatchObject({ countedQty: "8", expectedQty: "10", difference: "-2", valueDifference: "-100" });
    expect(d.body.summary).toMatchObject({ counted: 2, remaining: 1, withDifference: 2, shortValue: "100", excessValue: "40" });

    // STAFF cannot complete
    expect((await authed(staff.token).post(`/api/stock-counts/${count.body.id}/complete`)).status).toBe(403);
    const done = await authed(t).post(`/api/stock-counts/${count.body.id}/complete`).send({});
    expect(done.status).toBe(200);
    expect(done.body.status).toBe("COMPLETED");
    expect(done.body.adjusted).toHaveLength(2);
    expect(await stockOf(t, a.id)).toBe("7"); // 10 - 1 sold - 2 short
    expect(await stockOf(t, b.id)).toBe("7");
    expect(await stockOf(t, c.id)).toBe("3"); // not counted, untouched
    expect((await authed(t).post(`/api/stock-counts/${count.body.id}/scan`).send({ productId: a.id })).status).toBe(400);
    const mv = await authed(t).get(`/api/products/${a.id}/movements`);
    expect(mv.body.items[0]).toMatchObject({ type: "ADJUSTMENT", refType: "STOCK_COUNT", quantity: "-2" });

    const other = await registerBusiness("Other Count");
    expect((await authed(other.token).get(`/api/stock-counts/${count.body.id}`)).status).toBe(404);
  });
});

describe("price lists, coupons and loyalty", () => {
  it("applies wholesale prices with quantity breaks to a customer's sale", async () => {
    const shop = await proShop("Wholesale Shop");
    const t = shop.token;
    const p = await createProduct(t, { openingStock: 100, salePrice: 100 });
    const pl = await authed(t).post("/api/price-lists").send({ name: "Wholesale", items: [{ productId: p.id, price: 90 }, { productId: p.id, minQty: 10, price: 85 }] });
    expect(pl.status).toBe(201);
    expect((await authed(t).post("/api/price-lists").send({ name: "Wholesale" })).status).toBe(409);
    const dealer = await createCustomer(t, { name: "Dealer", priceListId: pl.body.id });
    const retail = await createCustomer(t, { name: "Walk-in" });

    const quote = await authed(t).post("/api/price-lists/quote").send({ customerId: dealer.id, items: [{ productId: p.id, quantity: 12 }] });
    expect(quote.body.items[0]).toMatchObject({ unitPrice: "85", fromList: true, total: "1020" });

    const s1 = await authed(t).post("/api/sales").send({ customerId: dealer.id, items: [{ productId: p.id, quantity: 2 }] });
    expect(s1.body.items[0].unitPrice).toBe("90");
    const s2 = await authed(t).post("/api/sales").send({ customerId: dealer.id, items: [{ productId: p.id, quantity: 10 }] });
    expect(s2.body.total).toBe("850");
    const s3 = await authed(t).post("/api/sales").send({ customerId: retail.id, items: [{ productId: p.id, quantity: 2 }] });
    expect(s3.body.items[0].unitPrice).toBe("100");
    // An explicit price still wins
    const s4 = await authed(t).post("/api/sales").send({ customerId: dealer.id, items: [{ productId: p.id, quantity: 1, unitPrice: 95 }] });
    expect(s4.body.items[0].unitPrice).toBe("95");

    const staff = await createMember(t, "STAFF");
    expect((await authed(staff.token).put(`/api/customers/${retail.id}`).send({ priceListId: pl.body.id })).status).toBe(400);
  });

  it("validates coupons, enforces limits and earns/redeems loyalty points", async () => {
    const shop = await proShop("Loyal Shop");
    const t = shop.token;
    const p = await createProduct(t, { openingStock: 100, salePrice: 100, costPrice: 60 });
    const c = await createCustomer(t);

    const cp = await authed(t).post("/api/coupons").send({ code: "eid10", type: "PERCENT", value: 10, minAmount: 300, maxDiscount: 50, usageLimit: 1 });
    expect(cp.status).toBe(201);
    expect(cp.body).toMatchObject({ code: "EID10", status: "active" });
    expect((await authed(t).post("/api/coupons").send({ code: "BAD", type: "PERCENT", value: 150 })).status).toBe(400);
    expect((await authed(t).post("/api/coupons/validate").send({ code: "eid10", amount: 200 })).status).toBe(400);
    expect((await authed(t).post("/api/coupons/validate").send({ code: "EID10", amount: 1000 })).body).toMatchObject({ discount: "50", payable: "950" });

    await authed(t).put("/api/loyalty/settings").send({ loyaltyEnabled: true, loyaltyEarnPer: 100, loyaltyPointValue: 1, loyaltyMinRedeem: 5 });
    const sale = await authed(t).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 4 }], couponCode: "EID10" });
    expect(sale.status).toBe(201);
    expect(sale.body).toMatchObject({ couponCode: "EID10", couponDiscount: "40", discount: "40", total: "360", pointsEarned: 3 });
    // Used up
    const again = await authed(t).post("/api/sales").send({ items: [{ productId: p.id, quantity: 4 }], couponCode: "EID10" });
    expect(again.status).toBe(400);

    // Earn more, then redeem
    await authed(t).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 5 }] });
    let pts = await authed(t).get(`/api/loyalty/customers/${c.id}`);
    expect(pts.body.customer.loyaltyPoints).toBe(8);
    expect((await authed(t).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 1 }], redeemPoints: 3 })).status).toBe(400); // below minimum
    expect((await authed(t).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 1 }], redeemPoints: 9 })).status).toBe(400); // more than held
    const red = await authed(t).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 1 }], redeemPoints: 6 });
    expect(red.status).toBe(201);
    expect(red.body).toMatchObject({ pointsDiscount: "6", total: "94", pointsRedeemed: 6 });
    pts = await authed(t).get(`/api/loyalty/customers/${c.id}`);
    expect(pts.body.customer.loyaltyPoints).toBe(2); // 8 - 6 + 0 earned on 94
    expect(pts.body.items.map((i: { type: string }) => i.type)).toEqual(expect.arrayContaining(["EARN", "REDEEM"]));

    // Returning the first sale takes back its points (capped at what is left)
    const ret = await authed(t).post("/api/sale-returns").send({ saleId: sale.body.id, items: [{ saleItemId: sale.body.items[0].id, quantity: 4 }] });
    expect(ret.status).toBe(201);
    expect((await authed(t).get(`/api/loyalty/customers/${c.id}`)).body.customer.loyaltyPoints).toBe(0);

    // Owner adjusts; cannot go below zero
    expect((await authed(t).post(`/api/loyalty/customers/${c.id}/adjust`).send({ points: -1 })).status).toBe(400);
    expect((await authed(t).post(`/api/loyalty/customers/${c.id}/adjust`).send({ points: 20, note: "Welcome gift" })).body.loyaltyPoints).toBe(20);
  });
});

describe("cashbook and day closing", () => {
  it("records sales, payments, purchases and expenses per account and closes the day", async () => {
    const shop = await registerBusiness("Cash Shop");
    const t = shop.token;
    const p = await createProduct(t, { openingStock: 50, salePrice: 100, costPrice: 60 });
    const c = await createCustomer(t);
    const sup = await createSupplier(t);

    await authed(t).post("/api/sales").send({ items: [{ productId: p.id, quantity: 3 }] }); // cash 300
    await authed(t).post("/api/sales").send({ items: [{ productId: p.id, quantity: 2 }], paymentMethod: "BKASH" }); // bkash 200
    await authed(t).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 1 }], paid: 0 }); // due
    await authed(t).post("/api/payments").send({ partyType: "CUSTOMER", customerId: c.id, amount: 40 }); // cash 40
    await authed(t).post("/api/purchases").send({ supplierId: sup.id, items: [{ productId: p.id, quantity: 2, unitCost: 60 }] }); // cash out 120
    const exp = await authed(t).post("/api/expenses").send({ amount: 50, note: "Tea" }); // cash out 50

    let acc = await authed(t).get("/api/cashbook/accounts");
    const cash = acc.body.items.find((a: { type: string }) => a.type === "CASH");
    const bkash = acc.body.items.find((a: { type: string }) => a.type === "BKASH");
    expect(cash.balance).toBe("170"); // 300 + 40 - 120 - 50
    expect(bkash.balance).toBe("200");

    // Deleting the expense reverses its entry
    await authed(t).delete(`/api/expenses/${exp.body.id}`);
    acc = await authed(t).get("/api/cashbook/accounts");
    expect(acc.body.items.find((a: { type: string }) => a.type === "CASH").balance).toBe("220");
    expect(acc.body.total).toBe("420");

    // Transfer bKash → Cash, manual owner withdrawal
    expect((await authed(t).post("/api/cashbook/transfer").send({ fromAccountId: bkash.id, toAccountId: cash.id, amount: 500 })).status).toBe(400);
    expect((await authed(t).post("/api/cashbook/transfer").send({ fromAccountId: bkash.id, toAccountId: cash.id, amount: 100 })).status).toBe(201);
    await authed(t).post("/api/cashbook/entries").send({ accountId: cash.id, direction: "OUT", amount: 20, note: "Owner withdrawal" });

    const entries = await authed(t).get(`/api/cashbook/entries?accountId=${cash.id}`);
    expect(entries.body).toMatchObject({ opening: "0", closing: "300", totalIn: "490", totalOut: "190" });

    // Day close: counted 290 → short by 10, recorded so the book matches the drawer
    const staff = await createMember(t, "STAFF");
    const prev = await authed(staff.token).get("/api/cashbook/day-close");
    expect(prev.body).toMatchObject({ expected: "300", account: { type: "CASH" } });
    const close = await authed(staff.token).post("/api/cashbook/day-close").send({ counted: 290 });
    expect(close.status).toBe(201);
    expect(close.body).toMatchObject({ expected: "300", counted: "290", difference: "-10", status: "short" });
    expect((await authed(t).post("/api/cashbook/day-close").send({ counted: 290 })).status).toBe(409);
    acc = await authed(t).get("/api/cashbook/accounts");
    expect(acc.body.items.find((a: { type: string }) => a.type === "CASH").balance).toBe("290");
    // STAFF cannot read the full cashbook
    expect((await authed(staff.token).get("/api/cashbook/entries")).status).toBe(403);
    const other = await registerBusiness("Other Cash");
    expect((await authed(other.token).get(`/api/cashbook/entries?accountId=${cash.id}`)).status).toBe(404);
  });
});

describe("installments", () => {
  it("splits a due into a schedule and allocates payments in order", async () => {
    expect(splitAmount(new Prisma.Decimal(1000), 3).map(String)).toEqual(["333.33", "333.33", "333.34"]);
    expect(scheduleDates(new Date("2026-01-31T06:00:00Z"), 3, "MONTHLY").map((d) => d.toISOString().slice(0, 10))).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);

    const shop = await proShop("Kisti Shop");
    const t = shop.token;
    const p = await createProduct(t, { openingStock: 10, salePrice: 1000 });
    const c = await createCustomer(t);
    const sale = await authed(t).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 3 }], paid: 0 });
    const plan = await authed(t).post("/api/installments").send({ customerId: c.id, saleId: sale.body.id, count: 3, frequency: "MONTHLY", startDate: addDays(new Date(), -20).toISOString() });
    expect(plan.status).toBe(201);
    expect(plan.body).toMatchObject({ totalAmount: "3000", count: 3, remainingAmount: "3000", overdueCount: 1 });
    expect(plan.body.installments.map((i: { amount: string }) => i.amount)).toEqual(["1000", "1000", "1000"]);
    // The same due cannot be scheduled twice
    expect((await authed(t).post("/api/installments").send({ customerId: c.id, count: 2 })).status).toBe(400);

    const due = await authed(t).get("/api/installments/due?days=0");
    expect(due.body.items[0]).toMatchObject({ seq: 1, overdue: true, remaining: "1000" });

    // A normal payment is allocated too
    await authed(t).post("/api/payments").send({ partyType: "CUSTOMER", customerId: c.id, amount: 1500 });
    let d = await authed(t).get(`/api/installments/${plan.body.id}`);
    expect(d.body.installments.map((i: { status: string }) => i.status)).toEqual(["PAID", "PARTIAL", "PENDING"]);
    expect(d.body.overdueCount).toBe(0);

    const pay = await authed(t).post(`/api/installments/${plan.body.id}/pay`).send({ amount: 1500, method: "BKASH" });
    expect(pay.status).toBe(201);
    expect(pay.body.plan).toMatchObject({ status: "COMPLETED", remainingAmount: "0" });
    expect((await authed(t).get(`/api/customers/${c.id}`)).body.balanceDue).toBe("0");
    d = await authed(t).get(`/api/installments/${plan.body.id}`);
    expect(d.body.installments.every((i: { status: string }) => i.status === "PAID")).toBe(true);
    const other = await proShop("Other Kisti");
    expect((await authed(other.token).get(`/api/installments/${plan.body.id}`)).status).toBe(404);
  });
});

describe("barcode labels", () => {
  it("encodes Code 128 with the right checksum and prints label sheets", async () => {
    // "PJJ123C" in subset B: (104 + 48*1 + 42*2 + 42*3 + 17*4 + 18*5 + 19*6 + 35*7) mod 103 = 879 mod 103 = 55
    const v = code128Values("PJJ123C");
    expect(v[0]).toBe(104);
    expect(v[v.length - 2]).toBe(55);
    // All-digit, even length uses subset C (2 digits per symbol)
    expect(code128Values("12345678")).toHaveLength(4 + 3);
    expect(code128Modules("A").reduce((a, b) => a + b, 0)).toBe(11 * 3 + 13);

    const shop = await registerBusiness("Label Shop");
    const t = shop.token;
    const a = await createProduct(t, { barcode: "8901234567890" });
    const b = await createProduct(t, {});
    const layouts = await authed(t).get("/api/labels/layouts");
    expect(layouts.body.map((l: { id: string }) => l.id)).toContain("roll-50x30");
    const pdf = await authed(t).post("/api/labels").send({ items: [{ productId: a.id, copies: 30 }, { productId: b.id }], layout: "a4-3x8", showBusiness: true }).buffer(true);
    expect(pdf.status).toBe(200);
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(pdf.headers["x-label-count"]).toBe("31");
    const other = await registerBusiness("Other Label");
    expect((await authed(other.token).post("/api/labels").send({ items: [{ productId: a.id }] })).status).toBe(400);
  });
});

describe("advanced reports", () => {
  it("reports busy hours, staff commission, margins, ABC classes and VAT", async () => {
    const shop = await proShop("Report Shop");
    const t = shop.token;
    const staff = await createMember(t, "STAFF");
    await authed(t).patch(`/api/users/${staff.id}`).send({ commissionPercent: 2 });
    const hi = await createProduct(t, { openingStock: 100, salePrice: 100, costPrice: 50 });
    const lo = await createProduct(t, { openingStock: 100, salePrice: 10, costPrice: 9 });
    const none = await createProduct(t, { openingStock: 5 });
    await authed(staff.token).post("/api/sales").send({ items: [{ productId: hi.id, quantity: 10 }] }); // 1000
    await authed(t).post("/api/sales").send({ items: [{ productId: lo.id, quantity: 10 }], vat: 5 }); // 100 + 5 vat

    const hourly = await authed(t).get("/api/reports/hourly");
    expect(hourly.body.hours).toHaveLength(24);
    expect(hourly.body.hours.reduce((s: number, h: { sales: number }) => s + h.sales, 0)).toBe(2);
    expect(hourly.body.heatmap).toHaveLength(7);

    const st = await authed(t).get("/api/reports/staff");
    const row = st.body.items.find((i: { user: { id: string } }) => i.user.id === staff.id);
    expect(row).toMatchObject({ sales: 1, revenue: "1000", commission: "20", commissionPercent: "2" });

    const m = await authed(t).get("/api/reports/margins");
    const mHi = m.body.items.find((i: { product: { id: string } }) => i.product.id === hi.id);
    expect(mHi).toMatchObject({ revenue: "1000", cost: "500", profit: "500", marginPercent: 50 });

    const abc = await authed(t).get("/api/reports/abc");
    const cls = Object.fromEntries(abc.body.items.map((i: { product: { id: string }; class: string }) => [i.product.id, i.class]));
    expect(cls[hi.id]).toBe("A");
    expect(cls[none.id]).toBe("C");
    expect(abc.body.summary.map((s: { class: string }) => s.class)).toEqual(["A", "B", "C"]);

    const vat = await authed(t).get("/api/reports/vat");
    expect(vat.body.totals).toMatchObject({ vatCollected: "5", netVatPayable: "5", grossSales: "1105" });
    expect(vat.body.split.withVat.sales).toBe(1);

    expect((await authed(staff.token).get("/api/reports/hourly")).status).toBe(403);
  });
});

describe("cashbook opening balance", () => {
  it("lets the owner set money held before the cashbook started", async () => {
    const shop = await registerBusiness("Opening Shop");
    const t = shop.token;
    const acc = await authed(t).get("/api/cashbook/accounts");
    const cash = acc.body.items[0];
    expect(cash).toMatchObject({ type: "CASH", balance: "0" });
    await authed(t).post("/api/expenses").send({ amount: 30 });
    const up = await authed(t).put(`/api/cashbook/accounts/${cash.id}`).send({ openingBalance: 500 });
    expect(up.body).toMatchObject({ openingBalance: "500", balance: "470" });
    const mgr = await createMember(t, "MANAGER");
    expect((await authed(mgr.token).put(`/api/cashbook/accounts/${cash.id}`).send({ openingBalance: 1 })).status).toBe(403);
    const e = await authed(t).get(`/api/cashbook/entries?accountId=${cash.id}`);
    expect(e.body).toMatchObject({ opening: "500", closing: "470" });
  });
});
