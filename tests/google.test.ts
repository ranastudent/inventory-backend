import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { totp } from "../src/lib/totp";

// Google's verifier is mocked: the "credential" string is a key into this table
const verifyIdToken = vi.hoisted(() => vi.fn());
vi.mock("google-auth-library", () => ({
  OAuth2Client: class {
    verifyIdToken = verifyIdToken;
  }
}));

import { app, authed, registerBusiness, uniqueEmail } from "./helpers";
import { prisma } from "../src/lib/prisma";

const CLIENT_ID = "test-client.apps.googleusercontent.com";

function googleToken(p: { sub: string; email: string; email_verified?: boolean; name?: string }) {
  const credential = `cred-${p.sub}-${Math.random().toString(36).slice(2)}-padding-padding`;
  verifyIdToken.mockImplementation(async ({ idToken, audience }: { idToken: string; audience: string }) => {
    if (idToken !== credential || audience !== CLIENT_ID) throw new Error("Wrong number of segments in token");
    return { getPayload: () => ({ sub: p.sub, email: p.email, email_verified: p.email_verified ?? true, name: p.name ?? "Karim Uddin" }) };
  });
  return credential;
}
const newSub = () => `sub-${Date.now()}-${Math.random().toString(36).slice(2)}`;

beforeEach(() => {
  process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
  verifyIdToken.mockReset();
});
afterAll(() => {
  delete process.env.GOOGLE_CLIENT_ID;
});

describe("Sign in with Google", () => {
  it("public config shows whether Google is enabled", async () => {
    const on = await request(app).get("/api/auth/config");
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({ googleEnabled: true, googleClientId: CLIENT_ID });

    delete process.env.GOOGLE_CLIENT_ID;
    const off = await request(app).get("/api/auth/config");
    expect(off.body).toMatchObject({ googleEnabled: false, googleClientId: null });
  });

  it("answers 503 when GOOGLE_CLIENT_ID is not set", async () => {
    delete process.env.GOOGLE_CLIENT_ID;
    const res = await request(app).post("/api/auth/google").send({ credential: "x".repeat(40) });
    expect(res.status).toBe(503);
    expect(res.body.error).toBe("Google sign-in is not configured");
    expect(verifyIdToken).not.toHaveBeenCalled();
  });

  it("rejects a bad token with 401 and an unverified email with 401", async () => {
    const bad = await request(app).post("/api/auth/google").send({ credential: "garbage-token-garbage-token-garbage" });
    expect(bad.status).toBe(401);

    const credential = googleToken({ sub: newSub(), email: uniqueEmail("g"), email_verified: false });
    const res = await request(app).post("/api/auth/google").send({ credential, businessName: "Shop" });
    expect(res.status).toBe(401);
    expect(res.body.error).toMatch(/not verified/);
  });

  it("a new person first gets needsBusiness, then a business and OWNER account", async () => {
    const email = uniqueEmail("gnew");
    const sub = newSub();
    const credential = googleToken({ sub, email: email.toUpperCase(), name: "Karim Uddin" });

    const first = await request(app).post("/api/auth/google").send({ credential });
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ needsBusiness: true, email, name: "Karim Uddin" });
    expect(await prisma.user.findUnique({ where: { email } })).toBeNull();

    const second = await request(app).post("/api/auth/google").send({ credential, businessName: "Karim Pharmacy", businessType: "PHARMACY" });
    expect(second.status).toBe(201);
    expect(second.body.token).toBeTruthy();
    expect(second.body.user).toMatchObject({ email, name: "Karim Uddin", role: "OWNER", twoFactorEnabled: false, hasPassword: false, googleLinked: true });
    expect(second.body.business).toMatchObject({ name: "Karim Pharmacy", businessType: "PHARMACY", isDemo: false });

    const db = await prisma.user.findUniqueOrThrow({ where: { email }, include: { business: true } });
    expect(db.googleSub).toBe(sub);
    expect(db.passwordHash).toBeNull();
    expect(db.business.plan).toBe("FREE");
    expect(await prisma.activityLog.count({ where: { userId: db.id, action: "register" } })).toBe(1);

    const me = await authed(second.body.token).get("/api/auth/me");
    expect(me.status).toBe(200);
    expect(me.body.user.hasPassword).toBe(false);

    // Same Google account again: plain login into the same business
    const again = await request(app).post("/api/auth/google").send({ credential });
    expect(again.status).toBe(200);
    expect(again.body.business.id).toBe(second.body.business.id);
  });

  it("Google-only users cannot use password login until they set a password", async () => {
    const email = uniqueEmail("gonly");
    const credential = googleToken({ sub: newSub(), email });
    const reg = await request(app).post("/api/auth/google").send({ credential, businessName: "Only Google Shop" });
    expect(reg.status).toBe(201);

    const login = await request(app).post("/api/auth/login").send({ email, password: "anything123" });
    expect(login.status).toBe(401);
    expect(login.body.details).toEqual({ googleOnly: true });

    const set = await authed(reg.body.token).post("/api/auth/change-password").send({ newPassword: "newpass123" });
    expect(set.status).toBe(200);
    const ok = await request(app).post("/api/auth/login").send({ email, password: "newpass123" });
    expect(ok.status).toBe(200);
    expect(ok.body.user.hasPassword).toBe(true);

    // Once a password exists, the current one is required again
    const noCurrent = await authed(ok.body.token).post("/api/auth/change-password").send({ newPassword: "another123" });
    expect(noCurrent.status).toBe(401);
  });

  it("logs in an existing password user by email (case-insensitive) and links the Google account", async () => {
    const { email, businessId } = await registerBusiness("Password Shop");
    const sub = newSub();
    const credential = googleToken({ sub, email: email.toUpperCase() });
    const res = await request(app).post("/api/auth/google").send({ credential, businessName: "Ignored" });
    expect(res.status).toBe(200);
    expect(res.body.token).toBeTruthy();
    expect(res.body.business.id).toBe(businessId);
    expect(res.body.user).toMatchObject({ email, hasPassword: true, googleLinked: true });
    const db = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(db.googleSub).toBe(sub);
    expect(await prisma.activityLog.count({ where: { userId: db.id, action: "link_google" } })).toBe(1);

    // Password login still works
    const pw = await request(app).post("/api/auth/login").send({ email, password: "password123" });
    expect(pw.status).toBe(200);
  });

  it("refuses when the email is linked to a different Google account", async () => {
    const { email } = await registerBusiness();
    const first = await request(app).post("/api/auth/google").send({ credential: googleToken({ sub: newSub(), email }) });
    expect(first.status).toBe(200);
    const other = await request(app).post("/api/auth/google").send({ credential: googleToken({ sub: newSub(), email }) });
    expect(other.status).toBe(409);
    expect(other.body.token).toBeUndefined();
  });

  it("asks for the two-step code when 2FA is on", async () => {
    const { token, email } = await registerBusiness();
    const setup = await authed(token).post("/api/auth/2fa/setup");
    const enable = await authed(token).post("/api/auth/2fa/enable").send({ code: totp(setup.body.secret, Date.now() + 0 * 30_000) });
    expect(enable.status).toBe(200);

    const res = await request(app).post("/api/auth/google").send({ credential: googleToken({ sub: newSub(), email }) });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ twoFactorRequired: true, expiresInSeconds: 300 });
    expect(res.body.token).toBeUndefined();

    const step2 = await request(app).post("/api/auth/login/2fa").send({ challengeToken: res.body.challengeToken, code: totp(setup.body.secret, Date.now() + 1 * 30_000) });
    expect(step2.status).toBe(200);
    expect(step2.body.token).toBeTruthy();
  });
});

describe("login rate limit", () => {
  it("answers 429 after 20 tries from one address", async () => {
    process.env.RATE_LIMIT_IN_TESTS = "1";
    try {
      for (let i = 0; i < 20; i++) await request(app).post("/api/auth/google").send({ credential: "garbage-token-garbage-token-garbage" });
      const res = await request(app).post("/api/auth/login").send({ email: "nobody@test.local", password: "x" });
      expect(res.status).toBe(429);
    } finally {
      delete process.env.RATE_LIMIT_IN_TESTS;
    }
  });
});
