import { afterEach, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import crypto from "node:crypto";
import { app, authed, createCustomer, createMember, createProduct, registerBusiness } from "./helpers";
import { prisma } from "../src/lib/prisma";
import { setAiClient, type AiMessage } from "../src/lib/ai";
import { mapStatus, setCourierFactory, mockAdapter } from "../src/services/courier";
import { setChannelSender } from "../src/services/chatbot";
import { forecastSeries } from "../src/services/forecast";
import { addDays, startOfBdDay } from "../src/lib/time";

function aiMsg(text: string): AiMessage {
  return {
    id: "m",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content: [{ type: "text", text, citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 }
  } as unknown as AiMessage;
}

let admin: { token: string; email: string; businessId: string };

beforeAll(async () => {
  admin = await registerBusiness("Platform Admin");
  process.env.SUPERADMIN_EMAILS = `someone@else.test, ${admin.email.toUpperCase()}`;
});

afterEach(() => {
  setAiClient(null);
  setCourierFactory(null);
  setChannelSender(null);
  delete process.env.META_APP_SECRET;
});

describe("SaaS plans and super admin", () => {
  it("enforces FREE limits, upgrades, expiry and suspension", async () => {
    const shop = await registerBusiness("Plan Shop");
    const t = shop.token;
    const pub = await request(app).get("/api/plans");
    expect(pub.status).toBe(200);
    expect(pub.body.map((p: { id: string }) => p.id)).toEqual(["FREE", "BASIC", "PRO"]);

    const plan = await authed(t).get("/api/plan");
    expect(plan.body).toMatchObject({ plan: "FREE", effectivePlan: "FREE", limits: { warehouses: 2, users: 3, aiPerDay: 10 }, usage: { users: 1 } });

    expect((await authed(t).post("/api/warehouses").send({ name: "Second" })).status).toBe(201); // Main + Second
    const third = await authed(t).post("/api/warehouses").send({ name: "Third" });
    expect(third.status).toBe(402);
    expect(third.body.details).toMatchObject({ plan: "FREE", limit: 2, key: "warehouses" });

    await createMember(t, "STAFF");
    await createMember(t, "MANAGER");
    await expect(createMember(t, "STAFF")).rejects.toThrow(/402/);

    const csv = ["name,price", ...Array.from({ length: 201 }, (_, i) => `Item ${i},10`)].join("\n");
    expect((await authed(t).post("/api/import/products/commit").send({ csv })).status).toBe(402);

    // Super admin
    expect((await authed(t).get("/api/admin/businesses")).status).toBe(403);
    const list = await authed(admin.token).get(`/api/admin/businesses?q=${encodeURIComponent("Plan Shop")}`);
    expect(list.status).toBe(200);
    const row = list.body.items.find((b: { id: string }) => b.id === shop.businessId);
    expect(row).toMatchObject({ plan: "FREE", owner: { email: shop.email }, counts: { users: 3 } });

    const up = await authed(admin.token).put(`/api/admin/businesses/${shop.businessId}`).send({ plan: "BASIC", planExpiresAt: addDays(new Date(), 30).toISOString() });
    expect(up.status).toBe(200);
    expect(up.body.effectivePlan).toBe("BASIC");
    expect((await authed(t).post("/api/warehouses").send({ name: "Third" })).status).toBe(201);
    expect((await authed(t).get("/api/plan")).body.limits.aiPerDay).toBe(50);

    const detail = await authed(admin.token).get(`/api/admin/businesses/${shop.businessId}`);
    expect(detail.body.usage).toMatchObject({ warehouses: 3, users: 3 });

    // Expired paid plan falls back to FREE limits
    await authed(admin.token).put(`/api/admin/businesses/${shop.businessId}`).send({ planExpiresAt: addDays(new Date(), -1).toISOString() });
    const expired = await authed(t).get("/api/plan");
    expect(expired.body).toMatchObject({ plan: "BASIC", effectivePlan: "FREE", expired: true });
    expect((await authed(t).post("/api/warehouses").send({ name: "Fourth" })).status).toBe(402);

    // Suspension blocks business routes, not login/me
    await authed(admin.token).put(`/api/admin/businesses/${shop.businessId}`).send({ suspended: true });
    expect((await authed(t).get("/api/products")).status).toBe(403);
    expect((await authed(t).get("/api/auth/me")).status).toBe(200);
    await authed(admin.token).put(`/api/admin/businesses/${shop.businessId}`).send({ suspended: false });
    expect((await authed(t).get("/api/products")).status).toBe(200);

    const stats = await authed(admin.token).get("/api/admin/stats");
    expect(stats.status).toBe(200);
    expect(stats.body.businesses).toBeGreaterThanOrEqual(2);
    expect(stats.body.byPlan).toHaveProperty("BASIC");
    expect((await authed(admin.token).put("/api/admin/businesses/nope").send({ plan: "PRO" })).status).toBe(404);
  });

  it("nobody is super admin without SUPERADMIN_EMAILS", async () => {
    const saved = process.env.SUPERADMIN_EMAILS;
    delete process.env.SUPERADMIN_EMAILS;
    expect((await authed(admin.token).get("/api/admin/stats")).status).toBe(403);
    process.env.SUPERADMIN_EMAILS = saved;
  });
});

describe("courier integration", () => {
  it("creates and tracks a consignment in mock mode", async () => {
    const shop = await registerBusiness("Courier Shop");
    const t = shop.token;
    const couriers = await authed(t).get("/api/couriers");
    expect(couriers.body.map((c: { id: string; mode: string }) => [c.id, c.mode])).toEqual([
      ["steadfast", "mock"],
      ["pathao", "mock"]
    ]);
    const p = await createProduct(t, { openingStock: 5, salePrice: 500 });
    const c = await createCustomer(t, { name: "Nasima", phone: "01912345678" });
    const sale = await authed(t).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 2 }], paid: 0 });

    const s = await authed(t).post("/api/shipments").send({ provider: "steadfast", saleId: sale.body.id, recipientAddress: "House 5, Road 2, Dhanmondi, Dhaka" });
    expect(s.status).toBe(201);
    expect(s.body).toMatchObject({ mock: true, status: "PENDING", recipientName: "Nasima", recipientPhone: "8801912345678", codAmount: "1000", charge: "60" });
    expect(s.body.consignmentId).toMatch(/^MOCK-STE-/);
    expect((await authed(t).post("/api/shipments").send({ provider: "steadfast", saleId: sale.body.id, recipientAddress: "Somewhere 12" })).status).toBe(409);
    expect((await authed(t).post("/api/shipments").send({ provider: "dhl", recipientAddress: "Somewhere 12" })).status).toBe(400);

    const staff = await createMember(t, "STAFF");
    expect((await authed(staff.token).post("/api/shipments").send({ provider: "pathao", recipientName: "X", recipientPhone: "01711111111", recipientAddress: "Mirpur 10, Dhaka" })).status).toBe(403);

    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await authed(staff.token).post(`/api/shipments/${s.body.id}/refresh`)).body.status);
    expect(statuses).toEqual(["PICKED_UP", "IN_TRANSIT", "DELIVERED", "DELIVERED"]);
    const detail = await authed(t).get(`/api/shipments/${s.body.id}`);
    expect(detail.body.events.map((e: { status: string }) => e.status)).toEqual(["PENDING", "PICKED_UP", "IN_TRANSIT", "DELIVERED"]);
    expect((await authed(t).post(`/api/shipments/${s.body.id}/cancel`)).status).toBe(400);

    const other = await registerBusiness("Other Courier Shop");
    expect((await authed(other.token).get(`/api/shipments/${s.body.id}`)).status).toBe(404);
    expect((await authed(other.token).get("/api/shipments")).body.total).toBe(0);

    const s2 = await authed(t).post("/api/shipments").send({ provider: "pathao", recipientName: "Rafi", recipientPhone: "01711111111", recipientAddress: "Agrabad, Chattogram", codAmount: 300 });
    expect(s2.body.charge).toBe("120");
    const cancelled = await authed(t).post(`/api/shipments/${s2.body.id}/cancel`);
    expect(cancelled.body.status).toBe("CANCELLED");
    expect((await authed(t).get("/api/shipments?status=CANCELLED")).body.total).toBe(1);
  });

  it("uses saved credentials (never echoed) and accepts webhooks", async () => {
    const shop = await registerBusiness("Live Courier Shop");
    const t = shop.token;
    const seen: (Record<string, string> | null)[] = [];
    const cid = `CID-${Date.now()}`;
    setCourierFactory((provider, creds) => {
      seen.push(creds);
      const m = mockAdapter(provider);
      return { ...m, mock: !creds, create: async (i) => ({ ...(await m.create(i)), consignmentId: cid, providerStatus: "in_review" }) };
    });
    expect((await authed(t).put("/api/couriers/steadfast").send({ apiKey: "k" })).status).toBe(400);
    const save = await authed(t).put("/api/couriers/steadfast").send({ apiKey: "key-1", secretKey: "secret-1" });
    expect(save.status).toBe(200);
    expect(JSON.stringify(save.body)).not.toContain("secret-1");
    const list = await authed(t).get("/api/couriers");
    expect(list.body[0]).toMatchObject({ id: "steadfast", mode: "live" });
    expect(JSON.stringify(list.body)).not.toContain("key-1");
    const staff = await createMember(t, "STAFF");
    expect((await authed(staff.token).put("/api/couriers/pathao").send({})).status).toBe(403);

    const s = await authed(t).post("/api/shipments").send({ provider: "steadfast", recipientName: "Mitu", recipientPhone: "01811112222", recipientAddress: "Uttara Sector 7, Dhaka" });
    expect(s.body).toMatchObject({ mock: false, consignmentId: cid, status: "PENDING" });
    expect(seen.at(-1)).toEqual({ apiKey: "key-1", secretKey: "secret-1" });

    delete process.env.COURIER_WEBHOOK_SECRET;
    expect((await request(app).post("/api/webhooks/courier/steadfast").send({ consignment_id: cid, status: "delivered" })).status).toBe(503);
    process.env.COURIER_WEBHOOK_SECRET = "hook-secret";
    expect((await request(app).post("/api/webhooks/courier/steadfast").set("Authorization", "Bearer wrong-secret").send({ consignment_id: cid, status: "delivered" })).status).toBe(401);
    const hook = await request(app).post("/api/webhooks/courier/steadfast").set("Authorization", "Bearer hook-secret").send({ consignment_id: cid, status: "delivered" });
    expect(hook.body).toMatchObject({ matched: true, status: "DELIVERED" });
    expect((await authed(t).get(`/api/shipments/${s.body.id}`)).body.status).toBe("DELIVERED");
  });

  it("maps provider statuses", () => {
    expect(mapStatus("in_review")).toBe("PENDING");
    expect(mapStatus("Pickup_Requested")).toBe("PENDING");
    expect(mapStatus("Picked")).toBe("PICKED_UP");
    expect(mapStatus("In_Transit")).toBe("IN_TRANSIT");
    expect(mapStatus("hold")).toBe("IN_TRANSIT");
    expect(mapStatus("delivered_approval_pending")).toBe("IN_TRANSIT");
    expect(mapStatus("partial_delivered")).toBe("DELIVERED");
    expect(mapStatus("Returned")).toBe("RETURNED");
    expect(mapStatus("cancelled")).toBe("CANCELLED");
  });
});

describe("customer chatbot", () => {
  let t: string;
  let key: string;
  let verifyToken: string;
  beforeAll(async () => {
    t = (await registerBusiness("Chat Shop")).token;
    await createProduct(t, { name: "চিনি", unit: "kg", costPrice: 110, salePrice: 130, openingStock: 50 });
    await createProduct(t, { name: "সয়াবিন তেল", unit: "litre", costPrice: 170, salePrice: 190, openingStock: 3 });
    const s = await authed(t).get("/api/chatbot/settings");
    key = s.body.channelKey;
    verifyToken = s.body.verifyToken;
  });

  const chat = (sessionId: string, message: string, extra: Record<string, unknown> = {}) => request(app).post(`/api/public/chat/${key}`).send({ sessionId, message, ...extra });

  it("exposes settings with webhook URLs and verifies Meta subscriptions", async () => {
    const s = await authed(t).get("/api/chatbot/settings");
    expect(s.body).toMatchObject({ enabled: true, messengerConfigured: false });
    expect(s.body.urls.messengerWebhook).toContain(`/api/webhooks/messenger/${key}`);
    const ok = await request(app).get(`/api/webhooks/whatsapp/${key}`).query({ "hub.mode": "subscribe", "hub.verify_token": verifyToken, "hub.challenge": "12345" });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe("12345");
    expect((await request(app).get(`/api/webhooks/messenger/${key}`).query({ "hub.mode": "subscribe", "hub.verify_token": "bad", "hub.challenge": "1" })).status).toBe(403);
    const staff = await createMember(t, "STAFF");
    expect((await authed(staff.token).get("/api/chatbot/settings")).status).toBe(403);
    expect((await request(app).get("/api/public/chat/unknown-key")).status).toBe(404);
  });

  it("answers price and stock from live data without revealing cost", async () => {
    const hi = await chat("web-session-1", "আসসালামু আলাইকুম");
    expect(hi.body.intent).toBe("greeting");
    expect(hi.body.reply).toContain("Chat Shop");
    const r = await chat("web-session-1", "চিনির দাম কত? আর সয়াবিন তেল আছে?");
    expect(r.body.intent).toBe("product");
    expect(r.body.reply).toContain("চিনি: ৳130/kg — স্টকে আছে");
    expect(r.body.reply).toContain("মাত্র 3টি বাকি");
    expect(r.body.reply).not.toContain("110");
    const en = await chat("web-session-1", "price of xyz gadget?");
    expect(en.body.intent).toBe("unknown_product");
  });

  it("takes an order request, collects contact details, and the owner confirms it", async () => {
    const sent: string[] = [];
    setChannelSender(async (_c, _conv, text) => (sent.push(text), { sent: true }));
    const o = await chat("web-session-2", "২ কেজি চিনি অর্ডার করতে চাই");
    expect(o.body.intent).toBe("order");
    expect(o.body.reply).toContain("চিনি × 2 = ৳260.00");
    expect(o.body.reply).toContain("মোবাইল নম্বর");
    const d = await chat("web-session-2", "০১৭১২৩৪৫৬৭৮, বাড়ি ১২, রোড ৫, মিরপুর, ঢাকা");
    expect(d.body.reply).toContain("ধন্যবাদ");

    const reqs = await authed(t).get("/api/order-requests?status=PENDING");
    const or = reqs.body.items[0];
    expect(or).toMatchObject({ source: "WEB", phone: "8801712345678", estimatedTotal: "260" });
    expect(or.address).toContain("মিরপুর");
    const alerts = await authed(t).get("/api/alerts?type=ORDER_REQUEST");
    expect(alerts.body.total).toBe(1);

    const conf = await authed(t).post(`/api/order-requests/${or.id}/confirm`).send({ paid: 0 });
    expect(conf.status).toBe(201);
    expect(conf.body.sale).toMatchObject({ total: "260", due: "260" });
    expect(conf.body.notified).toBe(true);
    expect(sent.at(-1)).toContain(conf.body.sale.invoiceNo);
    const cust = await authed(t).get("/api/customers?q=01712345678");
    expect(cust.body.items[0].balanceDue).toBe("260");
    expect((await authed(t).post(`/api/order-requests/${or.id}/confirm`).send({})).status).toBe(400);

    const o2 = await chat("web-session-3", "1 সয়াবিন তেল লাগবে, 01812345678");
    expect(o2.body.reply).toContain("ঠিকানা");
    const or2 = (await authed(t).get("/api/order-requests?status=PENDING")).body.items[0];
    const rej = await authed(t).post(`/api/order-requests/${or2.id}/reject`).send({ reason: "out of area" });
    expect(rej.body.status).toBe("REJECTED");
    const poll = await request(app).get(`/api/public/chat/${key}/messages`).query({ sessionId: "web-session-3" });
    expect(poll.body.messages.at(-1).text).toContain("out of area");
  });

  it("hands off to a human and stays quiet until released", async () => {
    const h = await chat("web-session-4", "আমি একজন মানুষের সাথে কথা বলতে চাই");
    expect(h.body).toMatchObject({ intent: "handoff", handoff: true });
    const quiet = await chat("web-session-4", "চিনির দাম?");
    expect(quiet.body.reply).toBeNull();
    const convs = await authed(t).get("/api/chatbot/conversations?handoff=true");
    const conv = convs.body.items.find((c: { externalId: string }) => c.externalId === "web-session-4");
    expect(conv.lastMessage.text).toBe("চিনির দাম?");
    const staff = await createMember(t, "STAFF");
    const reply = await authed(staff.token).post(`/api/chatbot/conversations/${conv.id}/reply`).send({ text: "চিনি ১৩০ টাকা কেজি" });
    expect(reply.status).toBe(201);
    const detail = await authed(t).get(`/api/chatbot/conversations/${conv.id}`);
    expect(detail.body.messages.map((m: { sender: string }) => m.sender)).toEqual(["customer", "bot", "customer", "staff"]);
    expect((await authed(t).get("/api/alerts?type=CHAT_HANDOFF")).body.total).toBe(1);
    await authed(t).post(`/api/chatbot/conversations/${conv.id}/release`);
    expect((await chat("web-session-4", "চিনির দাম?")).body.intent).toBe("product");
    const other = await registerBusiness("Other Chat");
    expect((await authed(other.token).get(`/api/chatbot/conversations/${conv.id}`)).status).toBe(404);
  });

  it("handles Messenger and WhatsApp webhooks, with signature check", async () => {
    const sent: { channel: string; to: string; text: string }[] = [];
    setChannelSender(async (_c, conv, text) => (sent.push({ channel: conv.channel, to: conv.externalId, text }), { sent: true }));
    const m = await request(app)
      .post(`/api/webhooks/messenger/${key}`)
      .send({ object: "page", entry: [{ messaging: [{ sender: { id: "PSID-1" }, message: { text: "চিনি আছে?" } }, { sender: { id: "PAGE" }, message: { text: "echo", is_echo: true } }] }] });
    expect(m.body).toEqual({ received: true, handled: 1 });
    expect(sent[0]).toMatchObject({ channel: "MESSENGER", to: "PSID-1" });
    expect(sent[0].text).toContain("৳130");

    const wa = { object: "whatsapp_business_account", entry: [{ changes: [{ value: { contacts: [{ wa_id: "8801711000000", profile: { name: "Kamal" } }], messages: [{ from: "8801711000000", type: "text", text: { body: "hello" } }] } }] }] };
    process.env.META_APP_SECRET = "app-secret";
    expect((await request(app).post(`/api/webhooks/whatsapp/${key}`).set("X-Hub-Signature-256", "sha256=bad").send(wa)).status).toBe(401);
    const body = JSON.stringify(wa);
    const sig = "sha256=" + crypto.createHmac("sha256", "app-secret").update(body).digest("hex");
    const w = await request(app).post(`/api/webhooks/whatsapp/${key}`).set("Content-Type", "application/json").set("X-Hub-Signature-256", sig).send(body);
    expect(w.body.handled).toBe(1);
    expect(sent[1]).toMatchObject({ channel: "WHATSAPP", to: "8801711000000" });
    const conv = await prisma.chatConversation.findFirst({ where: { externalId: "8801711000000" } });
    expect(conv).toMatchObject({ customerName: "Kamal", phone: "8801711000000" });
  });

  it("uses the AI for free-form questions when configured, and can be disabled", async () => {
    let system = "";
    setAiClient({ create: async (p) => ((system = String(p.system)), aiMsg("আমরা সকাল ৯টা থেকে খোলা থাকি কিনা প্রতিনিধি জানাবেন।")) });
    const r = await chat("web-session-5", "তোমরা কয়টায় দোকান খোল?");
    expect(r.body.intent).toBe("ai");
    expect(system).toContain("চিনি: ৳130 per kg, in stock");
    expect(system).not.toContain("110");
    await authed(t).put("/api/chatbot/settings").send({ enabled: false });
    expect((await chat("web-session-5", "hi")).body.reply).toBeNull();
    await authed(t).put("/api/chatbot/settings").send({ enabled: true });
  });
});

describe("voice input to draft sale", () => {
  it("turns transcribed Bangla into a draft sale", async () => {
    const shop = await registerBusiness("Voice Shop");
    const t = shop.token;
    const sugar = await createProduct(t, { name: "চিনি", unit: "kg", salePrice: 130, openingStock: 20 });
    const oil = await createProduct(t, { name: "সয়াবিন তেল", unit: "litre", salePrice: 190, openingStock: 1 });
    const c = await createCustomer(t, { name: "রহিম উদ্দিন", phone: "01700000009" });
    const r = await authed(t).post("/api/voice/draft-sale").send({ text: "রহিমকে দুই কেজি চিনি আর দেড় লিটার সয়াবিন তেল বাকিতে" });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      parsedBy: "heuristic",
      customer: { id: c.id },
      payment: { mode: "due" },
      estimatedSubtotal: "545.00",
      draft: { customerId: c.id, paid: "0", items: [{ productId: sugar.id, quantity: "2" }, { productId: oil.id, quantity: "1.5" }] }
    });
    expect(r.body.warnings.some((w: string) => w.includes("সয়াবিন তেল"))).toBe(true); // only 1 litre in stock
    const sale = await authed(t).post("/api/sales").send({ ...r.body.draft, items: [r.body.draft.items[0]] });
    expect(sale.status).toBe(201);

    const partial = await authed(t).post("/api/voice/draft-sale").send({ text: "৩ কেজি চিনি, ২০০ টাকা দিয়েছে" });
    expect(partial.body.draft).toMatchObject({ paid: "200.00", paymentMethod: "CASH" });
    expect(partial.body.warnings).toEqual([]);

    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    expect((await authed(t).post("/api/voice/draft-sale").send({ text: "kichu na" })).status).toBe(422);
    if (saved) process.env.ANTHROPIC_API_KEY = saved;

    setAiClient({ create: async () => aiMsg(JSON.stringify({ customerName: "Rahim", items: [{ name: "চিনি", quantity: 4 }, { name: "biscuit", quantity: 1 }], payment: "bkash", paidAmount: null })) });
    const ai = await authed(t).post("/api/voice/draft-sale").send({ text: "four kilo chini and a biscuit via bkash", useAi: true });
    expect(ai.body.parsedBy).toBe("ai");
    expect(ai.body.unmatched).toEqual(["biscuit", "Rahim"]);
    expect(ai.body.draft).toMatchObject({ items: [{ productId: sugar.id, quantity: "4" }], paymentMethod: "BKASH" });
    setAiClient({ create: async () => aiMsg(JSON.stringify({ customerName: null, items: [{ name: "biscuit", quantity: 1 }], payment: null, paidAmount: null })) });
    const none = await authed(t).post("/api/voice/draft-sale").send({ text: "ek ta biscuit", useAi: true });
    expect(none.status).toBe(422);
    expect(none.body.details.unmatched).toEqual(["biscuit"]);
  });
});

describe("demand forecasting", () => {
  it("forecasts with weekday seasonality and a stock-out date", async () => {
    const shop = await registerBusiness("Forecast Shop");
    const t = shop.token;
    const p = await createProduct(t, { name: "Bread", openingStock: 20 });
    const today = startOfBdDay();
    const rows = [];
    for (let i = 28; i >= 1; i--) {
      const day = addDays(today, -i);
      const units = new Date(day.getTime() + 6 * 3600000).getUTCDay() === 5 ? 10 : 2; // Fridays (Bangladesh calendar) sell more
      rows.push({ businessId: shop.businessId, productId: p.id, type: "SALE" as const, quantity: -units, createdAt: new Date(day.getTime() + 6 * 3600000) });
    }
    await prisma.stockMovement.createMany({ data: rows });

    const f = await authed(t).get(`/api/forecast/products/${p.id}?history=28&horizon=7`);
    expect(f.status).toBe(200);
    expect(f.body.days).toHaveLength(7);
    expect(f.body.seasonality.Fri).toBeGreaterThan(2);
    expect(f.body.seasonality.Mon).toBeLessThan(1);
    const fri = f.body.days.find((d: { date: string }) => new Date(d.date + "T00:00:00Z").getUTCDay() === 5);
    const mon = f.body.days.find((d: { date: string }) => new Date(d.date + "T00:00:00Z").getUTCDay() === 1);
    expect(fri.units).toBeGreaterThan(mon.units * 3);
    expect(f.body.total).toBeGreaterThan(20);
    expect(f.body.stockoutDate).toBeTruthy(); // 20 in stock, ~22 sold a week
    expect(f.body.history).toHaveLength(28);

    const all = await authed(t).get("/api/forecast?horizon=14");
    expect(all.body.items[0].product.id).toBe(p.id);
    expect(all.body.items[0]).not.toHaveProperty("days");
    const other = await registerBusiness("Other Forecast");
    expect((await authed(other.token).get(`/api/forecast/products/${p.id}`)).status).toBe(404);
  });

  it("handles flat, empty and trending history", () => {
    const start = new Date("2026-12-01T00:00:00Z");
    expect(forecastSeries(Array(28).fill(0), start, 7).total).toBe(0);
    const flat = forecastSeries(Array(28).fill(3), start, 7);
    expect(flat.total).toBe(21);
    expect(flat.trend).toBe("flat");
    const up = forecastSeries([...Array(14).fill(2), ...Array(14).fill(4)], start, 7);
    expect(up.trend).toBe("up");
    expect(up.days[6].units).toBeGreaterThan(4);
  });
});
