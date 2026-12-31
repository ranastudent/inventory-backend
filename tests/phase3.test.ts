import { afterEach, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import ExcelJS from "exceljs";
import { app, authed, createCustomer, createMember, createProduct, createSupplier, registerBusiness, stockOf } from "./helpers";
import { setAiClient, type AiMessage } from "../src/lib/ai";
import { setSmsProvider } from "../src/lib/sms";
import { bdHour, isOddHour } from "../src/services/anomalies";
import { heuristicMapping, parseCsv, toNumber } from "../src/routes/import";

const iso = (days: number) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

let owner: string;
let staff: string;
let manager: string;
let other: string;

beforeAll(async () => {
  owner = (await registerBusiness("Phase3 Shop")).token;
  other = (await registerBusiness("Other Shop")).token;
  staff = (await createMember(owner, "STAFF")).token;
  manager = (await createMember(owner, "MANAGER")).token;
});

afterEach(() => {
  setAiClient(null);
  setSmsProvider(null);
});

describe("warehouses and transfers", () => {
  it("creates a default warehouse holding existing stock, transfers between warehouses", async () => {
    const p = await createProduct(owner, { name: "Soap", openingStock: 10 });
    const list = await authed(owner).get("/api/warehouses");
    expect(list.status).toBe(200);
    const main = list.body.find((w: { isDefault: boolean }) => w.isDefault);
    expect(main.name).toBe("Main");

    const shop2 = await authed(manager).post("/api/warehouses").send({ name: "Branch 2", address: "Mirpur" });
    expect(shop2.status).toBe(201);
    expect((await authed(staff).post("/api/warehouses").send({ name: "Nope" })).status).toBe(403);

    const t = await authed(owner)
      .post("/api/transfers")
      .send({ fromWarehouseId: main.id, toWarehouseId: shop2.body.id, items: [{ productId: p.id, quantity: 4 }] });
    expect(t.status).toBe(201);
    expect(t.body.transferNo).toBe("TRF-000001");
    expect(await stockOf(owner, p.id)).toBe("10");

    const ps = await authed(owner).get(`/api/products/${p.id}/stock`);
    const by = Object.fromEntries(ps.body.warehouses.map((w: { name: string; quantity: string }) => [w.name, w.quantity]));
    expect(by).toEqual({ Main: "6", "Branch 2": "4" });

    const wstock = await authed(owner).get(`/api/warehouses/${shop2.body.id}/stock`);
    expect(wstock.body.items[0]).toMatchObject({ id: p.id, quantity: "4" });

    // Cannot move more than the source holds
    const tooMuch = await authed(owner)
      .post("/api/transfers")
      .send({ fromWarehouseId: shop2.body.id, toWarehouseId: main.id, items: [{ productId: p.id, quantity: 5 }] });
    expect(tooMuch.status).toBe(400);
    expect((await authed(staff).get("/api/transfers")).status).toBe(403);

    // Sales come out of the chosen warehouse only
    const oversell = await authed(owner).post("/api/sales").send({ warehouseId: shop2.body.id, items: [{ productId: p.id, quantity: 5 }] });
    expect(oversell.status).toBe(400);
    const sale = await authed(owner).post("/api/sales").send({ warehouseId: shop2.body.id, items: [{ productId: p.id, quantity: 3 }] });
    expect(sale.status).toBe(201);
    const after = await authed(owner).get(`/api/products/${p.id}/stock`);
    expect(after.body.warehouses.find((w: { name: string }) => w.name === "Branch 2").quantity).toBe("1");
    expect(after.body.total).toBe("7");

    // The default warehouse cannot be deactivated; a warehouse with stock neither
    expect((await authed(owner).put(`/api/warehouses/${main.id}`).send({ active: false })).status).toBe(400);
    expect((await authed(owner).put(`/api/warehouses/${shop2.body.id}`).send({ active: false })).status).toBe(400);
  });

  it("isolates warehouses between businesses", async () => {
    const mine = (await authed(owner).get("/api/warehouses")).body[0];
    const p = await createProduct(other, { openingStock: 2 });
    const theirs = (await authed(other).get("/api/warehouses")).body[0];
    expect((await authed(other).get(`/api/warehouses/${mine.id}/stock`)).status).toBe(404);
    const t = await authed(other)
      .post("/api/transfers")
      .send({ fromWarehouseId: theirs.id, toWarehouseId: mine.id, items: [{ productId: p.id, quantity: 1 }] });
    expect(t.status).toBe(400);
    expect((await authed(other).post("/api/sales").send({ warehouseId: mine.id, items: [{ productId: p.id, quantity: 1 }] })).status).toBe(400);
  });
});

describe("batches and expiry", () => {
  it("sells first-expiry-first-out, never sells expired stock, restores batches on return", async () => {
    const p = await createProduct(owner, { name: "Milk", trackBatch: true, costPrice: 50, salePrice: 70 });
    const s = await createSupplier(owner);
    const pur = await authed(owner)
      .post("/api/purchases")
      .send({
        supplierId: s.id,
        items: [
          { productId: p.id, quantity: 5, unitCost: 50, batchNo: "LATE", expiryDate: iso(60) },
          { productId: p.id, quantity: 3, unitCost: 50, batchNo: "SOON", expiryDate: iso(10) },
          { productId: p.id, quantity: 2, unitCost: 50, batchNo: "OLD", expiryDate: iso(-2) }
        ],
        paid: 0
      });
    expect(pur.status).toBe(201);
    expect(await stockOf(owner, p.id)).toBe("10");

    const sale = await authed(owner).post("/api/sales").send({ items: [{ productId: p.id, quantity: 4 }] });
    expect(sale.status).toBe(201);
    const allocs = sale.body.items[0].batches.map((b: { quantity: string; batch: { batchNo: string } }) => [b.batch.batchNo, b.quantity]);
    expect(allocs).toEqual([
      ["SOON", "3"],
      ["LATE", "1"]
    ]);

    // 4 unexpired left + 2 expired: selling 5 must fail
    const tooMuch = await authed(owner).post("/api/sales").send({ items: [{ productId: p.id, quantity: 5 }] });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error).toMatch(/expired/);

    const near = await authed(owner).get("/api/batches/near-expiry?days=30");
    expect(near.status).toBe(200);
    const nearNos = near.body.items.filter((i: { product: { id: string } }) => i.product.id === p.id).map((i: { batchNo: string }) => i.batchNo);
    expect(nearNos).toEqual(["OLD"]); // SOON is sold out
    expect(near.body.expiredCount).toBeGreaterThanOrEqual(1);

    const ret = await authed(owner).post("/api/sale-returns").send({ saleId: sale.body.id, items: [{ productId: p.id, quantity: 2 }] });
    expect(ret.status).toBe(201);
    const batches = await authed(owner).get(`/api/batches?productId=${p.id}`);
    const q = Object.fromEntries(batches.body.items.map((b: { batchNo: string; quantity: string }) => [b.batchNo, b.quantity]));
    expect(q).toEqual({ SOON: "2", LATE: "4", OLD: "2" });

    // Written-off expired stock comes out of the chosen batch
    const old = batches.body.items.find((b: { batchNo: string }) => b.batchNo === "OLD");
    const adj = await authed(owner).post(`/api/products/${p.id}/adjust`).send({ quantity: -2, batchId: old.id, note: "expired" });
    expect(adj.status).toBe(201);
    expect(adj.body.movement.batchId).toBe(old.id);

    // Expiry alerts via cron, once per batch per week
    process.env.CRON_SECRET = "test-cron-secret";
    const c1 = await request(app).post("/api/cron/expiry-alerts").set("x-cron-secret", "test-cron-secret");
    expect(c1.status).toBe(200);
    const alerts = await authed(owner).get("/api/alerts?type=NEAR_EXPIRY");
    expect(alerts.body.items.some((a: { message: string }) => a.message.includes("Milk batch SOON"))).toBe(true);
    const count = alerts.body.total;
    await request(app).post("/api/cron/expiry-alerts").set("x-cron-secret", "test-cron-secret");
    expect((await authed(owner).get("/api/alerts?type=NEAR_EXPIRY")).body.total).toBe(count);
  });

  it("returns goods to the supplier from that purchase's batch", async () => {
    const p = await createProduct(owner, { name: "Juice", trackBatch: true });
    const pur = await authed(owner)
      .post("/api/purchases")
      .send({ items: [{ productId: p.id, quantity: 6, unitCost: 20, batchNo: "J1", expiryDate: iso(90) }], paid: 120 });
    const ret = await authed(owner).post("/api/purchase-returns").send({ purchaseId: pur.body.id, items: [{ productId: p.id, quantity: 2 }] });
    expect(ret.status).toBe(201);
    const b = await authed(owner).get(`/api/batches?productId=${p.id}`);
    expect(b.body.items[0].quantity).toBe("4");
  });
});

describe("variants", () => {
  it("creates size/colour variants with their own stock", async () => {
    const shirt = await createProduct(owner, { name: "T-Shirt", sku: "TS", costPrice: 200, salePrice: 350 });
    const v1 = await authed(owner).post(`/api/products/${shirt.id}/variants`).send({ attributes: { size: "M", colour: "Red" }, openingStock: 5 });
    expect(v1.status).toBe(201);
    expect(v1.body).toMatchObject({ name: "T-Shirt (M, Red)", sku: "TS-M-RED", parentId: shirt.id, salePrice: "350", stock: "5" });
    const v2 = await authed(owner).post(`/api/products/${shirt.id}/variants`).send({ attributes: { size: "L", colour: "Red" }, salePrice: 380, openingStock: 2 });
    expect(v2.status).toBe(201);
    const dup = await authed(owner).post(`/api/products/${shirt.id}/variants`).send({ attributes: { colour: "red", size: "m" } });
    expect(dup.status).toBe(400);
    expect((await authed(owner).post(`/api/products/${v1.body.id}/variants`).send({ attributes: { size: "S" } })).status).toBe(400);
    expect((await authed(staff).post(`/api/products/${shirt.id}/variants`).send({ attributes: { size: "S" } })).status).toBe(403);

    const list = await authed(staff).get(`/api/products/${shirt.id}/variants`);
    expect(list.body.totalStock).toBe("7");
    expect(list.body.variants).toHaveLength(2);
    const base = await authed(owner).get("/api/products?baseOnly=true&q=T-Shirt");
    expect(base.body.items.map((p: { id: string }) => p.id)).toEqual([shirt.id]);
    expect((await authed(other).get(`/api/products/${shirt.id}/variants`)).status).toBe(404);
  });
});

describe("serial / IMEI tracking", () => {
  it("tracks each unit from purchase to sale, return and write-off", async () => {
    const phone = await createProduct(owner, { name: "Phone X", trackSerial: true, costPrice: 10000, salePrice: 12000 });
    const bad = await authed(owner).post("/api/purchases").send({ items: [{ productId: phone.id, quantity: 3, unitCost: 10000, serials: ["IMEI1", "IMEI2"] }] });
    expect(bad.status).toBe(400);
    const pur = await authed(owner)
      .post("/api/purchases")
      .send({ items: [{ productId: phone.id, quantity: 4, unitCost: 10000, serials: ["IMEI1", "IMEI2", "IMEI3", "IMEI4"] }], paid: 40000 });
    expect(pur.status).toBe(201);
    const again = await authed(owner).post("/api/purchases").send({ items: [{ productId: phone.id, quantity: 1, unitCost: 10000, serials: ["IMEI1"] }] });
    expect(again.status).toBe(409);

    expect((await authed(owner).post("/api/sales").send({ items: [{ productId: phone.id, quantity: 1 }] })).status).toBe(400);
    const c = await createCustomer(owner, { name: "Sumon", phone: "01811111111" });
    const sale = await authed(owner).post("/api/sales").send({ customerId: c.id, items: [{ productId: phone.id, quantity: 2, serials: ["IMEI1", "IMEI2"] }], paid: 24000 });
    expect(sale.status).toBe(201);
    expect((await authed(owner).post("/api/sales").send({ items: [{ productId: phone.id, quantity: 1, serials: ["IMEI1"] }] })).status).toBe(400);

    const look = await authed(staff).get("/api/serials/IMEI1");
    expect(look.status).toBe(200);
    expect(look.body).toMatchObject({ status: "SOLD", product: { id: phone.id }, sale: { invoiceNo: sale.body.invoiceNo, customer: { name: "Sumon" } } });
    expect(look.body.purchase.id).toBe(pur.body.id);
    expect((await authed(other).get("/api/serials/IMEI1")).status).toBe(404);

    // Return needs the right serials
    const wrong = await authed(owner).post("/api/sale-returns").send({ saleId: sale.body.id, items: [{ productId: phone.id, quantity: 1, serials: ["IMEI3"] }] });
    expect(wrong.status).toBe(400);
    const ret = await authed(owner).post("/api/sale-returns").send({ saleId: sale.body.id, items: [{ productId: phone.id, quantity: 1, serials: ["IMEI2"] }] });
    expect(ret.status).toBe(201);
    expect((await authed(owner).get("/api/serials/IMEI2")).body.status).toBe("IN_STOCK");

    const wo = await authed(owner).post(`/api/products/${phone.id}/adjust`).send({ quantity: -1, serials: ["IMEI3"], note: "broken screen" });
    expect(wo.status).toBe(201);
    expect((await authed(owner).get("/api/serials/IMEI3")).body.status).toBe("DEFECTIVE");

    const pret = await authed(owner).post("/api/purchase-returns").send({ purchaseId: pur.body.id, items: [{ productId: phone.id, quantity: 1, serials: ["IMEI4"] }] });
    expect(pret.status).toBe(201);
    expect((await authed(owner).get("/api/serials/IMEI4")).body.status).toBe("RETURNED_TO_SUPPLIER");

    const inStock = await authed(owner).get(`/api/serials?productId=${phone.id}&status=IN_STOCK`);
    expect(inStock.body.items.map((s: { serial: string }) => s.serial)).toEqual(["IMEI2"]);
    expect(await stockOf(owner, phone.id)).toBe("1");

    // Serial tracking cannot be switched on for a product that already has stock
    const plain = await createProduct(owner, { openingStock: 2 });
    expect((await authed(owner).put(`/api/products/${plain.id}`).send({ trackSerial: true })).status).toBe(400);
  });
});

describe("anomaly alerts", () => {
  it("flags sales below cost, large adjustments and odd-hour activity", async () => {
    const p = await createProduct(owner, { name: "Rice 25kg", costPrice: 1500, salePrice: 1800, openingStock: 20 });
    const sale = await authed(owner).post("/api/sales").send({ items: [{ productId: p.id, quantity: 1, unitPrice: 1200 }] });
    expect(sale.status).toBe(201);
    await authed(owner).post(`/api/products/${p.id}/adjust`).send({ quantity: -5, note: "count" }); // 7500 >= 5000

    const res = await authed(manager).get("/api/alerts?unread=true");
    expect(res.status).toBe(200);
    const types = res.body.items.map((a: { type: string }) => a.type);
    expect(types).toContain("SALE_BELOW_COST");
    expect(types).toContain("LARGE_ADJUSTMENT");
    expect((await authed(staff).get("/api/alerts")).status).toBe(403);
    expect((await authed(other).get("/api/alerts")).body.total).toBe(0);

    const largeBefore = (await authed(owner).get("/api/alerts?type=LARGE_ADJUSTMENT")).body.total;
    // Counted as a difference: between 23:00 and 06:00 Bangladesh time the default odd hours already flag the actions above
    const oddBefore = (await authed(owner).get("/api/alerts?type=ODD_HOUR_ACTIVITY")).body.total;
    const h = bdHour();
    const set = await authed(owner).put("/api/settings").send({ oddHourStart: h, oddHourEnd: (h + 1) % 24, largeAdjustmentValue: 0 });
    expect(set.status).toBe(200);
    expect(set.body).toMatchObject({ oddHourStart: h, largeAdjustmentValue: "0" });
    await authed(owner).post(`/api/products/${p.id}/adjust`).send({ quantity: -5 });
    const odd = await authed(owner).get("/api/alerts?type=ODD_HOUR_ACTIVITY");
    expect(odd.body.total).toBe(oddBefore + 1);
    expect((await authed(owner).get("/api/alerts?type=LARGE_ADJUSTMENT")).body.total).toBe(largeBefore); // turned off
    await authed(owner).put("/api/settings").send({ oddHourStart: 23, oddHourEnd: 6, largeAdjustmentValue: 5000 });

    const one = await authed(owner).post(`/api/alerts/${odd.body.items[0].id}/read`);
    expect(one.body.readAt).toBeTruthy();
    const all = await authed(owner).post("/api/alerts/read-all");
    expect(all.status).toBe(200);
    expect((await authed(owner).get("/api/alerts")).body.unread).toBe(0);
  });

  it("odd-hour window wraps midnight", () => {
    expect(isOddHour(23, 23, 6)).toBe(true);
    expect(isOddHour(3, 23, 6)).toBe(true);
    expect(isOddHour(6, 23, 6)).toBe(false);
    expect(isOddHour(12, 23, 6)).toBe(false);
    expect(isOddHour(5, 5, 5)).toBe(false);
  });
});

describe("SMS due reminders", () => {
  it("sends a reminder through the pluggable provider and logs it", async () => {
    const sent: { to: string; text: string }[] = [];
    setSmsProvider({ name: "test", send: async (to, text) => (sent.push({ to, text }), { delivered: true }) });
    const c = await createCustomer(owner, { name: "Babul", phone: "+880 1712-345678" });
    const p = await createProduct(owner, { openingStock: 5, salePrice: 100 });
    await authed(owner).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 2 }], paid: 50 });

    const r = await authed(manager).post(`/api/sms/due-reminder/${c.id}`);
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ to: "8801712345678", delivered: true, kind: "DUE_REMINDER", provider: "test" });
    expect(sent[0].text).toContain("৳150");
    expect((await authed(staff).post(`/api/sms/due-reminder/${c.id}`)).status).toBe(403);
    expect((await authed(other).post(`/api/sms/due-reminder/${c.id}`)).status).toBe(404);

    const logs = await authed(owner).get(`/api/sms/logs?customerId=${c.id}`);
    expect(logs.body.total).toBe(1);

    // Automatic job skips customers reminded within dueReminderDays
    process.env.CRON_SECRET = "test-cron-secret";
    const before = sent.length;
    const job = await request(app).post("/api/cron/due-reminders").set("x-cron-secret", "test-cron-secret");
    expect(job.status).toBe(200);
    expect(sent.length).toBeGreaterThanOrEqual(before);
    expect((await authed(owner).get(`/api/sms/logs?customerId=${c.id}`)).body.total).toBe(1);
  });

  it("logs undelivered messages for invalid numbers", async () => {
    const c = await createCustomer(owner, { name: "No Phone", phone: "12345" });
    const r = await authed(owner).post(`/api/sms/due-reminder/${c.id}`);
    expect(r.status).toBe(201);
    expect(r.body.delivered).toBe(false);
    expect(r.body.error).toMatch(/Invalid/);
  });
});

function aiMsg(text: string, stop: AiMessage["stop_reason"] = "end_turn"): AiMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    content: [{ type: "text", text, citations: null }],
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 }
  } as unknown as AiMessage;
}

describe("AI invoice scan", () => {
  it("returns a draft purchase matched to products and supplier, saving nothing", async () => {
    const shop = await registerBusiness("Scan Shop");
    const t = shop.token;
    const sugar = await createProduct(t, { name: "চিনি ১ কেজি", costPrice: 120 });
    const oil = await createProduct(t, { name: "Soybean Oil 1L", costPrice: 180 });
    const sup = await createSupplier(t, { name: "Rahman Traders" });
    let seen: unknown;
    setAiClient({
      create: async (params) => {
        seen = params;
        return aiMsg(
          JSON.stringify({
            readable: true,
            supplierName: "Rahman Trader",
            invoiceNo: "M-77",
            date: "2026-12-30",
            items: [
              { name: "চিনি ১ কেজি", quantity: 10, unitPrice: 118, lineTotal: 1180 },
              { name: "soyabean oil 1 L", quantity: 5, unitPrice: null, lineTotal: 900 },
              { name: "Unknown thing", quantity: 1, unitPrice: 50, lineTotal: 50 }
            ],
            discount: 30,
            total: 2100,
            notes: ""
          })
        );
      }
    });
    const res = await authed(t).post("/api/ai/scan-invoice").send({ image: "iVBOR" + "A".repeat(200) });
    expect(res.status).toBe(200);
    const p = seen as { model: string; output_config: { format: { type: string } }; messages: { content: { type: string; source?: { media_type: string } }[] }[] };
    expect(p.model).toBe(process.env.AI_MODEL_SMART ?? "claude-sonnet-5-5");
    expect(p.output_config.format.type).toBe("json_schema");
    expect(p.messages[0].content[0].source!.media_type).toBe("image/png");
    expect(res.body.supplier.id).toBe(sup.id);
    expect(res.body.draft).toMatchObject({
      supplierId: sup.id,
      date: "2026-12-30",
      discount: "30.00",
      items: [
        { productId: sugar.id, quantity: "10", unitCost: "118.00" },
        { productId: oil.id, quantity: "5", unitCost: "180.00" }
      ]
    });
    expect(res.body.lines[2].match).toBeNull();
    expect(res.body.warnings.some((w: string) => w.includes("Unknown thing"))).toBe(true);
    expect(res.body.requiresApproval).toBe(true);
    expect((await authed(t).get("/api/purchases")).body.total).toBe(0);
    // The draft is a valid purchase body
    expect((await authed(t).post("/api/purchases").send(res.body.draft)).status).toBe(201);
  });

  it("rejects unreadable images, staff, and works only with a key", async () => {
    setAiClient({ create: async () => aiMsg(JSON.stringify({ readable: false, supplierName: null, invoiceNo: null, date: null, items: [], discount: null, total: null, notes: "a cat" })) });
    expect((await authed(owner).post("/api/ai/scan-invoice").send({ image: "A".repeat(200) })).status).toBe(422);
    expect((await authed(staff).post("/api/ai/scan-invoice").send({ image: "A".repeat(200) })).status).toBe(403);
    setAiClient(null);
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    expect((await authed(owner).post("/api/ai/scan-invoice").send({ image: "A".repeat(200) })).status).toBe(503);
    if (saved) process.env.ANTHROPIC_API_KEY = saved;
  });
});

describe("product import", () => {
  it("parses CSV, maps Bangla headers, and helpers handle Bangla digits", () => {
    expect(parseCsv('a,b\n"x, y",2\r\n\n')).toEqual([
      ["a", "b"],
      ["x, y", "2"]
    ]);
    expect(toNumber("৳১,২৫০")).toBe(1250);
    expect(Number.isNaN(toNumber("abc"))).toBe(true);
    const m = heuristicMapping(["পণ্যের নাম", "বারকোড", "ক্রয়মূল্য", "বিক্রয়মূল্য", "স্টক"]);
    expect(m).toEqual({ name: 0, barcode: 1, costPrice: 2, salePrice: 3, stock: 4 });
  });

  it("previews with duplicate detection, then commits", async () => {
    const shop = await registerBusiness("Import Shop");
    const t = shop.token;
    await createProduct(t, { name: "Lux Soap", barcode: "111" });
    const csv = [
      "পণ্যের নাম,বারকোড,ক্যাটাগরি,ক্রয়মূল্য,বিক্রয়মূল্য,স্টক",
      "Lux Soap 2,111,Cosmetics,40,50,10", // same barcode as existing
      "Dettol,,Cosmetics,৮০,১০০,৫",
      "dettol,,Cosmetics,80,100,1", // repeated in file
      ",,,1,2,3", // no name
      "Tea,,Grocery,abc,10,1" // bad number
    ].join("\n");
    const prev = await authed(t).post("/api/import/products/preview").send({ csv });
    expect(prev.status).toBe(200);
    expect(prev.body.mappedBy).toBe("heuristic");
    expect(prev.body.summary).toEqual({ total: 5, new: 1, duplicates: 2, errors: 2 });
    expect(prev.body.rows[0].duplicateOf.reason).toBe("same barcode");
    expect(prev.body.rows[1]).toMatchObject({ name: "Dettol", costPrice: "80", salePrice: "100", stock: "5", status: "new" });
    expect((await authed(staff).post("/api/import/products/preview").send({ csv })).status).toBe(403);

    const commit = await authed(t).post("/api/import/products/commit").send({ csv, onDuplicate: "update" });
    expect(commit.status).toBe(201);
    expect(commit.body).toMatchObject({ created: 1, updated: 1, skipped: 3 });
    const list = await authed(t).get("/api/products?q=Dettol");
    expect(list.body.items[0]).toMatchObject({ stock: "5", category: { name: "Cosmetics" } });
    const lux = (await authed(t).get("/api/products?q=Lux")).body.items[0];
    expect(lux.salePrice).toBe("50");
  });

  it("reads .xlsx files and uses the AI mapping when headers are unclear", async () => {
    const shop = await registerBusiness("Excel Shop");
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Sheet1");
    ws.addRow(["col A", "col B", "col C"]);
    ws.addRow(["Pen", 5, 10]);
    ws.addRow(["Pencil", 3, 6]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    setAiClient({ create: async () => aiMsg(JSON.stringify({ name: 0, sku: null, barcode: null, category: null, unit: null, costPrice: 1, salePrice: 2, stock: null, reorderLevel: null })) });
    const prev = await authed(shop.token).post("/api/import/products/preview").send({ file: buf.toString("base64"), filename: "items.xlsx" });
    expect(prev.status).toBe(200);
    expect(prev.body.mappedBy).toBe("ai");
    expect(prev.body.mapping).toEqual({ name: "col A", costPrice: "col B", salePrice: "col C" });
    expect(prev.body.rows[1]).toMatchObject({ name: "Pencil", costPrice: "3", salePrice: "6" });

    // Without AI the user can send the mapping
    setAiClient(null);
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const noMap = await authed(shop.token).post("/api/import/products/preview").send({ file: buf.toString("base64") });
    expect(noMap.status).toBe(400);
    const manual = await authed(shop.token)
      .post("/api/import/products/commit")
      .send({ file: buf.toString("base64"), mapping: { name: "col A", costPrice: "col B", salePrice: "col C" } });
    expect(manual.status).toBe(201);
    expect(manual.body.created).toBe(2);
    if (saved) process.env.ANTHROPIC_API_KEY = saved;
  });
});
