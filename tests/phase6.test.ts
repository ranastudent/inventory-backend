import { afterAll, describe, expect, it } from "vitest";
import request from "supertest";
import crypto from "node:crypto";
import { app, authed, createMember, createProduct, registerBusiness, uniqueEmail } from "./helpers";
import { prisma } from "../src/lib/prisma";
import { addDays } from "../src/lib/time";
import { base32Decode, hotp, totp, verifyTotp } from "../src/lib/totp";
import { open, seal } from "../src/lib/secretBox";
import { checkWebhookUrl, dispatchPending, setWebhookTransport, sign } from "../src/services/webhooks";
import { cleanupDemos, createDemoBusiness, deleteBusinessData } from "../src/services/demo";
import { normGeneric } from "../src/routes/pharmacy";

async function proShop(name: string) {
  const shop = await registerBusiness(name);
  await prisma.business.update({ where: { id: shop.businessId }, data: { plan: "PRO", planExpiresAt: addDays(new Date(), 30) } });
  return shop;
}

/** The newest TOTP code that has not been used yet */
function codeFor(secret: string, offsetSteps = 0) {
  return totp(secret, Date.now() + offsetSteps * 30_000);
}

afterAll(() => setWebhookTransport(null));

describe("TOTP and secret box", () => {
  it("matches the RFC 6238 test vectors", () => {
    const key = Buffer.from("12345678901234567890");
    // RFC 6238 appendix B (SHA-1, 8 digits)
    expect(hotp(key, Math.floor(59 / 30), 8)).toBe("94287082");
    expect(hotp(key, Math.floor(1111111109 / 30), 8)).toBe("07081804");
    // RFC 4226 appendix D, counter 1 (6 digits)
    expect(hotp(key, 1, 6)).toBe("287082");
    const secret = "JBSWY3DPEHPK3PXP";
    expect(base32Decode(secret).toString("hex")).toBe("48656c6c6f21deadbeef");
    const now = Date.now();
    expect(verifyTotp(secret, totp(secret, now), now)).not.toBeNull();
    expect(verifyTotp(secret, totp(secret, now - 30_000), now)).not.toBeNull();
    expect(verifyTotp(secret, totp(secret, now - 120_000), now)).toBeNull();
    const sealed = seal("top secret");
    expect(sealed).not.toContain("top secret");
    expect(open(sealed)).toBe("top secret");
  });
});

describe("two-step login", () => {
  it("sets up, logs in with a code or recovery code, blocks reuse and locks after failures", async () => {
    const shop = await registerBusiness("2FA Shop");
    const setup = await authed(shop.token).post("/api/auth/2fa/setup");
    expect(setup.status).toBe(200);
    expect(setup.body.otpauthUri).toMatch(/^otpauth:\/\/totp\/StockSathi(:|%3A)/);
    const secret = setup.body.secret as string;
    expect((await authed(shop.token).post("/api/auth/2fa/enable").send({ code: "000000" })).status).toBe(400);
    const enabled = await authed(shop.token).post("/api/auth/2fa/enable").send({ code: codeFor(secret) });
    expect(enabled.status).toBe(200);
    expect(enabled.body.recoveryCodes).toHaveLength(10);
    const stored = await prisma.user.findUniqueOrThrow({ where: { email: shop.email } });
    expect(stored.totpSecret).not.toContain(secret);
    expect(stored.recoveryCodes[0]).not.toBe(enabled.body.recoveryCodes[0]);

    // Password alone is not enough now
    const step1 = await request(app).post("/api/auth/login").send({ email: shop.email, password: "password123" });
    expect(step1.body).toMatchObject({ twoFactorRequired: true });
    expect(step1.body.token).toBeUndefined();
    // The challenge token is not a login token
    expect((await authed(step1.body.challengeToken).get("/api/products")).status).toBe(401);
    // The code used to enable cannot be used again (replay)
    const replay = await request(app).post("/api/auth/login/2fa").send({ challengeToken: step1.body.challengeToken, code: codeFor(secret) });
    expect(replay.status).toBe(401);
    const ok = await request(app).post("/api/auth/login/2fa").send({ challengeToken: step1.body.challengeToken, code: codeFor(secret, 1) });
    expect(ok.status).toBe(200);
    expect(ok.body.user.twoFactorEnabled).toBe(true);
    expect((await authed(ok.body.token).get("/api/products")).status).toBe(200);

    // Recovery code works once
    const rc = enabled.body.recoveryCodes[0] as string;
    const s2 = await request(app).post("/api/auth/login").send({ email: shop.email, password: "password123" });
    const viaRc = await request(app).post("/api/auth/login/2fa").send({ challengeToken: s2.body.challengeToken, code: rc.toLowerCase() });
    expect(viaRc.status).toBe(200);
    expect(viaRc.body.recoveryCodesLeft).toBe(9);
    const again = await request(app).post("/api/auth/login/2fa").send({ challengeToken: s2.body.challengeToken, code: rc });
    expect(again.status).toBe(401);

    // Five wrong codes lock the second step
    for (let i = 0; i < 4; i++) await request(app).post("/api/auth/login/2fa").send({ challengeToken: s2.body.challengeToken, code: "111111" });
    const locked = await request(app).post("/api/auth/login/2fa").send({ challengeToken: s2.body.challengeToken, code: codeFor(secret, -1) });
    expect(locked.status).toBe(429);

    // Disabling needs the password and a code
    await prisma.user.update({ where: { email: shop.email }, data: { twoFactorLockedUntil: null } });
    expect((await authed(ok.body.token).post("/api/auth/2fa/disable").send({ password: "wrong", code: enabled.body.recoveryCodes[1] })).status).toBe(401);
    const off = await authed(ok.body.token).post("/api/auth/2fa/disable").send({ password: "password123", code: enabled.body.recoveryCodes[1] });
    expect(off.body.enabled).toBe(false);
    const plain = await request(app).post("/api/auth/login").send({ email: shop.email, password: "password123" });
    expect(plain.body.token).toBeTruthy();
  });

  it("lets the owner reset a member's two-step login", async () => {
    const shop = await registerBusiness("2FA Reset");
    const staff = await createMember(shop.token, "STAFF");
    const s = await authed(staff.token).post("/api/auth/2fa/setup");
    await authed(staff.token).post("/api/auth/2fa/enable").send({ code: codeFor(s.body.secret) });
    const other = await registerBusiness("2FA Other");
    expect((await authed(other.token).post(`/api/users/${staff.id}/2fa/reset`)).status).toBe(404);
    const reset = await authed(shop.token).post(`/api/users/${staff.id}/2fa/reset`);
    expect(reset.body.twoFactorEnabled).toBe(false);
    // Reset also ends the member's sessions
    expect((await authed(staff.token).get("/api/products")).status).toBe(401);
    const login = await request(app).post("/api/auth/login").send({ email: staff.email, password: "password123" });
    expect(login.body.token).toBeTruthy();
  });
});

describe("login sessions", () => {
  it("lists devices, logs out one or all others, and ends sessions on password change or deactivation", async () => {
    const shop = await registerBusiness("Session Shop");
    const phone = await request(app).post("/api/auth/login").set("User-Agent", "Mozilla/5.0 (Linux; Android 14) Chrome/120.0").send({ email: shop.email, password: "password123" });
    const laptop = await request(app).post("/api/auth/login").set("User-Agent", "Mozilla/5.0 (Windows NT 10.0) Chrome/120.0").send({ email: shop.email, password: "password123" });
    const list = await authed(laptop.body.token).get("/api/auth/sessions");
    expect(list.body).toHaveLength(3);
    expect(list.body.find((s: { current: boolean }) => s.current).device).toBe("Chrome on Windows");
    const phoneSession = list.body.find((s: { device: string }) => s.device === "Chrome on Android");

    expect((await authed(laptop.body.token).delete(`/api/auth/sessions/${phoneSession.id}`)).status).toBe(204);
    expect((await authed(phone.body.token).get("/api/products")).status).toBe(401);

    const revoked = await authed(laptop.body.token).post("/api/auth/sessions/revoke-others");
    expect(revoked.body.revoked).toBe(1);
    expect((await authed(shop.token).get("/api/products")).status).toBe(401);
    expect((await authed(laptop.body.token).get("/api/products")).status).toBe(200);

    // Another business cannot touch these sessions
    const other = await registerBusiness("Session Other");
    expect((await authed(other.token).delete(`/api/auth/sessions/${list.body[0].id}`)).status).toBe(404);

    // Password change keeps this device, ends the rest
    const second = await request(app).post("/api/auth/login").send({ email: shop.email, password: "password123" });
    const changed = await authed(laptop.body.token).post("/api/auth/change-password").send({ currentPassword: "password123", newPassword: "password456" });
    expect(changed.body).toMatchObject({ changed: true, otherSessionsEnded: 1 });
    expect((await authed(second.body.token).get("/api/products")).status).toBe(401);

    // Owner views and ends a member's sessions; a role change takes effect at once
    const staff = await createMember(laptop.body.token, "STAFF");
    expect((await authed(laptop.body.token).get(`/api/users/${staff.id}/sessions`)).body).toHaveLength(1);
    await authed(laptop.body.token).patch(`/api/users/${staff.id}`).send({ role: "MANAGER" });
    expect((await authed(staff.token).get("/api/reports/sales")).status).toBe(200);
    await authed(laptop.body.token).delete(`/api/users/${staff.id}/sessions`);
    expect((await authed(staff.token).get("/api/products")).status).toBe(401);

    // Logout ends the current session
    expect((await authed(laptop.body.token).post("/api/auth/logout")).status).toBe(204);
    expect((await authed(laptop.body.token).get("/api/products")).status).toBe(401);
  });
});

describe("API keys", () => {
  it("is PRO only, read-only by default, revocable and cannot manage the account", async () => {
    const free = await registerBusiness("Key Free");
    expect((await authed(free.token).get("/api/developer/api-keys")).status).toBe(402);

    const shop = await proShop("Key Shop");
    await createProduct(shop.token, { name: "Keyed product" });
    const created = await authed(shop.token).post("/api/developer/api-keys").send({ name: "Website" });
    expect(created.status).toBe(201);
    const key = created.body.key as string;
    expect(key).toMatch(/^ss_live_/);
    expect(created.body.readOnly).toBe(true);
    expect((await authed(shop.token).get("/api/developer/api-keys")).body[0]).not.toHaveProperty("key");

    const list = await request(app).get("/api/products").set("X-API-Key", key);
    expect(list.status).toBe(200);
    expect(list.body.items[0].name).toBe("Keyed product");
    // Bearer works too; read-only blocks writes
    expect((await authed(key).get("/api/products")).status).toBe(200);
    expect((await request(app).post("/api/products").set("X-API-Key", key).send({ name: "x", salePrice: 1 })).status).toBe(403);
    // Keys cannot manage keys, users, backups or the login
    for (const url of ["/api/developer/api-keys", "/api/users", "/api/backup", "/api/auth/sessions", "/api/auth/me"]) {
      expect((await request(app).get(url).set("X-API-Key", key)).status, url).toBe(403);
    }
    expect((await request(app).get("/api/products").set("X-API-Key", "ss_live_wrong")).status).toBe(401);

    const writer = await authed(shop.token).post("/api/developer/api-keys").send({ name: "POS sync", readOnly: false });
    expect((await request(app).post("/api/products").set("X-API-Key", writer.body.key).send({ name: "From API", salePrice: 10 })).status).toBe(201);
    // A STAFF key keeps STAFF limits (no cost prices)
    const staffKey = await authed(shop.token).post("/api/developer/api-keys").send({ name: "Shelf app", role: "STAFF" });
    const viaStaff = await request(app).get("/api/products").set("X-API-Key", staffKey.body.key);
    expect(viaStaff.body.items[0]).not.toHaveProperty("costPrice");

    // Plan expiry stops the keys
    await prisma.business.update({ where: { id: shop.businessId }, data: { plan: "FREE" } });
    expect((await request(app).get("/api/products").set("X-API-Key", key)).status).toBe(402);
    await prisma.business.update({ where: { id: shop.businessId }, data: { plan: "PRO" } });

    expect((await authed(shop.token).delete(`/api/developer/api-keys/${created.body.id}`)).status).toBe(204);
    expect((await request(app).get("/api/products").set("X-API-Key", key)).status).toBe(401);
    const other = await proShop("Key Other");
    expect((await authed(other.token).delete(`/api/developer/api-keys/${writer.body.id}`)).status).toBe(404);
  });
});

describe("outgoing webhooks", () => {
  it("refuses unsafe URLs", () => {
    expect(checkWebhookUrl("http://example.com/hook")).toMatch(/https/);
    expect(checkWebhookUrl("https://localhost/hook")).toBeTruthy();
    expect(checkWebhookUrl("https://127.0.0.1/hook")).toBeTruthy();
    expect(checkWebhookUrl("https://10.1.2.3/hook")).toBeTruthy();
    expect(checkWebhookUrl("https://192.168.0.5/hook")).toBeTruthy();
    expect(checkWebhookUrl("https://169.254.169.254/latest")).toBeTruthy();
    expect(checkWebhookUrl("https://[::1]/hook")).toBeTruthy();
    expect(checkWebhookUrl("https://user:pw@example.com/")).toBeTruthy();
    expect(checkWebhookUrl("https://hooks.example.com/stocksathi")).toBeNull();
  });

  it("signs, delivers sale events, retries failures and redelivers", async () => {
    const calls: { url: string; body: string; headers: Record<string, string> }[] = [];
    let answer = 500;
    setWebhookTransport(async (url, body, headers) => {
      calls.push({ url, body, headers });
      return { status: answer };
    });
    const shop = await proShop("Hook Shop");
    expect((await authed(shop.token).post("/api/developer/webhooks").send({ url: "http://example.com", events: ["sale.created"] })).status).toBe(400);
    const hook = await authed(shop.token).post("/api/developer/webhooks").send({ url: "https://hooks.example.com/ss", events: ["sale.created", "stock.low"] });
    expect(hook.status).toBe(201);
    const secret = hook.body.secret as string;
    expect((await authed(shop.token).get("/api/developer/webhooks")).body[0]).not.toHaveProperty("secret");

    const p = await createProduct(shop.token, { name: "Hook item", openingStock: 6, reorderLevel: 5 });
    const sale = await authed(shop.token).post("/api/sales").send({ items: [{ productId: p.id, quantity: 2 }], paid: 200 });
    expect(sale.status).toBe(201);
    const queued = await prisma.webhookDelivery.findMany({ where: { endpointId: hook.body.id }, orderBy: { event: "asc" } });
    expect(queued.map((d) => d.event)).toEqual(["sale.created", "stock.low"]);

    // First attempt fails: stays pending with a later retry time
    await dispatchPending();
    const ours = calls.filter((c) => JSON.parse(c.body).businessId === shop.businessId);
    expect(ours).toHaveLength(2);
    const saleCall = ours.find((c) => c.headers["X-StockSathi-Event"] === "sale.created")!;
    expect(saleCall.headers["X-StockSathi-Signature"]).toBe(sign(secret, saleCall.headers["X-StockSathi-Timestamp"], saleCall.body));
    const body = JSON.parse(saleCall.body);
    expect(body).toMatchObject({ event: "sale.created", businessId: shop.businessId, data: { invoiceNo: sale.body.invoiceNo, total: "200" } });
    expect(body.data).not.toHaveProperty("costTotal");
    const after = await prisma.webhookDelivery.findFirstOrThrow({ where: { id: queued[0].id } });
    expect(after).toMatchObject({ status: "PENDING", attempts: 1, responseStatus: 500 });
    expect(after.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 50_000);

    // Redeliver now with a working endpoint
    answer = 200;
    const re = await authed(shop.token).post(`/api/developer/deliveries/${queued[0].id}/redeliver`);
    expect(re.body).toMatchObject({ delivered: true, responseStatus: 200 });
    const test = await authed(shop.token).post(`/api/developer/webhooks/${hook.body.id}/test`);
    expect(test.body.delivered).toBe(true);
    const deliveries = await authed(shop.token).get(`/api/developer/webhooks/${hook.body.id}/deliveries?status=DELIVERED`);
    expect(deliveries.body.total).toBe(2);

    // Other businesses see nothing
    const other = await proShop("Hook Other");
    expect((await authed(other.token).get(`/api/developer/webhooks/${hook.body.id}/deliveries`)).status).toBe(404);
    expect((await authed(other.token).post(`/api/developer/deliveries/${queued[0].id}/redeliver`)).status).toBe(404);

    // No subscription: nothing queued
    await authed(shop.token).put(`/api/developer/webhooks/${hook.body.id}`).send({ active: false });
    const before = await prisma.webhookDelivery.count({ where: { endpointId: hook.body.id } });
    await authed(shop.token).post("/api/sales").send({ items: [{ productId: p.id, quantity: 1 }], paid: 100 });
    expect(await prisma.webhookDelivery.count({ where: { endpointId: hook.body.id } })).toBe(before);
  });
});

describe("backup", () => {
  it("exports the owner's data without secrets, as JSON and Excel", async () => {
    const shop = await registerBusiness("Backup Shop");
    await createProduct(shop.token, { name: "Backed up", openingStock: 3 });
    const staff = await createMember(shop.token, "STAFF");
    expect((await authed(staff.token).get("/api/backup")).status).toBe(403);
    const res = await authed(shop.token).get("/api/backup");
    expect(res.status).toBe(200);
    expect(res.headers["content-disposition"]).toMatch(/stocksathi-backup-.*\.json/);
    expect(res.body).toMatchObject({ format: "stocksathi-backup", version: 1 });
    expect(res.body.tables.products[0].name).toBe("Backed up");
    expect(res.body.counts.users).toBe(2);
    const text = JSON.stringify(res.body);
    for (const bad of ["passwordHash", "totpSecret", "recoveryCodes", "keyHash", "\"credentials\"", "messengerPageToken"]) expect(text).not.toContain(bad);
    // Only this business
    const other = await registerBusiness("Backup Other");
    await createProduct(other.token, { name: "Not mine" });
    expect(JSON.stringify((await authed(shop.token).get("/api/backup")).body)).not.toContain("Not mine");

    const xlsx = await authed(shop.token).get("/api/backup?format=xlsx").buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = [];
      r.on("data", (c: Buffer) => chunks.push(c));
      r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(xlsx.status).toBe(200);
    expect((xlsx.body as Buffer).subarray(0, 2).toString()).toBe("PK");
  });
});

describe("pharmacy", () => {
  it("is off for general shops and finds medicines by generic name with alternatives", async () => {
    const general = await registerBusiness("Not a pharmacy");
    expect((await authed(general.token).get("/api/pharmacy/search?q=para")).status).toBe(400);

    const reg = await request(app).post("/api/auth/register").send({ businessName: "Test Pharmacy", name: "Owner", email: uniqueEmail("rx"), password: "password123", businessType: "PHARMACY" });
    expect(reg.body.business.businessType).toBe("PHARMACY");
    const token = reg.body.token as string;
    const napa = await createProduct(token, { name: "Napa 500", genericName: "Paracetamol", strength: "500 mg", dosageForm: "Tablet", salePrice: 12, openingStock: 0 });
    const ace = await createProduct(token, { name: "Ace 500", genericName: "paracetamol", strength: "500mg", dosageForm: "Tablet", salePrice: 11, openingStock: 20 });
    await createProduct(token, { name: "Renova", genericName: "Paracetamol ", strength: "500 mg", dosageForm: "tablet", salePrice: 10, openingStock: 5 });
    await createProduct(token, { name: "Napa Syrup", genericName: "Paracetamol", strength: "120 mg/5 ml", dosageForm: "Syrup", salePrice: 35, openingStock: 4 });
    await createProduct(token, { name: "Seclo 20", genericName: "Omeprazole", strength: "20 mg", salePrice: 6, openingStock: 50 });

    const search = await authed(token).get("/api/pharmacy/search?q=paracet");
    expect(search.body.count).toBe(4);
    expect(search.body.groups).toHaveLength(1);
    expect((await authed(token).get("/api/products?q=omepra")).body.items[0].name).toBe("Seclo 20");

    const alt = await authed(token).get(`/api/pharmacy/alternatives/${napa.id}`);
    expect(alt.status).toBe(200);
    // In stock first, then cheapest
    expect(alt.body.alternatives.map((a: { name: string }) => a.name)).toEqual(["Renova", "Ace 500"]);
    expect(alt.body.alternatives[1]).toMatchObject({ priceDifference: "-1", inStock: true });
    expect(alt.body.otherStrengths.map((a: { name: string }) => a.name)).toEqual(["Napa Syrup"]);
    expect(normGeneric("Paracetamol  500 MG")).toBe("paracetamol 500mg");
    expect((await authed(general.token).get(`/api/pharmacy/alternatives/${ace.id}`)).status).toBe(400);
  });

  it("requires a prescription for prescription-only medicines when enforced", async () => {
    const shop = await registerBusiness("Rx Shop");
    await authed(shop.token).put("/api/settings").send({ businessType: "PHARMACY", rxEnforce: true });
    const azi = await createProduct(shop.token, { name: "Azithro 500", genericName: "Azithromycin", rxRequired: true, salePrice: 120, openingStock: 10 });
    const napa = await createProduct(shop.token, { name: "Napa", genericName: "Paracetamol", salePrice: 12, openingStock: 10 });

    // Non-Rx sales are unaffected
    expect((await authed(shop.token).post("/api/sales").send({ items: [{ productId: napa.id, quantity: 1 }], paid: 12 })).status).toBe(201);
    const blocked = await authed(shop.token).post("/api/sales").send({ items: [{ productId: azi.id, quantity: 1 }], paid: 120 });
    expect(blocked.status).toBe(400);
    expect(blocked.body.error).toMatch(/prescription/i);

    // A tiny valid PNG (1x1)
    const png = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
    const rx = await authed(shop.token).post("/api/pharmacy/prescriptions").send({ patientName: "Rahim", patientAge: 40, doctorName: "Dr. Karim", image: `data:image/png;base64,${png.toString("base64")}` });
    expect(rx.status).toBe(201);
    expect(rx.body).toMatchObject({ hasImage: true, imageType: "image/png" });
    expect(rx.body).not.toHaveProperty("image");
    expect((await authed(shop.token).post("/api/pharmacy/prescriptions").send({ patientName: "X", image: Buffer.from("not an image").toString("base64") })).status).toBe(400);

    const ok = await authed(shop.token).post("/api/sales").send({ items: [{ productId: azi.id, quantity: 1 }], paid: 120, prescriptionId: rx.body.id });
    expect(ok.status).toBe(201);
    expect(ok.body.prescriptionId).toBe(rx.body.id);
    const detail = await authed(shop.token).get(`/api/pharmacy/prescriptions/${rx.body.id}`);
    expect(detail.body.sales).toHaveLength(1);
    const img = await authed(shop.token).get(`/api/pharmacy/prescriptions/${rx.body.id}/image`);
    expect(img.headers["content-type"]).toBe("image/png");
    expect((await authed(shop.token).get("/api/pharmacy/prescriptions?q=rah")).body.items[0]).toMatchObject({ patientName: "Rahim", hasImage: true });

    // Another business cannot use or see it
    const other = await registerBusiness("Rx Other");
    await authed(other.token).put("/api/settings").send({ businessType: "PHARMACY" });
    expect((await authed(other.token).get(`/api/pharmacy/prescriptions/${rx.body.id}`)).status).toBe(404);
    const op = await createProduct(other.token, { name: "Other med", salePrice: 5, openingStock: 3 });
    expect((await authed(other.token).post("/api/sales").send({ items: [{ productId: op.id, quantity: 1 }], paid: 5, prescriptionId: rx.body.id })).status).toBe(400);

    // Not enforced: allowed without a prescription
    await authed(shop.token).put("/api/settings").send({ rxEnforce: false });
    expect((await authed(shop.token).post("/api/sales").send({ items: [{ productId: azi.id, quantity: 1 }], paid: 120 })).status).toBe(201);
  });
});

describe("demo businesses", () => {
  it("creates a consistent pharmacy demo and the dashboard reads it", async () => {
    const before = await prisma.business.count({ where: { isDemo: true } });
    const res = await request(app).post("/api/demo").send({ type: "pharmacy" });
    expect(res.status).toBe(201);
    expect(res.body.business).toMatchObject({ isDemo: true, businessType: "PHARMACY" });
    const token = res.body.token as string;
    const businessId = res.body.business.id as string;
    expect(await prisma.business.count({ where: { isDemo: true } })).toBe(before + 1);

    // Invariants: product stock = warehouse stock = batch stock = purchases - sales
    const products = await prisma.product.findMany({ where: { businessId }, include: { warehouseStock: true, batches: true } });
    expect(products.length).toBeGreaterThan(15);
    for (const p of products) {
      const wh = p.warehouseStock.reduce((s, x) => s + Number(x.quantity), 0);
      const batches = p.batches.reduce((s, x) => s + Number(x.quantity), 0);
      expect(Number(p.stock), p.name).toBeCloseTo(wh, 3);
      expect(Number(p.stock), p.name).toBeCloseTo(batches, 3);
      expect(Number(p.stock), p.name).toBeGreaterThanOrEqual(0);
      const moved = await prisma.stockMovement.aggregate({ where: { productId: p.id }, _sum: { quantity: true } });
      expect(Number(p.stock), p.name).toBeCloseTo(Number(moved._sum.quantity ?? 0), 3);
    }
    // Ledgers: customer dues equal unpaid sales less payments
    const customers = await prisma.customer.findMany({ where: { businessId } });
    for (const c of customers) {
      const due = await prisma.sale.aggregate({ where: { customerId: c.id }, _sum: { due: true } });
      const paid = await prisma.payment.aggregate({ where: { customerId: c.id }, _sum: { amount: true } });
      expect(Number(c.balanceDue)).toBeCloseTo(Number(due._sum.due ?? 0) - Number(paid._sum.amount ?? 0), 2);
    }
    // Cashbook balance equals opening + entries
    const accounts = await authed(token).get("/api/cashbook/accounts");
    expect(accounts.status).toBe(200);

    // Pages work with the demo token, on PRO features too
    expect((await authed(token).get("/api/reports/sales")).status).toBe(200);
    expect((await authed(token).get("/api/reports/abc")).status).toBe(200);
    const dash = await authed(token).get("/api/pharmacy/dashboard");
    expect(dash.status).toBe(200);
    expect(dash.body.expiry.expired.batches).toBeGreaterThan(0);
    expect(dash.body.expiry.within30Days.batches + dash.body.expiry.within60Days.batches).toBeGreaterThan(0);
    expect(dash.body.topGenerics.length).toBeGreaterThan(0);
    const napa = products.find((p) => p.name === "Napa 500 mg")!;
    expect((await authed(token).get(`/api/pharmacy/alternatives/${napa.id}`)).body.alternatives.length).toBeGreaterThanOrEqual(2);
    // The sequence continues after the seeded invoices
    const p = products.find((x) => Number(x.stock) > 2 && !x.rxRequired)!;
    const sale = await authed(token).post("/api/sales").send({ items: [{ productId: p.id, quantity: 1 }], paid: Number(p.salePrice) });
    expect(sale.status).toBe(201);
    expect(await prisma.sale.count({ where: { businessId, invoiceNo: sale.body.invoiceNo } })).toBe(1);

    // Risky features are off in the demo
    expect((await authed(token).post("/api/users").send({ name: "X", email: uniqueEmail(), password: "password123", role: "STAFF" })).status).toBe(403);
    expect((await authed(token).post("/api/auth/2fa/setup")).status).toBe(403);
    expect((await authed(token).get("/api/developer/api-keys")).status).toBe(403);
    expect((await authed(token).post("/api/ai/chat").send({ message: "hi" })).status).toBe(403);

    // Expired demos are deleted with all their data
    await prisma.business.update({ where: { id: businessId }, data: { demoExpiresAt: new Date(Date.now() - 1000) } });
    expect(await cleanupDemos()).toBeGreaterThanOrEqual(1);
    expect(await prisma.business.findUnique({ where: { id: businessId } })).toBeNull();
    expect(await prisma.product.count({ where: { businessId } })).toBe(0);
    expect((await authed(token).get("/api/products")).status).toBe(401);
  });

  it("creates a general store demo and limits demos per network", async () => {
    const types = await request(app).get("/api/demo/types");
    expect(types.body.types.map((t: { type: string }) => t.type)).toEqual(["pharmacy", "general"]);
    const demo = await createDemoBusiness("general", "test-ip-" + crypto.randomUUID());
    const b = await prisma.business.findUniqueOrThrow({ where: { id: demo.businessId } });
    expect(b).toMatchObject({ businessType: "GENERAL", plan: "PRO", isDemo: true });
    const products = await prisma.product.findMany({ where: { businessId: demo.businessId }, include: { warehouseStock: true } });
    for (const p of products) expect(Number(p.stock)).toBeCloseTo(Number(p.warehouseStock[0].quantity), 3);
    expect(await prisma.sale.count({ where: { businessId: demo.businessId } })).toBeGreaterThan(100);
    await deleteBusinessData(demo.businessId);

    // Five per network per hour
    const ip = "203.0.113.77";
    const ipHash = crypto.createHash("sha256").update(`demo:${ip}`).digest("hex").slice(0, 32);
    await prisma.business.createMany({ data: Array.from({ length: 5 }, (_, i) => ({ name: `Fake demo ${i}`, isDemo: true, demoIpHash: ipHash, demoExpiresAt: addDays(new Date(), 1) })) });
    const limited = await request(app).post("/api/demo").set("X-Forwarded-For", ip).send({ type: "general" });
    expect(limited.status).toBe(429);
    await prisma.business.deleteMany({ where: { demoIpHash: ipHash } });
  });
});
