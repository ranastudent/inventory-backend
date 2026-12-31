// Outgoing webhooks: business events are queued in the same transaction as the change, then
// delivered with an HMAC signature and retried with backoff. Private and local addresses are refused.
import type { Prisma } from "@prisma/client";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import net from "node:net";
import { prisma } from "../lib/prisma";
import { open } from "../lib/secretBox";

type Tx = Prisma.TransactionClient;

export const WEBHOOK_EVENTS = [
  "sale.created",
  "sale_return.created",
  "purchase.created",
  "payment.created",
  "stock.low",
  "order_request.created"
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number] | "ping";

const BACKOFF_MIN = [1, 5, 30, 120, 360];
export const MAX_ATTEMPTS = BACKOFF_MIN.length + 1;

/** Queues an event for every active endpoint subscribed to it (call inside the change's transaction). */
export async function emitEvent(tx: Tx, businessId: string, event: WebhookEvent, data: unknown) {
  const endpoints = await tx.webhookEndpoint.findMany({ where: { businessId, active: true, OR: [{ events: { has: event } }, { events: { has: "*" } }] }, select: { id: true } });
  if (!endpoints.length) return 0;
  const payload = { event, createdAt: new Date().toISOString(), businessId, data: JSON.parse(JSON.stringify(data)) };
  await tx.webhookDelivery.createMany({ data: endpoints.map((e) => ({ endpointId: e.id, event, payload })) });
  scheduleDispatch();
  return endpoints.length;
}

// ---------------- Address checks (SSRF protection) ----------------
function privateIp(ip: string) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith("::ffff:")) return privateIp(v.slice(7));
  return v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80");
}

/** Static check when an endpoint is saved */
export function checkWebhookUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "Not a valid URL";
  }
  if (u.protocol !== "https:") return "The URL must start with https://";
  if (u.username || u.password) return "Do not put credentials in the URL";
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return "Local addresses are not allowed";
  if (net.isIP(host) && privateIp(host)) return "Private addresses are not allowed";
  return null;
}

export interface Transport {
  (url: string, body: string, headers: Record<string, string>): Promise<{ status: number; error?: string }>;
}

const defaultTransport: Transport = async (url, body, headers) => {
  const problem = checkWebhookUrl(url);
  if (problem) return { status: 0, error: problem };
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true }).catch(() => []);
  if (!addrs.length) return { status: 0, error: "Host not found" };
  if (addrs.some((a) => privateIp(a.address))) return { status: 0, error: "The host resolves to a private address" };
  try {
    const r = await fetch(url, { method: "POST", body, headers, redirect: "manual", signal: AbortSignal.timeout(10_000) });
    return { status: r.status };
  } catch (e) {
    return { status: 0, error: e instanceof Error ? e.message.slice(0, 200) : "Request failed" };
  }
};

let transport: Transport = defaultTransport;
export function setWebhookTransport(t: Transport | null) {
  transport = t ?? defaultTransport;
}

export function sign(secret: string, timestamp: string, body: string) {
  return `sha256=${crypto.createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

/** Sends one delivery now and records the outcome */
export async function deliver(deliveryId: string) {
  const d = await prisma.webhookDelivery.findUnique({ where: { id: deliveryId }, include: { endpoint: true } });
  if (!d) return null;
  const body = JSON.stringify({ id: d.id, ...(d.payload as object) });
  const ts = String(Math.floor(Date.now() / 1000));
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": "StockSathi-Webhooks/1",
    "X-StockSathi-Event": d.event,
    "X-StockSathi-Delivery": d.id,
    "X-StockSathi-Timestamp": ts,
    "X-StockSathi-Signature": sign(open(d.endpoint.secret), ts, body)
  };
  const r = await transport(d.endpoint.url, body, headers);
  const ok = r.status >= 200 && r.status < 300;
  const attempts = d.attempts + 1;
  const error = ok ? null : (r.error ?? `HTTP ${r.status}`);
  const done = ok || attempts >= MAX_ATTEMPTS;
  const updated = await prisma.webhookDelivery.update({
    where: { id: d.id },
    data: {
      attempts,
      responseStatus: r.status || null,
      error,
      status: ok ? "DELIVERED" : done ? "FAILED" : "PENDING",
      deliveredAt: ok ? new Date() : null,
      nextAttemptAt: new Date(Date.now() + (BACKOFF_MIN[attempts - 1] ?? 0) * 60_000)
    }
  });
  await prisma.webhookEndpoint.update({
    where: { id: d.endpointId },
    data: { lastStatus: r.status || null, lastError: error, lastSentAt: new Date(), failures: ok ? 0 : { increment: 1 } }
  });
  return updated;
}

/** Delivers due deliveries; each is claimed first so two workers never send it twice. */
export async function dispatchPending(limit = 25) {
  const due = await prisma.webhookDelivery.findMany({ where: { status: "PENDING", nextAttemptAt: { lte: new Date() } }, orderBy: { nextAttemptAt: "asc" }, take: limit, select: { id: true } });
  let sent = 0;
  for (const { id } of due) {
    const claimed = await prisma.webhookDelivery.updateMany({ where: { id, status: "PENDING" }, data: { status: "SENDING" } });
    if (!claimed.count) continue;
    try {
      await deliver(id);
      sent++;
    } catch {
      await prisma.webhookDelivery.update({ where: { id }, data: { status: "PENDING", nextAttemptAt: new Date(Date.now() + 60_000) } });
    }
  }
  // Deliveries stuck in SENDING (process restarted mid-send) go back to the queue
  await prisma.webhookDelivery.updateMany({ where: { status: "SENDING", nextAttemptAt: { lt: new Date(Date.now() - 10 * 60_000) } }, data: { status: "PENDING" } });
  return sent;
}

let timer: NodeJS.Timeout | null = null;
let enabled = false;
/** Called by the server process: delivers shortly after events and every 30 seconds for retries */
export function startWebhookWorker() {
  enabled = true;
  setInterval(() => void dispatchPending().catch(() => undefined), 30_000).unref();
}
function scheduleDispatch() {
  if (!enabled || timer) return;
  timer = setTimeout(() => {
    timer = null;
    void dispatchPending().catch(() => undefined);
  }, 1000);
  timer.unref();
}
