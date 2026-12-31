import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app, authed, createCustomer, createMember, createProduct, createSupplier, registerBusiness } from "./helpers";
import { setNotifier, type Message } from "../src/lib/notifier";

let owner: string;
let staff: string;
let manager: string;
let productA: { id: string };
let productB: { id: string };

beforeAll(async () => {
  owner = (await registerBusiness("Insight Shop")).token;
  staff = (await createMember(owner, "STAFF")).token;
  manager = (await createMember(owner, "MANAGER")).token;
  productA = await createProduct(owner, { name: "Alpha", costPrice: 50, salePrice: 80, openingStock: 20, reorderLevel: 2 });
  productB = await createProduct(owner, { name: "Beta", costPrice: 10, salePrice: 15, openingStock: 4, reorderLevel: 5 });
  await createProduct(owner, { name: "Gamma (dead)", costPrice: 5, salePrice: 9, openingStock: 7 });
  const c = await createCustomer(owner);
  await authed(owner).post("/api/sales").send({ items: [{ productId: productA.id, quantity: 2 }] }); // 160, cost 100
  await authed(owner).post("/api/sales").send({ customerId: c.id, items: [{ productId: productB.id, quantity: 1 }], paid: 5 }); // 15, cost 10, due 10
  const s = await createSupplier(owner);
  await authed(owner).post("/api/purchases").send({ supplierId: s.id, items: [{ productId: productB.id, quantity: 1, unitCost: 10 }], paid: 0 });
});

describe("dashboard", () => {
  it("returns today's and month numbers", async () => {
    const res = await authed(owner).get("/api/dashboard");
    expect(res.status).toBe(200);
    expect(res.body.todaySales).toBe("175");
    expect(res.body.todaySalesCount).toBe(2);
    expect(res.body.todayProfit).toBe("65");
    expect(res.body.monthSales).toBe("175");
    expect(res.body.customerDue).toBe("10");
    expect(res.body.supplierDue).toBe("10");
    expect(res.body.lowStockCount).toBe(1); // Beta: 4 - 1 + 1 = 4 <= 5
    expect(res.body.lowStock[0].name).toBe("Beta");
    expect(res.body.recentSales).toHaveLength(2);
    expect(res.body.salesLast7Days).toHaveLength(7);
    expect(res.body.salesLast7Days[6].total).toBe("175");
    // stock value at cost: Alpha 18*50 + Beta 4*10 + Gamma 7*5
    expect(res.body.stockValue).toBe("975");
  });

  it("hides profit and stock value from staff", async () => {
    const res = await authed(staff).get("/api/dashboard");
    expect(res.status).toBe(200);
    expect(res.body.todaySales).toBe("175");
    expect(res.body).not.toHaveProperty("todayProfit");
    expect(res.body).not.toHaveProperty("monthProfit");
    expect(res.body).not.toHaveProperty("stockValue");
    expect(res.body.salesLast7Days[0]).not.toHaveProperty("profit");
  });
});

describe("reports", () => {
  it("sales report with daily totals and profit", async () => {
    const res = await authed(manager).get("/api/reports/sales");
    expect(res.status).toBe(200);
    expect(res.body.totals.total).toBe("175");
    expect(res.body.totals.profit).toBe("65");
    expect(res.body.days.length).toBeGreaterThanOrEqual(30);
    expect(res.body.days.at(-1).total).toBe("175");
    expect((await authed(owner).get("/api/reports/sales?from=bad")).status).toBe(400);
    expect((await authed(staff).get("/api/reports/sales")).status).toBe(403);
  });

  it("stock valuation", async () => {
    const res = await authed(owner).get("/api/reports/stock");
    expect(res.body.totals.stockValue).toBe("975");
    expect(res.body.totals.products).toBe(3);
    expect(res.body.items.find((i: { name: string }) => i.name === "Alpha").stockValue).toBe("900");
  });

  it("top products and dead stock", async () => {
    const top = await authed(owner).get("/api/reports/top-products");
    expect(top.body.items[0]).toMatchObject({ name: "Alpha", quantity: "2", revenue: "160", profit: "60" });
    const dead = await authed(owner).get("/api/reports/dead-stock?days=30");
    expect(dead.body.items.map((i: { name: string }) => i.name)).toEqual(["Gamma (dead)"]);
    expect(dead.body.totalValue).toBe("35");
  });
});

describe("users and activity", () => {
  it("only the owner manages users", async () => {
    expect((await authed(manager).get("/api/users")).status).toBe(403);
    const list = await authed(owner).get("/api/users");
    expect(list.body).toHaveLength(3);
    expect(list.body[0]).not.toHaveProperty("passwordHash");
    expect((await authed(owner).post("/api/users").send({ name: "Boss", email: "boss@test.local", password: "password123", role: "OWNER" })).status).toBe(400);

    const staffUser = list.body.find((u: { role: string }) => u.role === "STAFF");
    const promoted = await authed(owner).patch(`/api/users/${staffUser.id}`).send({ role: "MANAGER" });
    expect(promoted.body.role).toBe("MANAGER");
    const ownerUser = list.body.find((u: { role: string }) => u.role === "OWNER");
    expect((await authed(owner).patch(`/api/users/${ownerUser.id}`).send({ active: false })).status).toBe(400);

    // deactivated user can no longer log in
    await authed(owner).patch(`/api/users/${staffUser.id}`).send({ active: false });
    const login = await request(app).post("/api/auth/login").send({ email: staffUser.email, password: "password123" });
    expect(login.status).toBe(401);

    const other = (await registerBusiness("Other Users")).token;
    expect((await authed(other).patch(`/api/users/${staffUser.id}`).send({ active: true })).status).toBe(404);
  });

  it("activity log records important writes", async () => {
    const res = await authed(manager).get("/api/activity?pageSize=100");
    expect(res.status).toBe(200);
    const actions = res.body.items.map((a: { entity: string; action: string }) => `${a.entity}:${a.action}`);
    expect(actions).toContain("sale:create");
    expect(actions).toContain("purchase:create");
    expect(actions).toContain("product:create");
    expect(res.body.items[0].userName).toBeTruthy();
    // This staff user was deactivated in the previous test: since Phase 6 their token stops working at once
    expect((await authed(staff).get("/api/activity")).status).toBe(401);
  });
});

describe("cron", () => {
  const sent: Message[] = [];
  beforeAll(() => {
    process.env.CRON_SECRET = "test-cron-secret";
    setNotifier({ name: "memory", send: async (m) => (sent.push(m), { provider: "memory", delivered: true }) });
  });
  afterAll(() => {
    delete process.env.CRON_SECRET;
    setNotifier(null);
  });

  it("rejects missing or wrong secret", async () => {
    expect((await request(app).post("/api/cron/daily-summary")).status).toBe(401);
    expect((await request(app).post("/api/cron/daily-summary").set("x-cron-secret", "nope")).status).toBe(401);
    expect((await request(app).post("/api/cron/unknown").set("x-cron-secret", "test-cron-secret")).status).toBe(404);
  });

  it("builds daily summaries and low stock alerts", async () => {
    const res = await request(app).post("/api/cron/daily-summary").set("x-cron-secret", "test-cron-secret");
    expect(res.status).toBe(200);
    const mine = res.body.results.find((r: { summary: { salesTotal: string } }) => r.summary.salesTotal === "175");
    expect(mine.summary.salesCount).toBe(2);
    expect(mine.sent.delivered).toBe(true);
    expect(sent.some((m) => m.subject.startsWith("Insight Shop"))).toBe(true);

    const low = await request(app).post("/api/cron/low-stock").set("x-cron-secret", "test-cron-secret");
    expect(low.status).toBe(200);
    expect(sent.some((m) => m.subject.includes("low stock") && m.text.includes("Beta"))).toBe(true);
  });
});

describe("meta", () => {
  it("is public and lists endpoints", async () => {
    const res = await request(app).get("/api/meta");
    expect(res.status).toBe(200);
    expect(typeof res.body.phase).toBe("number");
    expect(Array.isArray(res.body.endpoints)).toBe(true);
    const docs = await request(app).get("/api/meta/docs");
    expect(docs.body.endpoints.some((e: { path: string }) => e.path === "/api/sales")).toBe(true);
    expect(docs.body.markdown).toContain("# StockSathi API");
  });

  it("docs/API.md is up to date with src/meta/endpoints.ts", async () => {
    const { readFileSync } = await import("node:fs");
    const { renderMarkdown } = await import("../src/meta/markdown");
    expect(readFileSync("docs/API.md", "utf8")).toBe(renderMarkdown());
  });
});
