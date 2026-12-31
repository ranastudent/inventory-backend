import { beforeAll, describe, expect, it } from "vitest";
import { authed, createCustomer, createMember, createProduct, createSupplier, registerBusiness, stockOf } from "./helpers";

let owner: string;
let other: string;
let staff: string;
let manager: string;

beforeAll(async () => {
  owner = (await registerBusiness("Trade Shop")).token;
  other = (await registerBusiness("Other Trade")).token;
  staff = (await createMember(owner, "STAFF")).token;
  manager = (await createMember(owner, "MANAGER")).token;
});

describe("purchases", () => {
  it("adds stock, updates cost price, supplier due and invoice numbers", async () => {
    const sup = await createSupplier(owner);
    const p1 = await createProduct(owner, { costPrice: 80, openingStock: 5 });
    const p2 = await createProduct(owner, { costPrice: 10 });
    const res = await authed(manager)
      .post("/api/purchases")
      .send({
        supplierId: sup.id,
        items: [
          { productId: p1.id, quantity: 10, unitCost: 85 },
          { productId: p2.id, quantity: "2.5", unitCost: "12.40" }
        ],
        discount: 10,
        paid: 500,
        method: "BKASH"
      });
    expect(res.status).toBe(201);
    expect(res.body.invoiceNo).toBe("PUR-000001");
    expect(res.body.subtotal).toBe("881"); // 850 + 31
    expect(res.body.total).toBe("871");
    expect(res.body.due).toBe("371");
    expect(res.body.paymentMethod).toBe("BKASH");
    expect(await stockOf(owner, p1.id)).toBe("15");
    expect(await stockOf(owner, p2.id)).toBe("2.5");
    expect((await authed(owner).get(`/api/products/${p1.id}`)).body.costPrice).toBe("85");
    expect((await authed(owner).get(`/api/suppliers/${sup.id}`)).body.balanceDue).toBe("371");

    const second = await authed(owner).post("/api/purchases").send({ items: [{ productId: p2.id, quantity: 1, unitCost: 12 }] });
    expect(second.body.invoiceNo).toBe("PUR-000002");
    expect(second.body.due).toBe("0");

    // Numbering is per business
    const op = await createProduct(other);
    const foreign = await authed(other).post("/api/purchases").send({ items: [{ productId: op.id, quantity: 1, unitCost: 1 }] });
    expect(foreign.body.invoiceNo).toBe("PUR-000001");

    const list = await authed(owner).get("/api/purchases");
    expect(list.body.total).toBe(2);
    const detail = await authed(owner).get(`/api/purchases/${res.body.id}`);
    expect(detail.body.items).toHaveLength(2);
    expect((await authed(other).get(`/api/purchases/${res.body.id}`)).status).toBe(404);
  });

  it("validates purchases", async () => {
    const p = await createProduct(owner);
    const op = await createProduct(other);
    // due without supplier
    expect((await authed(owner).post("/api/purchases").send({ items: [{ productId: p.id, quantity: 1, unitCost: 10 }], paid: 0 })).status).toBe(400);
    // product of another business
    expect((await authed(owner).post("/api/purchases").send({ items: [{ productId: op.id, quantity: 1, unitCost: 10 }] })).status).toBe(400);
    // empty items / negative quantity
    expect((await authed(owner).post("/api/purchases").send({ items: [] })).status).toBe(400);
    expect((await authed(owner).post("/api/purchases").send({ items: [{ productId: p.id, quantity: -1, unitCost: 10 }] })).status).toBe(400);
    // staff cannot purchase
    expect((await authed(staff).post("/api/purchases").send({ items: [{ productId: p.id, quantity: 1, unitCost: 10 }] })).status).toBe(403);
    expect(await stockOf(owner, p.id)).toBe("0");
  });
});

describe("sales", () => {
  it("sells, reduces stock, records cost and profit, returns change", async () => {
    const p = await createProduct(owner, { costPrice: 60, salePrice: 100, openingStock: 10 });
    const res = await authed(staff)
      .post("/api/sales")
      .send({ items: [{ productId: p.id, quantity: 3 }], discount: 20, vat: 14, paid: 500 });
    expect(res.status).toBe(201);
    expect(res.body.invoiceNo).toMatch(/^INV-\d{6}$/);
    expect(res.body.subtotal).toBe("300");
    expect(res.body.total).toBe("294");
    expect(res.body.paid).toBe("294");
    expect(res.body.change).toBe("206");
    expect(res.body.due).toBe("0");
    // staff does not see cost/profit
    expect(res.body).not.toHaveProperty("costTotal");
    expect(res.body).not.toHaveProperty("profit");
    expect(await stockOf(owner, p.id)).toBe("7");

    const ownerView = await authed(owner).get(`/api/sales/${res.body.id}`);
    expect(ownerView.body.costTotal).toBe("180");
    expect(ownerView.body.profit).toBe("100"); // 294 - 14 vat - 180
    expect(ownerView.body.business.name).toBe("Trade Shop");
    expect(ownerView.body.items[0].product.name).toBe(p.name);
    const mv = await authed(owner).get(`/api/products/${p.id}/movements`);
    expect(mv.body.items[0]).toMatchObject({ type: "SALE", quantity: "-3", refType: "SALE", refId: res.body.id });
  });

  it("rejects insufficient stock without changing anything", async () => {
    const a = await createProduct(owner, { openingStock: 5 });
    const b = await createProduct(owner, { openingStock: 1 });
    const res = await authed(owner)
      .post("/api/sales")
      .send({ items: [{ productId: a.id, quantity: 2 }, { productId: b.id, quantity: 2 }] });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Insufficient stock/);
    expect(await stockOf(owner, a.id)).toBe("5"); // rolled back
    expect(await stockOf(owner, b.id)).toBe("1");
    // same product twice in one sale counts in total
    const dup = await authed(owner).post("/api/sales").send({ items: [{ productId: a.id, quantity: 3 }, { productId: a.id, quantity: 3 }] });
    expect(dup.status).toBe(400);
    expect(await stockOf(owner, a.id)).toBe("5");
  });

  it("never oversells under concurrent checkouts", async () => {
    const p = await createProduct(owner, { openingStock: 5 });
    const results = await Promise.all(
      Array.from({ length: 4 }, () => authed(owner).post("/api/sales").send({ items: [{ productId: p.id, quantity: 2 }] }))
    );
    const ok = results.filter((r) => r.status === 201).length;
    expect(ok).toBe(2);
    expect(await stockOf(owner, p.id)).toBe("1");
  });

  it("requires a customer for due and enforces the credit limit", async () => {
    const p = await createProduct(owner, { salePrice: 100, openingStock: 50 });
    expect((await authed(owner).post("/api/sales").send({ items: [{ productId: p.id, quantity: 1 }], paid: 0 })).status).toBe(400);

    const c = await createCustomer(owner, { creditLimit: 250 });
    const s1 = await authed(owner).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 2 }], paid: 0, paymentMethod: "DUE" });
    expect(s1.status).toBe(201);
    expect(s1.body.due).toBe("200");
    expect((await authed(owner).get(`/api/customers/${c.id}`)).body.balanceDue).toBe("200");
    const s2 = await authed(owner).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 1 }], paid: 0 });
    expect(s2.status).toBe(400);
    expect(s2.body.error).toMatch(/Credit limit/);
    const s3 = await authed(owner).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 1 }], paid: 50 });
    expect(s3.status).toBe(201);
    expect((await authed(owner).get(`/api/customers/${c.id}`)).body.balanceDue).toBe("250");

    // customer of another business cannot be used
    const oc = await createCustomer(other);
    expect((await authed(owner).post("/api/sales").send({ customerId: oc.id, items: [{ productId: p.id, quantity: 1 }] })).status).toBe(400);
  });

  it("lists with filters and isolates tenants", async () => {
    const shop = (await registerBusiness("Sales List")).token;
    const p = await createProduct(shop, { openingStock: 10 });
    const c = await createCustomer(shop);
    await authed(shop).post("/api/sales").send({ items: [{ productId: p.id, quantity: 1 }] });
    await authed(shop).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 1 }] });
    expect((await authed(shop).get("/api/sales")).body.total).toBe(2);
    expect((await authed(shop).get(`/api/sales?customerId=${c.id}`)).body.total).toBe(1);
    const today = new Date(Date.now() + 6 * 3600000).toISOString().slice(0, 10);
    expect((await authed(shop).get(`/api/sales?from=${today}&to=${today}`)).body.total).toBe(2);
    expect((await authed(shop).get("/api/sales?from=2000-01-01&to=2000-01-02")).body.total).toBe(0);
    const first = (await authed(shop).get("/api/sales")).body.items[0];
    expect((await authed(other).get(`/api/sales/${first.id}`)).status).toBe(404);
  });
});

describe("payments and ledgers", () => {
  it("customer payments reduce due and the ledger reconciles", async () => {
    const p = await createProduct(owner, { salePrice: 100, openingStock: 20 });
    const c = await createCustomer(owner, { openingBalance: 50 });
    await authed(owner).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 3 }], paid: 100 });
    expect((await authed(owner).get(`/api/customers/${c.id}`)).body.balanceDue).toBe("250");

    expect((await authed(owner).post("/api/payments").send({ partyType: "CUSTOMER", customerId: c.id, amount: 300 })).status).toBe(400);
    const pay = await authed(staff).post("/api/payments").send({ partyType: "CUSTOMER", customerId: c.id, amount: 120, method: "NAGAD" });
    expect(pay.status).toBe(201);
    expect((await authed(owner).get(`/api/customers/${c.id}`)).body.balanceDue).toBe("130");

    const ledger = await authed(owner).get(`/api/customers/${c.id}/ledger`);
    expect(ledger.status).toBe(200);
    expect(ledger.body.openingBalance).toBe("50");
    expect(ledger.body.entries.map((e: { type: string }) => e.type)).toEqual(["SALE", "PAYMENT"]);
    expect(ledger.body.entries[0]).toMatchObject({ debit: "300", credit: "100", balance: "250" });
    expect(ledger.body.entries[1]).toMatchObject({ credit: "120", balance: "130" });
    expect(ledger.body.closingBalance).toBe("130");
    expect((await authed(other).get(`/api/customers/${c.id}/ledger`)).status).toBe(404);
    expect((await authed(owner).get("/api/customers?hasDue=true")).body.items.some((x: { id: string }) => x.id === c.id)).toBe(true);
  });

  it("supplier payments, ledger and role checks", async () => {
    const sup = await createSupplier(owner);
    const p = await createProduct(owner);
    await authed(owner).post("/api/purchases").send({ supplierId: sup.id, items: [{ productId: p.id, quantity: 10, unitCost: 50 }], paid: 100 });
    expect((await authed(staff).post("/api/payments").send({ partyType: "SUPPLIER", supplierId: sup.id, amount: 10 })).status).toBe(403);
    const pay = await authed(owner).post("/api/payments").send({ partyType: "SUPPLIER", supplierId: sup.id, amount: 150, method: "BANK" });
    expect(pay.status).toBe(201);
    expect((await authed(owner).get(`/api/suppliers/${sup.id}`)).body.balanceDue).toBe("250");
    const ledger = await authed(owner).get(`/api/suppliers/${sup.id}/ledger`);
    expect(ledger.body.entries.map((e: { balance: string }) => e.balance)).toEqual(["400", "250"]);
    expect((await authed(owner).post("/api/payments").send({ partyType: "SUPPLIER", amount: 1 })).status).toBe(400);
    // deleting a supplier with due is refused
    expect((await authed(owner).delete(`/api/suppliers/${sup.id}`)).status).toBe(400);
    const list = await authed(owner).get(`/api/payments?supplierId=${sup.id}`);
    expect(list.body.total).toBe(1);
    // staff only sees customer payments
    const staffList = await authed(staff).get("/api/payments?partyType=SUPPLIER");
    expect(staffList.body.items.every((x: { partyType: string }) => x.partyType === "CUSTOMER")).toBe(true);
  });

  it("customer/supplier CRUD is tenant isolated", async () => {
    const c = await createCustomer(owner, { name: "Isolated" });
    expect((await authed(other).get(`/api/customers/${c.id}`)).status).toBe(404);
    expect((await authed(other).put(`/api/customers/${c.id}`).send({ name: "x" })).status).toBe(404);
    expect((await authed(staff).put(`/api/customers/${c.id}`).send({ creditLimit: 1000 })).status).toBe(400);
    expect((await authed(owner).put(`/api/customers/${c.id}`).send({ phone: "01811111111" })).body.phone).toBe("01811111111");
    expect((await authed(staff).delete(`/api/customers/${c.id}`)).status).toBe(403);
    expect((await authed(owner).delete(`/api/customers/${c.id}`)).status).toBe(204);
    expect((await authed(staff).post("/api/suppliers").send({ name: "S" })).status).toBe(403);
  });
});
