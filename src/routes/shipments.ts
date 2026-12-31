import { Router } from "express";
import { z } from "zod";
import type { Prisma, Shipment } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError, badRequest, notFound } from "../lib/errors";
import { bid, blockDemo, requireRole } from "../middleware/auth";
import { logActivity } from "../lib/activity";
import { withTx } from "../lib/tx";
import { pageQuery, paging, zMoney, zOptText } from "../lib/validate";
import { normalizeBdPhone } from "../lib/sms";
import { PROVIDERS, adapterFor, isProvider, mapStatus, type ProviderId } from "../services/courier";
import { assertWithinLimit } from "../services/plans";

async function credentialsOf(businessId: string, provider: ProviderId) {
  const acc = await prisma.courierAccount.findUnique({ where: { businessId_provider: { businessId, provider } } });
  return (acc?.credentials as Record<string, string> | undefined) ?? null;
}

// ---------------- Courier accounts ----------------
export const couriersRouter = Router();

couriersRouter.get("/", async (req, res) => {
  const businessId = bid(req);
  const accounts = await prisma.courierAccount.findMany({ where: { businessId }, select: { provider: true, credentials: true, updatedAt: true } });
  res.json(
    (Object.keys(PROVIDERS) as ProviderId[]).map((id) => {
      const acc = accounts.find((a) => a.provider === id);
      const creds = (acc?.credentials ?? {}) as Record<string, string>;
      const configured = PROVIDERS[id].credentialFields.every((f) => creds[f]);
      return { id, name: PROVIDERS[id].name, mode: configured ? "live" : "mock", credentialFields: PROVIDERS[id].credentialFields, updatedAt: acc?.updatedAt ?? null };
    })
  );
});

couriersRouter.put("/:provider", requireRole("OWNER"), blockDemo, async (req, res) => {
  const provider = String(req.params.provider);
  if (!isProvider(provider)) throw notFound("Courier");
  const fields = [...PROVIDERS[provider].credentialFields, ...PROVIDERS[provider].optionalFields];
  const schema = z.object(Object.fromEntries(fields.map((f) => [f, z.string().trim().min(1).max(500).optional()])));
  const data = schema.parse(req.body) as Record<string, string | undefined>;
  const businessId = bid(req);
  const missing = PROVIDERS[provider].credentialFields.filter((f) => !data[f]);
  if (missing.length) throw badRequest(`Missing: ${missing.join(", ")}`);
  if (data.baseUrl && !/^https:\/\//.test(data.baseUrl)) throw badRequest("baseUrl must be https");
  await prisma.courierAccount.upsert({
    where: { businessId_provider: { businessId, provider } },
    create: { businessId, provider, credentials: data },
    update: { credentials: data }
  });
  // Credentials are never echoed back
  res.json({ id: provider, name: PROVIDERS[provider].name, mode: "live" });
});

couriersRouter.delete("/:provider", requireRole("OWNER"), async (req, res) => {
  await prisma.courierAccount.deleteMany({ where: { businessId: bid(req), provider: String(req.params.provider) } });
  res.status(204).end();
});

// ---------------- Shipments ----------------
export const shipmentsRouter = Router();

const createSchema = z.object({
  provider: z.string(),
  saleId: z.string().optional(),
  recipientName: z.string().trim().min(1).max(120).optional(),
  recipientPhone: z.string().trim().min(6).max(30).optional(),
  recipientAddress: z.string().trim().min(5).max(500),
  codAmount: zMoney().optional(),
  note: zOptText(300)
});

type Event = { at: string; status: string; providerStatus: string | null; note?: string };

function withEvent(s: Pick<Shipment, "events">, e: Omit<Event, "at">) {
  return [...((s.events as Event[]) ?? []), { at: new Date().toISOString(), ...e }];
}

const include = { sale: { select: { id: true, invoiceNo: true, total: true, due: true } } } satisfies Prisma.ShipmentInclude;

shipmentsRouter.get("/", async (req, res) => {
  const q = pageQuery
    .extend({ status: z.enum(["PENDING", "PICKED_UP", "IN_TRANSIT", "DELIVERED", "RETURNED", "CANCELLED"]).optional(), provider: z.string().optional(), saleId: z.string().optional() })
    .parse(req.query);
  const where: Prisma.ShipmentWhereInput = { businessId: bid(req) };
  if (q.status) where.status = q.status;
  if (q.provider) where.provider = q.provider;
  if (q.saleId) where.saleId = q.saleId;
  const [items, total] = await Promise.all([
    prisma.shipment.findMany({ where, orderBy: { createdAt: "desc" }, include, ...paging(q) }),
    prisma.shipment.count({ where })
  ]);
  res.json({ items, total, page: q.page, pageSize: q.pageSize });
});

shipmentsRouter.get("/:id", async (req, res) => {
  const s = await prisma.shipment.findFirst({ where: { id: String(req.params.id), businessId: bid(req) }, include });
  if (!s) throw notFound("Shipment");
  res.json(s);
});

shipmentsRouter.post("/", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const data = createSchema.parse(req.body);
  if (!isProvider(data.provider)) throw badRequest(`Unknown courier "${data.provider}" (steadfast | pathao)`);
  const provider = data.provider;
  const businessId = bid(req);
  await assertWithinLimit(prisma, businessId, "shipmentsPerMonth");
  let sale = null;
  if (data.saleId) {
    sale = await prisma.sale.findFirst({ where: { id: data.saleId, businessId }, include: { customer: true, items: true } });
    if (!sale) throw notFound("Sale");
    const active = await prisma.shipment.findFirst({ where: { saleId: sale.id, status: { notIn: ["CANCELLED", "RETURNED"] } } });
    if (active) throw new HttpError(409, "This sale already has an active shipment", { shipmentId: active.id });
  }
  const recipientName = data.recipientName ?? sale?.customer?.name;
  const rawPhone = data.recipientPhone ?? sale?.customer?.phone;
  if (!recipientName) throw badRequest("recipientName is required (or a sale with a customer)");
  const phone = normalizeBdPhone(rawPhone);
  if (!phone) throw badRequest("A valid Bangladeshi mobile number is required");
  const codAmount = data.codAmount ?? sale?.due ?? null;
  const adapter = adapterFor(provider, await credentialsOf(businessId, provider));
  const orderRef = sale?.invoiceNo ?? `SHP-${Date.now().toString(36).toUpperCase()}`;
  const r = await adapter.create({
    orderRef,
    recipientName,
    recipientPhone: "0" + phone.slice(3),
    recipientAddress: data.recipientAddress,
    codAmount: codAmount ? Number(codAmount) : 0,
    note: data.note,
    itemQuantity: sale ? sale.items.reduce((s, i) => s + Math.ceil(Number(i.quantity)), 0) : 1
  });
  const status = mapStatus(r.providerStatus);
  const s = await withTx(async (tx) => {
    const created = await tx.shipment.create({
      data: {
        businessId,
        saleId: sale?.id ?? null,
        provider,
        mock: adapter.mock,
        consignmentId: r.consignmentId,
        trackingCode: r.trackingCode,
        providerStatus: r.providerStatus,
        status,
        recipientName,
        recipientPhone: phone,
        recipientAddress: data.recipientAddress,
        codAmount: codAmount ?? 0,
        charge: r.charge ?? null,
        note: data.note ?? null,
        userId: req.user!.id,
        events: [{ at: new Date().toISOString(), status, providerStatus: r.providerStatus, note: "Consignment created" }]
      },
      include
    });
    await logActivity(tx, req, "create", "shipment", created.id, { provider, consignmentId: r.consignmentId, mock: adapter.mock });
    return created;
  });
  res.status(201).json(s);
});

shipmentsRouter.post("/:id/refresh", async (req, res) => {
  const businessId = bid(req);
  const s = await prisma.shipment.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!s) throw notFound("Shipment");
  if (["DELIVERED", "CANCELLED", "RETURNED"].includes(s.status) || !s.consignmentId || !isProvider(s.provider)) {
    return res.json(await prisma.shipment.findUniqueOrThrow({ where: { id: s.id }, include }));
  }
  const adapter = s.mock ? adapterFor(s.provider, null) : adapterFor(s.provider, await credentialsOf(businessId, s.provider));
  const r = await adapter.status(s.consignmentId, { providerStatus: s.providerStatus });
  const status = mapStatus(r.providerStatus);
  const updated = await prisma.shipment.update({
    where: { id: s.id },
    data: r.providerStatus === s.providerStatus ? {} : { providerStatus: r.providerStatus, status, events: withEvent(s, { status, providerStatus: r.providerStatus }) },
    include
  });
  res.json(updated);
});

shipmentsRouter.post("/:id/cancel", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const s = await prisma.shipment.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!s) throw notFound("Shipment");
  if (s.status !== "PENDING") throw badRequest("Only shipments that are not picked up yet can be cancelled");
  const updated = await prisma.shipment.update({
    where: { id: s.id },
    data: {
      status: "CANCELLED",
      events: withEvent(s, { status: "CANCELLED", providerStatus: s.providerStatus, note: s.mock ? "Cancelled" : "Cancelled here; also cancel it in the courier's merchant panel" })
    },
    include
  });
  res.json(updated);
});

/** Applies a status pushed by a courier webhook. Consignment ids are unique per provider. */
export async function applyCourierUpdate(provider: string, consignmentId: string, providerStatus: string) {
  const s = await prisma.shipment.findFirst({ where: { provider, consignmentId } });
  if (!s) return null;
  if (s.providerStatus === providerStatus) return s;
  const status = mapStatus(providerStatus);
  return prisma.shipment.update({ where: { id: s.id }, data: { providerStatus, status, events: withEvent(s, { status, providerStatus, note: "webhook" }) } });
}
