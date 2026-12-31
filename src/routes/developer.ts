// API keys and outgoing webhooks (PRO, apiAccess). Owner only; managed by a logged-in person.
import { Router, type NextFunction, type Request, type Response } from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { HttpError, badRequest, notFound } from "../lib/errors";
import { API_KEY_PREFIX, bid, blockDemo, denyApiKey, requireRole } from "../middleware/auth";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zOptText } from "../lib/validate";
import { assertFeature, requireFeature } from "../services/plans";
import { seal, sha256 } from "../lib/secretBox";
import { WEBHOOK_EVENTS, checkWebhookUrl, deliver } from "../services/webhooks";

/** Applies to every request made with an API key: plan check and read-only keys */
export async function apiKeyGuard(req: Request, _res: Response, next: NextFunction) {
  try {
    if (!req.user?.apiKeyId) return next();
    await assertFeature(prisma, req.user.businessId, "apiAccess");
    const k = await prisma.apiKey.findUniqueOrThrow({ where: { id: req.user.apiKeyId }, select: { readOnly: true } });
    if (k.readOnly && req.method !== "GET" && req.method !== "HEAD") return next(new HttpError(403, "This API key is read-only"));
    next();
  } catch (e) {
    next(e);
  }
}

export const developerRouter = Router();
developerRouter.use(denyApiKey, requireRole("OWNER"), blockDemo, requireFeature("apiAccess"));

// ---------------- API keys ----------------
const keyView = (k: { id: string; name: string; prefix: string; role: string; readOnly: boolean; lastUsedAt: Date | null; revokedAt: Date | null; createdAt: Date }) => ({
  id: k.id,
  name: k.name,
  prefix: k.prefix,
  role: k.role,
  readOnly: k.readOnly,
  lastUsedAt: k.lastUsedAt,
  revokedAt: k.revokedAt,
  createdAt: k.createdAt
});

developerRouter.get("/api-keys", async (req, res) => {
  const keys = await prisma.apiKey.findMany({ where: { businessId: bid(req) }, orderBy: { createdAt: "desc" } });
  res.json(keys.map(keyView));
});

developerRouter.post("/api-keys", async (req, res) => {
  const data = z.object({ name: z.string().trim().min(1).max(60), role: z.enum(["MANAGER", "STAFF"]).default("MANAGER"), readOnly: z.boolean().default(true) }).parse(req.body);
  const businessId = bid(req);
  const active = await prisma.apiKey.count({ where: { businessId, revokedAt: null } });
  if (active >= 10) throw badRequest("At most 10 active API keys; revoke one first");
  const key = `${API_KEY_PREFIX}${crypto.randomBytes(24).toString("base64url")}`;
  const k = await prisma.apiKey.create({
    data: { businessId, name: data.name, role: data.role, readOnly: data.readOnly, prefix: key.slice(0, API_KEY_PREFIX.length + 6), keyHash: sha256(key), createdById: req.user!.id }
  });
  await logActivity(prisma, req, "create", "api_key", k.id, { name: k.name, readOnly: k.readOnly });
  res.status(201).json({ ...keyView(k), key, note: "Copy the key now; it is not shown again. Send it as `X-API-Key: <key>` or `Authorization: Bearer <key>`." });
});

developerRouter.delete("/api-keys/:id", async (req, res) => {
  const r = await prisma.apiKey.updateMany({ where: { id: String(req.params.id), businessId: bid(req), revokedAt: null }, data: { revokedAt: new Date() } });
  if (!r.count) throw notFound("API key");
  await logActivity(prisma, req, "revoke", "api_key", String(req.params.id), {});
  res.status(204).end();
});

// ---------------- Webhooks ----------------
developerRouter.get("/events", (_req, res) => {
  res.json({
    events: WEBHOOK_EVENTS,
    signature: "X-StockSathi-Signature: sha256=HMAC_SHA256(secret, `${X-StockSathi-Timestamp}.${rawBody}`)",
    retries: "Up to 6 attempts: after 1, 5, 30, 120 and 360 minutes. Any 2xx answer counts as delivered."
  });
});

const eventsSchema = z.array(z.enum([...WEBHOOK_EVENTS, "*"] as [string, ...string[]])).min(1);
const hookSchema = z.object({ url: z.string().trim().max(500), events: eventsSchema, description: zOptText(200), active: z.boolean().optional() });

function hookView(h: { id: string; url: string; events: string[]; active: boolean; description: string | null; failures: number; lastStatus: number | null; lastError: string | null; lastSentAt: Date | null; createdAt: Date }) {
  const { id, url, events, active, description, failures, lastStatus, lastError, lastSentAt, createdAt } = h;
  return { id, url, events, active, description, failures, lastStatus, lastError, lastSentAt, createdAt };
}

function assertUrl(url: string) {
  const problem = checkWebhookUrl(url);
  if (problem) throw badRequest(problem);
}

developerRouter.get("/webhooks", async (req, res) => {
  const list = await prisma.webhookEndpoint.findMany({ where: { businessId: bid(req) }, orderBy: { createdAt: "asc" } });
  res.json(list.map(hookView));
});

developerRouter.post("/webhooks", async (req, res) => {
  const data = hookSchema.parse(req.body);
  assertUrl(data.url);
  const businessId = bid(req);
  if ((await prisma.webhookEndpoint.count({ where: { businessId } })) >= 5) throw badRequest("At most 5 webhook endpoints");
  const secret = `whsec_${crypto.randomBytes(24).toString("base64url")}`;
  const h = await prisma.webhookEndpoint.create({ data: { businessId, url: data.url, events: data.events, description: data.description ?? null, active: data.active ?? true, secret: seal(secret) } });
  await logActivity(prisma, req, "create", "webhook", h.id, { url: h.url, events: h.events });
  res.status(201).json({ ...hookView(h), secret, note: "Keep the secret to verify signatures; it is not shown again (rotate it to get a new one)." });
});

async function hook(req: Request) {
  const h = await prisma.webhookEndpoint.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!h) throw notFound("Webhook");
  return h;
}

developerRouter.put("/webhooks/:id", async (req, res) => {
  const data = hookSchema.partial().parse(req.body);
  const h = await hook(req);
  if (data.url) assertUrl(data.url);
  const u = await prisma.webhookEndpoint.update({ where: { id: h.id }, data: { ...data, ...(data.active ? { failures: 0 } : {}) } });
  res.json(hookView(u));
});

developerRouter.delete("/webhooks/:id", async (req, res) => {
  const h = await hook(req);
  await prisma.webhookEndpoint.delete({ where: { id: h.id } });
  await logActivity(prisma, req, "delete", "webhook", h.id, { url: h.url });
  res.status(204).end();
});

developerRouter.post("/webhooks/:id/rotate-secret", async (req, res) => {
  const h = await hook(req);
  const secret = `whsec_${crypto.randomBytes(24).toString("base64url")}`;
  await prisma.webhookEndpoint.update({ where: { id: h.id }, data: { secret: seal(secret) } });
  res.json({ secret });
});

// Sends a "ping" event right away and reports the answer
developerRouter.post("/webhooks/:id/test", async (req, res) => {
  const h = await hook(req);
  const d = await prisma.webhookDelivery.create({
    data: { endpointId: h.id, event: "ping", payload: { event: "ping", createdAt: new Date().toISOString(), businessId: h.businessId, data: { message: "Test from StockSathi" } }, status: "SENDING" }
  });
  const r = await deliver(d.id);
  res.json({ delivered: r?.status === "DELIVERED", responseStatus: r?.responseStatus ?? null, error: r?.error ?? null });
});

developerRouter.get("/webhooks/:id/deliveries", async (req, res) => {
  const q = pageQuery.extend({ status: z.enum(["PENDING", "SENDING", "DELIVERED", "FAILED"]).optional() }).parse(req.query);
  const h = await hook(req);
  const where = { endpointId: h.id, ...(q.status ? { status: q.status } : {}) };
  const [items, total] = await Promise.all([prisma.webhookDelivery.findMany({ where, orderBy: { createdAt: "desc" }, ...paging(q) }), prisma.webhookDelivery.count({ where })]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

developerRouter.post("/deliveries/:id/redeliver", async (req, res) => {
  const d = await prisma.webhookDelivery.findFirst({ where: { id: String(req.params.id), endpoint: { businessId: bid(req) } } });
  if (!d) throw notFound("Delivery");
  await prisma.webhookDelivery.update({ where: { id: d.id }, data: { status: "SENDING", attempts: 0 } });
  const r = await deliver(d.id);
  res.json({ delivered: r?.status === "DELIVERED", responseStatus: r?.responseStatus ?? null, error: r?.error ?? null });
});

