// Customer-facing chatbot for Messenger / WhatsApp / website. Answers stock and price questions from
// live data, takes order requests for the owner to confirm, and hands off to a human on request.
import crypto from "node:crypto";
import type { ChatChannel, ChatConversation, ChatbotConfig } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError } from "../lib/errors";
import { aiAvailable, aiCreate, aiModels, consumeAiQuota, textOf } from "../lib/ai";
import { assertWithinLimit } from "./plans";
import { extractPhone, findItems, isBangla } from "./textOrder";
import { normalizeBdPhone } from "../lib/sms";
import { emitEvent } from "./webhooks";

export function newChannelKey() {
  return crypto.randomBytes(12).toString("base64url");
}

export async function getOrCreateConfig(businessId: string) {
  const existing = await prisma.chatbotConfig.findUnique({ where: { businessId } });
  if (existing) return existing;
  return prisma.chatbotConfig.upsert({
    where: { businessId },
    create: { businessId, channelKey: newChannelKey(), verifyToken: crypto.randomBytes(16).toString("hex") },
    update: {}
  });
}

// ---------------- Outbound channel delivery ----------------
export type ChannelSender = (config: ChatbotConfig, conv: Pick<ChatConversation, "channel" | "externalId">, text: string) => Promise<{ sent: boolean; error?: string }>;

const GRAPH = "https://graph.facebook.com/v21.0";

const defaultSender: ChannelSender = async (config, conv, text) => {
  try {
    if (conv.channel === "MESSENGER" && config.messengerPageToken) {
      const r = await fetch(`${GRAPH}/me/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.messengerPageToken}` },
        body: JSON.stringify({ recipient: { id: conv.externalId }, messaging_type: "RESPONSE", message: { text } }),
        signal: AbortSignal.timeout(15000)
      });
      return r.ok ? { sent: true } : { sent: false, error: `Messenger ${r.status}` };
    }
    if (conv.channel === "WHATSAPP" && config.whatsappToken && config.whatsappPhoneNumberId) {
      const r = await fetch(`${GRAPH}/${config.whatsappPhoneNumberId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.whatsappToken}` },
        body: JSON.stringify({ messaging_product: "whatsapp", to: conv.externalId, type: "text", text: { body: text } }),
        signal: AbortSignal.timeout(15000)
      });
      return r.ok ? { sent: true } : { sent: false, error: `WhatsApp ${r.status}` };
    }
  } catch {
    return { sent: false, error: "network" };
  }
  // WEB conversations are read by polling; channels without a token run in log mode
  return { sent: conv.channel === "WEB" };
};

let sender: ChannelSender = defaultSender;
export function setChannelSender(s: ChannelSender | null) {
  sender = s ?? defaultSender;
}

export async function sendToCustomer(config: ChatbotConfig, conv: ChatConversation, text: string, by: "bot" | "staff") {
  await prisma.chatMessage.create({ data: { conversationId: conv.id, direction: "OUT", sender: by, text } });
  await prisma.chatConversation.update({ where: { id: conv.id }, data: { lastMessageAt: new Date() } });
  return sender(config, conv, text);
}

// ---------------- Intents ----------------
const HANDOFF = /মানুষ|এজেন্ট|প্রতিনিধি|কথা বলতে|ফোন দিন|কল দিন|human|agent|representative|call me|talk to (someone|a person)/i;
const ORDER = /অর্ডার|order|কিনতে চাই|নিতে চাই|নিব|নেব|নিবো|লাগবে|পাঠান|পাঠিয়ে দিন|buy|কিনব|কিনবো|confirm/i;
const GREETING = /^(hi|hello|hey|salam|assalamu|আসসালামু|সালাম|হ্যালো|হাই|নমস্কার)/i;
const PRICE_STOCK = /দাম|মূল্য|কত|আছে|স্টক|পাওয়া যাবে|price|stock|available|cost|how much/i;

function t(bn: boolean, b: string, e: string) {
  return bn ? b : e;
}

async function publicProducts(businessId: string) {
  return prisma.product.findMany({ where: { businessId, active: true }, select: { id: true, name: true, unit: true, salePrice: true, stock: true, sku: true, barcode: true } });
}

function stockText(bn: boolean, stock: number) {
  if (stock <= 0) return t(bn, "এখন স্টকে নেই", "out of stock");
  if (stock <= 5) return t(bn, `মাত্র ${stock}টি বাকি`, `only ${stock} left`);
  return t(bn, "স্টকে আছে", "in stock");
}

async function aiFallback(businessId: string, shop: string, bn: boolean, text: string, products: Awaited<ReturnType<typeof publicProducts>>) {
  if (!aiAvailable()) return null;
  try {
    await consumeAiQuota(businessId);
  } catch (e) {
    if (e instanceof HttpError && e.status === 429) return null;
    throw e;
  }
  const catalogue = products
    .slice(0, 80)
    .map((p) => `- ${p.name}: ৳${p.salePrice} per ${p.unit}, ${Number(p.stock) > 0 ? "in stock" : "out of stock"}`)
    .join("\n");
  const r = await aiCreate({
    model: aiModels.fast(),
    max_tokens: 1000,
    output_config: { effort: "low" },
    system: [
      `You answer customers of the shop "${shop}" in Bangladesh on chat. Reply in ${bn ? "Bangla" : "the customer's language"}, in at most 3 short sentences.`,
      "Only use the product list below for prices and availability. Never invent products, prices, discounts, delivery times or policies; if unsure, say a shop representative will reply.",
      "To order, the customer should write the product name and quantity. To reach a person they can write 'মানুষ' / 'human'.",
      `Products:\n${catalogue || "(none listed)"}`
    ].join("\n"),
    messages: [{ role: "user", content: text.slice(0, 1000) }]
  });
  if (r.stop_reason === "refusal") return null;
  return textOf(r).trim() || null;
}

export interface IncomingMeta {
  name?: string | null;
  phone?: string | null;
}

/** Stores the message, decides the reply (or none when a human has taken over) and delivers it. */
export async function handleIncoming(config: ChatbotConfig, channel: ChatChannel, externalId: string, text: string, meta: IncomingMeta = {}) {
  const businessId = config.businessId;
  const phoneFromChannel = channel === "WHATSAPP" ? normalizeBdPhone(externalId) : normalizeBdPhone(meta.phone);
  const conv = await prisma.chatConversation.upsert({
    where: { businessId_channel_externalId: { businessId, channel, externalId } },
    create: { businessId, channel, externalId, customerName: meta.name ?? null, phone: phoneFromChannel },
    update: { lastMessageAt: new Date(), ...(meta.name ? { customerName: meta.name } : {}), ...(phoneFromChannel ? { phone: phoneFromChannel } : {}) }
  });
  await prisma.chatMessage.create({ data: { conversationId: conv.id, direction: "IN", sender: "customer", text: text.slice(0, 4000) } });

  if (!config.enabled || conv.handoff) return { conversation: conv, reply: null, intent: conv.handoff ? "human" : "disabled" };
  try {
    await assertWithinLimit(prisma, businessId, "chatMessagesPerMonth", 0);
  } catch {
    await prisma.chatConversation.update({ where: { id: conv.id }, data: { handoff: true } });
    return { conversation: conv, reply: null, intent: "limit" };
  }

  const { reply, intent } = await decide(config, conv, text);
  if (reply) await sendToCustomer(config, conv, reply, "bot");
  return { conversation: await prisma.chatConversation.findUniqueOrThrow({ where: { id: conv.id } }), reply, intent };
}

async function decide(config: ChatbotConfig, conv: ChatConversation, text: string): Promise<{ reply: string | null; intent: string }> {
  const businessId = config.businessId;
  const bn = isBangla(text) || !/[a-z]/i.test(text);
  const business = await prisma.business.findUniqueOrThrow({ where: { id: businessId }, select: { name: true, phone: true } });

  if (HANDOFF.test(text)) {
    await prisma.chatConversation.update({ where: { id: conv.id }, data: { handoff: true } });
    await prisma.alert.create({
      data: { businessId, type: "CHAT_HANDOFF", severity: "INFO", entity: "chat", entityId: conv.id, message: `${conv.customerName ?? "A customer"} (${conv.channel}) wants to talk to a person: "${text.slice(0, 120)}"` }
    });
    return { intent: "handoff", reply: t(bn, "ঠিক আছে, দোকানের একজন প্রতিনিধি শীঘ্রই আপনার সাথে কথা বলবেন। 🙏", "Sure, a person from the shop will reply to you shortly.") };
  }

  const products = await publicProducts(businessId);
  const items = findItems(text, products);

  // A pending order of this conversation still needs contact details
  const pending = await prisma.orderRequest.findFirst({ where: { conversationId: conv.id, status: "PENDING" }, orderBy: { createdAt: "desc" } });
  if (pending && (!pending.phone || !pending.address) && !items.length) {
    const phone = normalizeBdPhone(extractPhone(text)) ?? pending.phone ?? conv.phone;
    const rest = text.replace(/(?:\+?88)?0?1[3-9][\d০-৯\s-]{8,12}/g, "").trim();
    const address = pending.address ?? (rest.length >= 5 ? rest.slice(0, 500) : null);
    await prisma.orderRequest.update({ where: { id: pending.id }, data: { phone, address } });
    if (phone && phone !== conv.phone) await prisma.chatConversation.update({ where: { id: conv.id }, data: { phone } });
    if (!phone || !address) {
      return { intent: "order_details", reply: t(bn, `অনুগ্রহ করে আপনার ${!phone ? "মোবাইল নম্বর" : ""}${!phone && !address ? " ও " : ""}${!address ? "পূর্ণ ঠিকানা" : ""} লিখুন।`, `Please send your ${!phone ? "mobile number" : ""}${!phone && !address ? " and " : ""}${!address ? "full address" : ""}.`) };
    }
    return { intent: "order_details", reply: t(bn, "ধন্যবাদ! আপনার অর্ডার অনুরোধ দোকানে পাঠানো হয়েছে। দোকান নিশ্চিত করলে আপনাকে জানানো হবে।", "Thank you! Your order request was sent to the shop. We will let you know once it is confirmed.") };
  }

  if (items.length && ORDER.test(text)) {
    const lines = items.map((i) => ({ productId: i.product.id, name: i.product.name, unit: i.product.unit, quantity: i.quantity, unitPrice: Number(i.product.salePrice), inStock: Number(i.product.stock) >= i.quantity }));
    const total = lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0);
    const phone = normalizeBdPhone(extractPhone(text)) ?? conv.phone;
    const order = await prisma.orderRequest.create({
      data: { businessId, conversationId: conv.id, source: conv.channel, customerName: conv.customerName, phone, items: lines, estimatedTotal: total.toFixed(2) }
    });
    await emitEvent(prisma, businessId, "order_request.created", { id: order.id, source: order.source, customerName: order.customerName, phone: order.phone, items: lines, estimatedTotal: order.estimatedTotal });
    await prisma.alert.create({
      data: { businessId, type: "ORDER_REQUEST", severity: "INFO", entity: "order_request", entityId: order.id, message: `New ${conv.channel.toLowerCase()} order request: ${lines.map((l) => `${l.quantity} ${l.unit ?? ""} ${l.name}`).join(", ")} (≈৳${total.toFixed(2)})` }
    });
    const list = lines.map((l) => `${l.name} × ${l.quantity} = ৳${(l.quantity * l.unitPrice).toFixed(2)}${l.inStock ? "" : t(bn, " (স্টক কম)", " (low stock)")}`).join("\n");
    const ask = phone ? t(bn, "আপনার পূর্ণ ঠিকানা লিখুন।", "Please send your full address.") : t(bn, "আপনার মোবাইল নম্বর ও পূর্ণ ঠিকানা লিখুন।", "Please send your mobile number and full address.");
    return { intent: "order", reply: t(bn, `অর্ডার অনুরোধ:\n${list}\nমোট প্রায় ৳${total.toFixed(2)} (ডেলিভারি চার্জ আলাদা)। ${ask}`, `Order request:\n${list}\nTotal about ৳${total.toFixed(2)} (delivery extra). ${ask}`) };
  }

  if (items.length) {
    const lines = items.map((i) => `${i.product.name}: ৳${i.product.salePrice}/${i.product.unit} — ${stockText(bn, Number(i.product.stock))}`).join("\n");
    return { intent: "product", reply: `${lines}\n${t(bn, "অর্ডার করতে পণ্যের নাম ও পরিমাণ লিখে 'অর্ডার' লিখুন।", "To order, write the product, quantity and 'order'.")}` };
  }

  if (GREETING.test(text.trim())) {
    return {
      intent: "greeting",
      reply:
        config.greeting ??
        t(bn, `আসসালামু আলাইকুম! ${business.name}-এ স্বাগতম। পণ্যের নাম লিখলে দাম ও স্টক জানাব, আর অর্ডারও নিতে পারি।`, `Hello! Welcome to ${business.name}. Write a product name to see its price and stock, or place an order.`)
    };
  }

  const ai = await aiFallback(businessId, business.name, bn, text, products);
  if (ai) return { intent: "ai", reply: ai };
  if (PRICE_STOCK.test(text) || ORDER.test(text)) {
    return { intent: "unknown_product", reply: t(bn, "দুঃখিত, এই নামে কোনো পণ্য খুঁজে পাইনি। পণ্যের নামটি আরেকভাবে লিখে দেখুন, অথবা 'মানুষ' লিখে প্রতিনিধির সাথে কথা বলুন।", "Sorry, I couldn't find that product. Try another name, or write 'human' to talk to a person.") };
  }
  return { intent: "unknown", reply: t(bn, "দুঃখিত, বুঝতে পারিনি। পণ্যের নাম লিখুন, অথবা 'মানুষ' লিখে প্রতিনিধির সাথে কথা বলুন।", "Sorry, I didn't understand. Write a product name, or 'human' to talk to a person.") };
}
