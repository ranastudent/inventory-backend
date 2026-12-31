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
