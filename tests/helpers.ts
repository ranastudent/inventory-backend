import request from "supertest";
import { createApp } from "../src/app";

export const app = createApp();

let counter = 0;
export function uniqueEmail(prefix = "user") {
  counter += 1;
  return `${prefix}.${Date.now()}.${counter}.${Math.random().toString(36).slice(2, 7)}@test.local`;
}

/** Registers a fresh business and returns its owner token. Each test file gets an isolated tenant. */
export async function registerBusiness(name = "Test Shop") {
  const email = uniqueEmail("owner");
  const res = await request(app)
    .post("/api/auth/register")
    .send({ businessName: name, name: "Owner", email, password: "password123" });
  if (res.status !== 201) throw new Error(`register failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { token: res.body.token as string, email, businessId: res.body.business.id as string };
}

export function authed(token: string) {
  const agent = request(app);
  return {
    get: (url: string) => agent.get(url).set("Authorization", `Bearer ${token}`),
    post: (url: string) => agent.post(url).set("Authorization", `Bearer ${token}`),
    put: (url: string) => agent.put(url).set("Authorization", `Bearer ${token}`),
    patch: (url: string) => agent.patch(url).set("Authorization", `Bearer ${token}`),
    delete: (url: string) => agent.delete(url).set("Authorization", `Bearer ${token}`)
  };
}

/** Creates a MANAGER or STAFF user in the owner's business and returns its token. */
export async function createMember(ownerToken: string, role: "MANAGER" | "STAFF") {
  const email = uniqueEmail(role.toLowerCase());
  const res = await authed(ownerToken).post("/api/users").send({ name: `${role} User`, email, password: "password123", role });
  if (res.status !== 201) throw new Error(`create member failed: ${res.status} ${JSON.stringify(res.body)}`);
  const login = await request(app).post("/api/auth/login").send({ email, password: "password123" });
  return { token: login.body.token as string, id: res.body.id as string, email };
}

export async function createProduct(token: string, data: Record<string, unknown> = {}) {
  const res = await authed(token)
    .post("/api/products")
    .send({ name: `Product ${Math.random().toString(36).slice(2, 7)}`, costPrice: 80, salePrice: 100, reorderLevel: 5, ...data });
  if (res.status !== 201) throw new Error(`create product failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function createCustomer(token: string, data: Record<string, unknown> = {}) {
  const res = await authed(token).post("/api/customers").send({ name: "Karim", phone: "01700000000", ...data });
  if (res.status !== 201) throw new Error(`create customer failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function createSupplier(token: string, data: Record<string, unknown> = {}) {
  const res = await authed(token).post("/api/suppliers").send({ name: "ACME Traders", ...data });
  if (res.status !== 201) throw new Error(`create supplier failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function stockOf(token: string, productId: string) {
  const res = await authed(token).get(`/api/products/${productId}`);
  return res.body.stock as string;
}
