import { Router, type Request } from "express";
import crypto from "node:crypto";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError, badRequest, notFound } from "../lib/errors";
import { bid, blockDemo, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zMoney, zPaymentMethod } from "../lib/validate";
import { getOrCreateConfig, handleIncoming, newChannelKey, sendToCustomer } from "../services/chatbot";
import { createSale } from "./sales";
import { applyCourierUpdate } from "./shipments";

function publicBase(req: Request) {
  return process.env.PUBLIC_BASE_URL ?? `${req.protocol}://${req.get("host")}`;
}

// ---------------- Owner: settings and inbox ----------------
export const chatbotRouter = Router();

async function settingsView(req: Request, businessId: string) {
  const c = await getOrCreateConfig(businessId);
  const base = publicBase(req);
  return {
    enabled: c.enabled,
    greeting: c.greeting,
    channelKey: c.channelKey,
    verifyToken: c.verifyToken,
    messengerConfigured: !!c.messengerPageToken,
    whatsappConfigured: !!(c.whatsappToken && c.whatsappPhoneNumberId),
    urls: {
      messengerWebhook: `${base}/api/webhooks/messenger/${c.channelKey}`,
      whatsappWebhook: `${base}/api/webhooks/whatsapp/${c.channelKey}`,
      webChat: `${base}/api/public/chat/${c.channelKey}`
    }
  };
}

chatbotRouter.get("/settings", requireRole("OWNER", "MANAGER"), async (req, res) => {
  res.json(await settingsView(req, bid(req)));
});

const settingsSchema = z.object({
  enabled: z.boolean().optional(),
  greeting: z.string().trim().max(500).nullable().optional(),
  messengerPageToken: z.string().trim().max(1000).nullable().optional(),
  whatsappToken: z.string().trim().max(1000).nullable().optional(),
  whatsappPhoneNumberId: z.string().trim().max(50).nullable().optional(),
  regenerateKey: z.boolean().optional()
});

chatbotRouter.put("/settings", requireRole("OWNER"), blockDemo, async (req, res) => {
  const { regenerateKey, ...data } = settingsSchema.parse(req.body);
  const businessId = bid(req);
  await getOrCreateConfig(businessId);
  await prisma.chatbotConfig.update({
    where: { businessId },
    data: { ...data, ...(regenerateKey ? { channelKey: newChannelKey(), verifyToken: crypto.randomBytes(16).toString("hex") } : {}) }
  });
  res.json(await settingsView(req, businessId));
});

chatbotRouter.get("/conversations", async (req, res) => {
  const q = pageQuery.extend({ handoff: z.enum(["true", "false"]).optional(), channel: z.enum(["WEB", "MESSENGER", "WHATSAPP"]).optional() }).parse(req.query);
  const where: Prisma.ChatConversationWhereInput = { businessId: bid(req) };
  if (q.handoff) where.handoff = q.handoff === "true";
  if (q.channel) where.channel = q.channel;
  const [items, total] = await Promise.all([
    prisma.chatConversation.findMany({
      where,
      orderBy: { lastMessageAt: "desc" },
      include: { messages: { orderBy: { createdAt: "desc" }, take: 1 }, _count: { select: { orderRequests: true } } },
      ...paging(q)
    }),
    prisma.chatConversation.count({ where })
  ]);
  res.json({ items: items.map(({ messages, ...c }) => ({ ...c, lastMessage: messages[0] ?? null })), total, page: q.page, pageSize: q.pageSize });
});

async function loadConversation(req: Request) {
  const c = await prisma.chatConversation.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!c) throw notFound("Conversation");
  return c;
}

chatbotRouter.get("/conversations/:id", async (req, res) => {
  const c = await loadConversation(req);
  const messages = await prisma.chatMessage.findMany({ where: { conversationId: c.id }, orderBy: { createdAt: "asc" }, take: 500 });
  const orders = await prisma.orderRequest.findMany({ where: { conversationId: c.id }, orderBy: { createdAt: "desc" } });
  res.json({ ...c, messages, orderRequests: orders });
});

chatbotRouter.post("/conversations/:id/reply", async (req, res) => {
  const { text, release } = z.object({ text: z.string().trim().min(1).max(2000), release: z.boolean().optional() }).parse(req.body);
  const c = await loadConversation(req);
  const config = await getOrCreateConfig(c.businessId);
  const r = await sendToCustomer(config, c, text, "staff");
  // A human reply keeps the bot quiet unless released
  await prisma.chatConversation.update({ where: { id: c.id }, data: { handoff: !release } });
  res.status(201).json({ delivered: r.sent, error: r.error ?? null, handoff: !release });
});

chatbotRouter.post("/conversations/:id/release", async (req, res) => {
  const c = await loadConversation(req);
  res.json(await prisma.chatConversation.update({ where: { id: c.id }, data: { handoff: false } }));
});

// ---------------- Owner: order requests from chat ----------------
export const orderRequestsRouter = Router();

orderRequestsRouter.get("/", async (req, res) => {
  const q = pageQuery.extend({ status: z.enum(["PENDING", "CONFIRMED", "REJECTED"]).optional() }).parse(req.query);
  const where: Prisma.OrderRequestWhereInput = { businessId: bid(req) };
  if (q.status) where.status = q.status;
  const [items, total] = await Promise.all([
    prisma.orderRequest.findMany({ where, orderBy: { createdAt: "desc" }, ...paging(q) }),
    prisma.orderRequest.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

orderRequestsRouter.get("/:id", async (req, res) => {
  const o = await prisma.orderRequest.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!o) throw notFound("Order request");
  res.json(o);
});

const confirmSchema = z.object({
  items: z.array(z.object({ productId: z.string(), quantity: z.union([z.number(), z.string()]), unitPrice: zMoney().optional() })).min(1).optional(),
  customerId: z.string().optional(),
  paid: zMoney().optional(),
  paymentMethod: zPaymentMethod.optional(),
  discount: zMoney().optional(),
  note: z.string().max(500).optional(),
  notifyCustomer: z.boolean().default(true)
});

type ReqItem = { productId: string; quantity: number; unitPrice: number };

orderRequestsRouter.post("/:id/confirm", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = confirmSchema.parse(req.body);
  const businessId = bid(req);
  const o = await prisma.orderRequest.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!o) throw notFound("Order request");
  if (o.status !== "PENDING") throw badRequest(`This order request is already ${o.status.toLowerCase()}`);
  const items = data.items ?? (o.items as ReqItem[]).map((i) => ({ productId: i.productId, quantity: i.quantity, unitPrice: i.unitPrice }));
  const sale = await withTx(async (tx) => {
    let customerId = data.customerId ?? null;
    if (!customerId && o.phone) {
      const local = "0" + o.phone.slice(3);
      const found = await tx.customer.findFirst({ where: { businessId, OR: [{ phone: o.phone }, { phone: local }] } });
      customerId =
        found?.id ??
        (await tx.customer.create({ data: { businessId, name: o.customerName ?? `Customer ${local}`, phone: local, address: o.address } })).id;
    }
    const s = await createSale(tx, businessId, req.user!.id, {
      customerId,
      items: items.map((i) => ({ productId: i.productId, quantity: new Prisma.Decimal(i.quantity), unitPrice: i.unitPrice !== undefined ? new Prisma.Decimal(i.unitPrice) : undefined })),
      paid: data.paid,
      paymentMethod: data.paymentMethod,
      discount: data.discount,
      note: data.note ?? `Chat order (${o.source})`
    } as Parameters<typeof createSale>[3]);
    await tx.orderRequest.update({ where: { id: o.id }, data: { status: "CONFIRMED", saleId: s.id, decidedById: req.user!.id, decidedAt: new Date() } });
    await logActivity(tx, req, "confirm", "order_request", o.id, { invoiceNo: s.invoiceNo });
    return s;
  });
  let notified = false;
  if (data.notifyCustomer && o.conversationId) {
    const conv = await prisma.chatConversation.findUnique({ where: { id: o.conversationId } });
    if (conv) {
      const config = await getOrCreateConfig(businessId);
      const r = await sendToCustomer(config, conv, `আপনার অর্ডার নিশ্চিত হয়েছে ✅ ইনভয়েস ${sale.invoiceNo}, মোট ৳${sale.total}. / Your order is confirmed: invoice ${sale.invoiceNo}, total ৳${sale.total}.`, "staff");
      notified = r.sent;
    }
  }
  res.status(201).json({ orderRequestId: o.id, status: "CONFIRMED", sale, notified });
});

orderRequestsRouter.post("/:id/reject", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const { reason, notifyCustomer } = z.object({ reason: z.string().trim().max(300).optional(), notifyCustomer: z.boolean().default(true) }).parse(req.body);
  const businessId = bid(req);
  const o = await prisma.orderRequest.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!o) throw notFound("Order request");
  if (o.status !== "PENDING") throw badRequest(`This order request is already ${o.status.toLowerCase()}`);
  const updated = await prisma.orderRequest.update({ where: { id: o.id }, data: { status: "REJECTED", note: reason ?? null, decidedById: req.user!.id, decidedAt: new Date() } });
  if (notifyCustomer && o.conversationId) {
    const conv = await prisma.chatConversation.findUnique({ where: { id: o.conversationId } });
    if (conv) await sendToCustomer(await getOrCreateConfig(businessId), conv, `দুঃখিত, এই অর্ডারটি এখন নেওয়া যাচ্ছে না।${reason ? ` (${reason})` : ""} / Sorry, we can't take this order now.`, "staff");
  }
  res.json(updated);
});

// ---------------- Public: website chat widget ----------------
export const publicChatRouter = Router();

async function configByKey(key: string) {
  const c = await prisma.chatbotConfig.findUnique({ where: { channelKey: key } });
  if (!c) throw notFound("Chat");
  return c;
}

publicChatRouter.get("/chat/:key", async (req, res) => {
  const c = await configByKey(String(req.params.key));
  const b = await prisma.business.findUniqueOrThrow({ where: { id: c.businessId }, select: { name: true, suspended: true } });
  res.json({ shop: b.name, enabled: c.enabled && !b.suspended, greeting: c.greeting });
});

const webChatSchema = z.object({
  sessionId: z.string().trim().min(8).max(100),
  message: z.string().trim().min(1).max(1000),
  name: z.string().trim().max(80).optional(),
  phone: z.string().trim().max(30).optional()
});

publicChatRouter.post("/chat/:key", async (req, res) => {
  const data = webChatSchema.parse(req.body);
  const c = await configByKey(String(req.params.key));
  const b = await prisma.business.findUniqueOrThrow({ where: { id: c.businessId }, select: { suspended: true } });
  if (b.suspended) throw new HttpError(403, "This shop's chat is not available");
  const r = await handleIncoming(c, "WEB", data.sessionId, data.message, { name: data.name, phone: data.phone });
  res.json({ reply: r.reply, intent: r.intent, handoff: r.conversation.handoff });
});

/** The widget polls this to receive replies typed by the shop. */
publicChatRouter.get("/chat/:key/messages", async (req, res) => {
  const { sessionId, after } = z.object({ sessionId: z.string().min(8).max(100), after: z.coerce.date().optional() }).parse(req.query);
  const c = await configByKey(String(req.params.key));
  const conv = await prisma.chatConversation.findUnique({ where: { businessId_channel_externalId: { businessId: c.businessId, channel: "WEB", externalId: sessionId } } });
  if (!conv) return res.json({ messages: [] });
  const messages = await prisma.chatMessage.findMany({
    where: { conversationId: conv.id, ...(after ? { createdAt: { gt: after } } : {}) },
    orderBy: { createdAt: "asc" },
    take: 200,
    select: { direction: true, sender: true, text: true, createdAt: true }
  });
  res.json({ handoff: conv.handoff, messages });
});

// ---------------- Webhooks: Messenger, WhatsApp, couriers ----------------
export const webhooksRouter = Router();

function verifyMeta(req: Request) {
  const secret = process.env.META_APP_SECRET;
  if (!secret) return true;
  const sig = req.header("x-hub-signature-256") ?? "";
  const raw = (req as unknown as { rawBody?: Buffer }).rawBody ?? Buffer.from("");
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

for (const channel of ["messenger", "whatsapp"] as const) {
  // Meta's subscription check: echo hub.challenge when the verify token matches
  webhooksRouter.get(`/${channel}/:key`, async (req, res) => {
    const c = await prisma.chatbotConfig.findUnique({ where: { channelKey: String(req.params.key) } });
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    if (c && mode === "subscribe" && typeof token === "string" && token === c.verifyToken) {
      return res.type("text/plain").send(String(req.query["hub.challenge"] ?? ""));
    }
    res.status(403).json({ error: "Verification failed" });
  });
}

webhooksRouter.post("/messenger/:key", async (req, res) => {
  if (!verifyMeta(req)) throw new HttpError(401, "Invalid signature");
  const c = await prisma.chatbotConfig.findUnique({ where: { channelKey: String(req.params.key) } });
  if (!c) throw notFound("Chat");
  let handled = 0;
  for (const entry of req.body?.entry ?? []) {
    for (const ev of entry?.messaging ?? []) {
      const text = ev?.message?.text;
      const sender = ev?.sender?.id;
      if (!text || !sender || ev.message.is_echo) continue;
      await handleIncoming(c, "MESSENGER", String(sender), String(text));
      handled++;
    }
  }
  res.json({ received: true, handled });
});

webhooksRouter.post("/whatsapp/:key", async (req, res) => {
  if (!verifyMeta(req)) throw new HttpError(401, "Invalid signature");
  const c = await prisma.chatbotConfig.findUnique({ where: { channelKey: String(req.params.key) } });
  if (!c) throw notFound("Chat");
  let handled = 0;
  for (const entry of req.body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      const value = change?.value ?? {};
      for (const m of value.messages ?? []) {
        if (m?.type !== "text" || !m.text?.body || !m.from) continue;
        const contact = (value.contacts ?? []).find((x: { wa_id?: string }) => x.wa_id === m.from);
        await handleIncoming(c, "WHATSAPP", String(m.from), String(m.text.body), { name: contact?.profile?.name ?? null });
        handled++;
      }
    }
  }
  res.json({ received: true, handled });
});

webhooksRouter.post("/courier/:provider", async (req, res) => {
  const secret = process.env.COURIER_WEBHOOK_SECRET;
  if (!secret) throw new HttpError(503, "Courier webhooks are disabled: COURIER_WEBHOOK_SECRET is not configured");
  const given = (req.header("authorization") ?? "").replace(/^Bearer\s+/i, "") || req.header("x-webhook-secret") || "";
  if (given.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret))) throw new HttpError(401, "Invalid webhook secret");
  const b = req.body ?? {};
  const consignmentId = String(b.consignment_id ?? b.consignmentId ?? b.consignment?.consignment_id ?? "");
  const status = String(b.status ?? b.order_status ?? b.delivery_status ?? b.event ?? "");
  if (!consignmentId || !status) throw badRequest("consignment_id and status are required");
  const s = await applyCourierUpdate(String(req.params.provider), consignmentId, status);
  res.json({ received: true, matched: !!s, status: s?.status ?? null });
});
