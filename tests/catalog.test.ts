import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app, authed, createMember, createProduct, registerBusiness, stockOf } from "./helpers";

let owner: string;
let other: string;
let staff: string;

beforeAll(async () => {
  owner = (await registerBusiness("Catalog Shop")).token;
  other = (await registerBusiness("Other Shop")).token;
  staff = (await createMember(owner, "STAFF")).token;
});

describe("categories", () => {
  it("CRUD with duplicate protection and tenant isolation", async () => {
    const c = await authed(owner).post("/api/categories").send({ name: "Rice" });
    expect(c.status).toBe(201);
    expect((await authed(owner).post("/api/categories").send({ name: "Rice" })).status).toBe(409);
    // Same name is fine in another business
    expect((await authed(other).post("/api/categories").send({ name: "Rice" })).status).toBe(201);

    const list = await authed(owner).get("/api/categories");
    expect(list.body.map((x: { name: string }) => x.name)).toEqual(["Rice"]);
    expect(list.body[0].productCount).toBe(0);

    expect((await authed(other).put(`/api/categories/${c.body.id}`).send({ name: "Hack" })).status).toBe(404);
    expect((await authed(owner).put(`/api/categories/${c.body.id}`).send({ name: "Rice & Grain" })).body.name).toBe("Rice & Grain");
    expect((await authed(staff).post("/api/categories").send({ name: "X" })).status).toBe(403);
    expect((await authed(owner).delete(`/api/categories/${c.body.id}`)).status).toBe(204);
  });
});

describe("products", () => {
  it("creates with opening stock movement and auto SKU", async () => {
    const p = await createProduct(owner, { name: "Miniket Rice 5kg", openingStock: 20, costPrice: "350.50" });
    expect(p.sku).toMatch(/^SKU-\d{6}$/);
    expect(p.stock).toBe("20");
    expect(p.costPrice).toBe("350.5");
    const mv = await authed(owner).get(`/api/products/${p.id}/movements`);
    expect(mv.body.total).toBe(1);
    expect(mv.body.items[0].type).toBe("OPENING");
    expect(mv.body.items[0].quantity).toBe("20");
  });

  it("rejects a category from another business", async () => {
    const c = await authed(other).post("/api/categories").send({ name: "Foreign" });
    const res = await authed(owner).post("/api/products").send({ name: "X", categoryId: c.body.id });
    expect(res.status).toBe(400);
  });

  it("searches, filters low stock and paginates", async () => {
    const shop = (await registerBusiness("Search Shop")).token;
    const cat = (await authed(shop).post("/api/categories").send({ name: "Oil" })).body;
    await createProduct(shop, { name: "Soybean Oil 1L", barcode: "8901234567890", categoryId: cat.id, openingStock: 50, reorderLevel: 10 });
    await createProduct(shop, { name: "Mustard Oil 1L", openingStock: 3, reorderLevel: 10 });
    await createProduct(shop, { name: "Sugar 1kg", openingStock: 100 });

    const q = await authed(shop).get("/api/products?q=oil");
    expect(q.body.total).toBe(2);
    expect((await authed(shop).get("/api/products?q=8901234567890")).body.items[0].name).toBe("Soybean Oil 1L");
    expect((await authed(shop).get(`/api/products?categoryId=${cat.id}`)).body.total).toBe(1);
    const low = await authed(shop).get("/api/products?lowStock=true");
    expect(low.body.items.map((p: { name: string }) => p.name)).toEqual(["Mustard Oil 1L"]);
    expect(low.body.items[0].lowStock).toBe(true);
    const page = await authed(shop).get("/api/products?pageSize=2&page=2");
    expect(page.body.items).toHaveLength(1);
    expect(page.body.total).toBe(3);
    // other tenants see nothing
    expect((await authed(other).get("/api/products?q=oil")).body.total).toBe(0);
  });

  it("updates, soft-deletes and hides inactive products", async () => {
    const p = await createProduct(owner, { name: "Temp Item" });
    const up = await authed(owner).put(`/api/products/${p.id}`).send({ salePrice: 120 });
    expect(up.body.salePrice).toBe("120");
    expect((await authed(other).get(`/api/products/${p.id}`)).status).toBe(404);
    expect((await authed(other).delete(`/api/products/${p.id}`)).status).toBe(404);
    expect((await authed(owner).delete(`/api/products/${p.id}`)).status).toBe(204);
    const after = await authed(owner).get(`/api/products/${p.id}`);
    expect(after.body.active).toBe(false);
    expect((await authed(owner).get("/api/products?q=Temp Item")).body.total).toBe(0);
    expect((await authed(owner).get("/api/products?q=Temp Item&includeInactive=true")).body.total).toBe(1);
  });

  it("adjusts stock with signed quantity and never below zero", async () => {
    const p = await createProduct(owner, { openingStock: 10 });
    const minus = await authed(owner).post(`/api/products/${p.id}/adjust`).send({ quantity: -3, note: "damaged" });
    expect(minus.status).toBe(201);
    expect(minus.body.product.stock).toBe("7");
    expect(minus.body.movement.type).toBe("ADJUSTMENT");
    expect((await authed(owner).post(`/api/products/${p.id}/adjust`).send({ quantity: 2.5 })).body.product.stock).toBe("9.5");
    expect((await authed(owner).post(`/api/products/${p.id}/adjust`).send({ quantity: -100 })).status).toBe(400);
    expect((await authed(owner).post(`/api/products/${p.id}/adjust`).send({ quantity: 0 })).status).toBe(400);
    expect((await authed(staff).post(`/api/products/${p.id}/adjust`).send({ quantity: 1 })).status).toBe(403);
    expect((await authed(other).post(`/api/products/${p.id}/adjust`).send({ quantity: 1 })).status).toBe(404);
    expect(await stockOf(owner, p.id)).toBe("9.5");
    expect((await authed(owner).get(`/api/products/${p.id}/movements`)).body.total).toBe(3);
  });

  it("hides cost fields from STAFF", async () => {
    const p = await createProduct(owner, { costPrice: 55 });
    const res = await authed(staff).get(`/api/products/${p.id}`);
    expect(res.status).toBe(200);
    expect(res.body.salePrice).toBe("100");
    expect(res.body).not.toHaveProperty("costPrice");
    const list = await authed(staff).get("/api/products");
    expect(list.body.items[0]).not.toHaveProperty("costPrice");
    expect((await authed(staff).post("/api/products").send({ name: "Nope" })).status).toBe(403);
  });

  it("requires auth", async () => {
    expect((await request(app).get("/api/products")).status).toBe(401);
  });
});
