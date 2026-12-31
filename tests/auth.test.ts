import { describe, expect, it } from "vitest";
import request from "supertest";
import { app, authed, registerBusiness, uniqueEmail } from "./helpers";

describe("health", () => {
  it("GET /health returns ok", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("ok");
  });

  it("GET /health/db reaches the database", async () => {
    const res = await request(app).get("/health/db");
    expect(res.status).toBe(200);
    expect(res.body.database).toBe("connected");
  });

  it("unknown routes return 404", async () => {
    const res = await request(app).get("/nope");
    expect(res.status).toBe(404);
  });
});

describe("auth", () => {
  it("registers a business and logs in", async () => {
    const email = uniqueEmail();
    const reg = await request(app)
      .post("/api/auth/register")
      .send({ businessName: "Rahim Store", name: "Rahim", email, password: "secret123" });
    expect(reg.status).toBe(201);
    expect(reg.body.token).toBeTruthy();
    expect(reg.body.user.role).toBe("OWNER");

    const login = await request(app).post("/api/auth/login").send({ email, password: "secret123" });
    expect(login.status).toBe(200);
    expect(login.body.business.name).toBe("Rahim Store");
  });

  it("rejects duplicate email", async () => {
    const { email } = await registerBusiness();
    const res = await request(app)
      .post("/api/auth/register")
      .send({ businessName: "Another", name: "Xavier", email, password: "secret123" });
    expect(res.status).toBe(409);
  });

  it("rejects wrong password", async () => {
    const { email } = await registerBusiness();
    const res = await request(app).post("/api/auth/login").send({ email, password: "wrongpass" });
    expect(res.status).toBe(401);
  });

  it("validates input", async () => {
    const res = await request(app).post("/api/auth/register").send({ email: "bad" });
    expect(res.status).toBe(400);
  });

  it("GET /api/auth/me requires a token and returns the user", async () => {
    expect((await request(app).get("/api/auth/me")).status).toBe(401);
    const { token } = await registerBusiness("Me Shop");
    const res = await authed(token).get("/api/auth/me");
    expect(res.status).toBe(200);
    expect(res.body.business.name).toBe("Me Shop");
  });
});
