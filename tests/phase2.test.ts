import { beforeAll, describe, expect, it } from "vitest";
import { authed, createCustomer, createMember, createProduct, createSupplier, registerBusiness, stockOf } from "./helpers";

let owner: string;
let other: string;
let staff: string;

beforeAll(async () => {
  owner = (await registerBusiness("Phase Two Shop")).token;
  other = (await registerBusiness("Phase Two Other")).token;
  staff = (await createMember(owner, "STAFF")).token;
});

describe("sale returns", () => {
  it("restocks, reduces due first, refunds the rest, and limits quantities", async () => {
    const p = await createProduct(owner, { costPrice: 60, salePrice: 100, openingStock: 10 });
    const c = await createCustomer(owner);
    // 5 x 100 = 500, discount 50 -> 450, paid 300, due 150
    const sale = (await authed(owner).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 5 }], discount: 50, paid: 300 })).body;
    expect(await stockOf(owner, p.id)).toBe("5");

    const r = await authed(staff).post("/api/sale-returns").send({ saleId: sale.id, items: [{ productId: p.id, quantity: 2 }], note: "damaged" });
    expect(r.status).toBe(201);
    expect(r.body.returnNo).toBe("SRET-000001");
    expect(r.body.amount).toBe("180"); // 200 x 450/500
    expect(r.body.dueAdjusted).toBe("150");
    expect(r.body.refunded).toBe("30");
    expect(await stockOf(owner, p.id)).toBe("7");
    expect((await authed(owner).get(`/api/customers/${c.id}`)).body.balanceDue).toBe("0");

    // only 3 left to return
    const tooMany = await authed(owner).post("/api/sale-returns").send({ saleId: sale.id, items: [{ saleItemId: sale.items[0].id, quantity: 4 }] });
    expect(tooMany.status).toBe(400);
    const rest = await authed(owner).post("/api/sale-returns").send({ saleId: sale.id, items: [{ saleItemId: sale.items[0].id, quantity: 3 }] });
    expect(rest.status).toBe(201);
    expect(rest.body.refunded).toBe("270");
    expect(await stockOf(owner, p.id)).toBe("10");

    const ledger = await authed(owner).get(`/api/customers/${c.id}/ledger`);
    expect(ledger.body.entries.map((e: { type: string }) => e.type)).toEqual(["SALE", "SALE_RETURN", "SALE_RETURN"]);
    expect(ledger.body.entries.at(-1).balance).toBe("0");
    expect(ledger.body.closingBalance).toBe("0");

    const mv = await authed(owner).get(`/api/products/${p.id}/movements`);
    expect(mv.body.items[0].type).toBe("SALE_RETURN");
    expect((await authed(owner).get(`/api/sale-returns?saleId=${sale.id}`)).body.total).toBe(2);
    expect((await authed(other).get(`/api/sale-returns/${r.body.id}`)).status).toBe(404);
    expect((await authed(other).post("/api/sale-returns").send({ saleId: sale.id, items: [{ productId: p.id, quantity: 1 }] })).status).toBe(404);
  });

  it("nets returns out of sales totals and profit", async () => {
    const shop = (await registerBusiness("Net Shop")).token;
    const p = await createProduct(shop, { costPrice: 60, salePrice: 100, openingStock: 10 });
    const sale = (await authed(shop).post("/api/sales").send({ items: [{ productId: p.id, quantity: 4 }] })).body;
    await authed(shop).post("/api/sale-returns").send({ saleId: sale.id, items: [{ productId: p.id, quantity: 1 }] });
    const rep = await authed(shop).get("/api/reports/sales");
    expect(rep.body.totals.total).toBe("400");
    expect(rep.body.totals.returnsTotal).toBe("100");
    expect(rep.body.totals.netTotal).toBe("300");
    expect(rep.body.totals.profit).toBe("120"); // 160 - 40
    expect(rep.body.days.at(-1).netTotal).toBe("300");
    expect((await authed(shop).get("/api/dashboard")).body.todayProfit).toBe("120");
  });
});

describe("purchase returns", () => {
  it("removes stock and reduces supplier due", async () => {
    const sup = await createSupplier(owner);
    const p = await createProduct(owner);
    const pur = (await authed(owner).post("/api/purchases").send({ supplierId: sup.id, items: [{ productId: p.id, quantity: 10, unitCost: 50 }], paid: 400 })).body;
    const r = await authed(owner).post("/api/purchase-returns").send({ purchaseId: pur.id, items: [{ productId: p.id, quantity: 4 }] });
    expect(r.status).toBe(201);
    expect(r.body.returnNo).toBe("PRET-000001");
    expect(r.body.amount).toBe("200");
    expect(r.body.dueAdjusted).toBe("100");
    expect(r.body.received).toBe("100");
    expect(await stockOf(owner, p.id)).toBe("6");
    expect((await authed(owner).get(`/api/suppliers/${sup.id}`)).body.balanceDue).toBe("0");
    const ledger = await authed(owner).get(`/api/suppliers/${sup.id}/ledger`);
    expect(ledger.body.closingBalance).toBe("0");
    expect(ledger.body.entries.at(-1).type).toBe("PURCHASE_RETURN");

    // cannot send back goods already sold
    await authed(owner).post("/api/sales").send({ items: [{ productId: p.id, quantity: 6 }] });
    expect((await authed(owner).post("/api/purchase-returns").send({ purchaseId: pur.id, items: [{ productId: p.id, quantity: 1 }] })).status).toBe(400);
    expect((await authed(staff).post("/api/purchase-returns").send({ purchaseId: pur.id, items: [{ productId: p.id, quantity: 1 }] })).status).toBe(403);
  });
});

describe("expenses and profit & loss", () => {
  it("CRUD, isolation and P&L", async () => {
    const shop = (await registerBusiness("PnL Shop")).token;
    const rent = (await authed(shop).post("/api/expense-categories").send({ name: "Rent" })).body;
    expect((await authed(shop).post("/api/expense-categories").send({ name: "Rent" })).status).toBe(409);
    const e1 = await authed(shop).post("/api/expenses").send({ categoryId: rent.id, amount: 5000, note: "December" });
    expect(e1.status).toBe(201);
    await authed(shop).post("/api/expenses").send({ amount: 250, method: "BKASH", note: "tea" });
    const list = await authed(shop).get("/api/expenses");
    expect(list.body.total).toBe(2);
    expect(list.body.sum).toBe("5250");
    expect((await authed(shop).put(`/api/expenses/${e1.body.id}`).send({ amount: 4500 })).body.amount).toBe("4500");
    expect((await authed(other).get(`/api/expenses/${e1.body.id}`)).status).toBe(404);
    const foreignCat = (await authed(other).post("/api/expense-categories").send({ name: "X" })).body;
    expect((await authed(shop).post("/api/expenses").send({ amount: 1, categoryId: foreignCat.id })).status).toBe(400);
    expect((await authed(shop).post("/api/expenses").send({ amount: 0 })).status).toBe(400);

    const p = await createProduct(shop, { costPrice: 600, salePrice: 1000, openingStock: 20 });
    await authed(shop).post("/api/sales").send({ items: [{ productId: p.id, quantity: 10 }], vat: 500 }); // 10500, cost 6000
    const pl = await authed(shop).get("/api/reports/profit-loss");
    expect(pl.status).toBe(200);
    expect(pl.body.grossSales).toBe("10500");
    expect(pl.body.vat).toBe("500");
    expect(pl.body.revenue).toBe("10000");
    expect(pl.body.costOfGoodsSold).toBe("6000");
    expect(pl.body.grossProfit).toBe("4000");
    expect(pl.body.totalExpenses).toBe("4750");
    expect(pl.body.netProfit).toBe("-750");
    expect(pl.body.expenses[0]).toMatchObject({ category: "Rent", amount: "4500" });

    const member = await createMember(shop, "STAFF");
    expect((await authed(member.token).get("/api/expenses")).status).toBe(403);
    expect((await authed(shop).delete(`/api/expenses/${e1.body.id}`)).status).toBe(204);
  });
});

describe("barcode lookup", () => {
  it("finds by exact barcode, then SKU, only within the business", async () => {
    const p = await createProduct(owner, { barcode: "8941100500019", sku: "PEPSI-250" });
    expect((await authed(staff).get("/api/products/lookup?barcode=8941100500019")).body.id).toBe(p.id);
    expect((await authed(owner).get("/api/products/lookup?barcode=PEPSI-250")).body.id).toBe(p.id);
    expect((await authed(owner).get("/api/products/lookup?barcode=89411005")).status).toBe(404);
    expect((await authed(other).get("/api/products/lookup?barcode=8941100500019")).status).toBe(404);
    expect((await authed(owner).get("/api/products/lookup")).status).toBe(400);
  });
});

describe("settings", () => {
  it("owner updates settings; VAT % applies to sales without explicit vat", async () => {
    const shop = (await registerBusiness("Settings Shop")).token;
    const s = await authed(shop).put("/api/settings").send({ address: "Mirpur 10, Dhaka", vatPercent: 5, invoiceFooter: "ধন্যবাদ, আবার আসবেন", language: "bn" });
    expect(s.status).toBe(200);
    expect(s.body.vatPercent).toBe("5");
    expect((await authed(shop).get("/api/settings")).body.invoiceFooter).toBe("ধন্যবাদ, আবার আসবেন");
    expect((await authed(shop).put("/api/settings").send({ vatPercent: 150 })).status).toBe(400);
    const m = await createMember(shop, "MANAGER");
    expect((await authed(m.token).put("/api/settings").send({ name: "Hacked" })).status).toBe(403);

    const p = await createProduct(shop, { salePrice: 100, openingStock: 5 });
    const sale = await authed(shop).post("/api/sales").send({ items: [{ productId: p.id, quantity: 2 }], discount: 20 });
    expect(sale.body.vat).toBe("9"); // (200-20) x 5%
    expect(sale.body.total).toBe("189");
    const noVat = await authed(shop).post("/api/sales").send({ items: [{ productId: p.id, quantity: 1 }], vat: 0 });
    expect(noVat.body.vat).toBe("0");
  });
});

describe("exports", () => {
  it("exports reports as CSV and PDF, and invoices as PDF", async () => {
    const shop = (await registerBusiness("Export Shop")).token;
    const p = await createProduct(shop, { name: "মিনিকেট চাল ৫ কেজি", salePrice: 400, costPrice: 350, openingStock: 10 });
    const c = await createCustomer(shop, { name: "করিম" });
    const sale = (await authed(shop).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 2 }] })).body;

    const csv = await authed(shop).get("/api/export/reports/stock?format=csv");
    expect(csv.status).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.text.charCodeAt(0)).toBe(0xfeff);
    expect(csv.text).toContain("মিনিকেট চাল ৫ কেজি");

    for (const name of ["sales", "stock", "top-products", "dead-stock", "profit-loss", "expenses"]) {
      const pdf = await authed(shop).get(`/api/export/reports/${name}?format=pdf`).buffer(true).parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
      expect(pdf.status, name).toBe(200);
      expect(pdf.headers["content-type"]).toBe("application/pdf");
      expect((pdf.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");
    }
    expect((await authed(shop).get("/api/export/reports/unknown")).status).toBe(404);

    const inv = await authed(shop).get(`/api/export/sales/${sale.id}`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(inv.status).toBe(200);
    expect((inv.body as Buffer).subarray(0, 4).toString()).toBe("%PDF");
    expect(inv.headers["content-disposition"]).toContain(sale.invoiceNo);
    expect((await authed(other).get(`/api/export/sales/${sale.id}`)).status).toBe(404);
    const member = await createMember(shop, "STAFF");
    expect((await authed(member.token).get("/api/export/reports/stock")).status).toBe(403);
    expect((await authed(member.token).get(`/api/export/sales/${sale.id}?format=csv`)).status).toBe(200);
  });
});

describe("reorder suggestions (statistical)", () => {
  it("suggests quantities from sales velocity and lead time, grouped by supplier", async () => {
    const shop = (await registerBusiness("Reorder Shop")).token;
    const sup = await createSupplier(shop, { name: "Fast Supplier", leadTimeDays: 3 });
    expect(sup.leadTimeDays).toBe(3);
    const fast = await createProduct(shop, { name: "Fast mover", costPrice: 10, salePrice: 15 });
    const slow = await createProduct(shop, { name: "Slow mover", costPrice: 10, salePrice: 15, openingStock: 100 });
    await authed(shop).post("/api/purchases").send({ supplierId: sup.id, items: [{ productId: fast.id, quantity: 40, unitCost: 10 }] });
    // sell 30 today: avg 1/day over 30 days, stock 10 -> 10 days cover > 3 day lead... make it urgent:
    await authed(shop).post("/api/sales").send({ items: [{ productId: fast.id, quantity: 38 }] });
    const res = await authed(shop).get("/api/reports/reorder");
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    const draft = res.body.drafts[0];
    expect(draft.supplierName).toBe("Fast Supplier");
    const line = draft.lines[0];
    expect(line.name).toBe("Fast mover");
    expect(line.leadTimeDays).toBe(3);
    expect(line.avgDailySales).toBeCloseTo(38 / 30, 2);
    expect(line.quantity).toBeGreaterThan(0);
    expect(draft.lines.some((l: { productId: string }) => l.productId === slow.id)).toBe(false);
  });
});
