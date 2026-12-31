// Pharmacy edition: search by generic name, alternative brands, prescriptions and an expiry dashboard.
// Turned on with businessType = PHARMACY (settings, or at registration). Available on every plan.
import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError, badRequest, notFound } from "../lib/errors";
import { bid } from "../middleware/auth";
import { logActivity } from "../lib/activity";
import { pageQuery, paging, zDate, zId, zOptText } from "../lib/validate";
import { dec, money } from "../lib/decimal";
import { addDays, startOfBdDay } from "../lib/time";

export const pharmacyRouter = Router();

async function requirePharmacy(req: Request, _res: Response, next: NextFunction) {
  try {
    const b = await prisma.business.findUniqueOrThrow({ where: { id: bid(req) }, select: { businessType: true } });
    if (b.businessType !== "PHARMACY") return next(new HttpError(400, "Pharmacy features are off. Set businessType to PHARMACY in settings."));
    next();
  } catch (e) {
    next(e);
  }
}
pharmacyRouter.use(requirePharmacy);

/** "Paracetamol 500 mg" and "paracetamol  500MG" are the same */
export const normGeneric = (s: string | null | undefined) => (s ?? "").toLowerCase().replace(/\s+/g, " ").replace(/(\d)\s+(mg|mcg|g|ml|%|iu)\b/g, "$1$2").trim();

const medSelect = {
  id: true,
  name: true,
  sku: true,
  barcode: true,
  unit: true,
  salePrice: true,
  stock: true,
  genericName: true,
  strength: true,
  dosageForm: true,
  manufacturer: true,
  rxRequired: true,
  active: true
} as const;

// Brand or generic search, grouped by generic
pharmacyRouter.get("/search", async (req, res) => {
  const { q, inStock } = z.object({ q: z.string().trim().min(1).max(100), inStock: z.enum(["true", "false"]).optional() }).parse(req.query);
  const meds = await prisma.product.findMany({
    where: {
      businessId: bid(req),
      active: true,
      OR: [{ name: { contains: q, mode: "insensitive" } }, { genericName: { contains: q, mode: "insensitive" } }, { barcode: q }, { sku: q }],
      ...(inStock === "true" ? { stock: { gt: 0 } } : {})
    },
    select: medSelect,
    orderBy: { name: "asc" },
    take: 100
  });
  const groups = new Map<string, { genericName: string | null; products: typeof meds }>();
  for (const m of meds) {
    const key = normGeneric(m.genericName) || `brand:${m.id}`;
    if (!groups.has(key)) groups.set(key, { genericName: m.genericName, products: [] });
    groups.get(key)!.products.push(m);
  }
  res.json({ q, count: meds.length, groups: [...groups.values()] });
});

// Same generic (and strength/form) from other brands: for when a brand is out of stock or cheaper is asked
pharmacyRouter.get("/alternatives/:productId", async (req, res) => {
  const businessId = bid(req);
  const p = await prisma.product.findFirst({ where: { id: String(req.params.productId), businessId }, select: medSelect });
  if (!p) throw notFound("Product");
  if (!p.genericName) throw badRequest("Add the generic name to this product to find alternatives");
  const same = await prisma.product.findMany({
    where: { businessId, active: true, id: { not: p.id }, genericName: { equals: p.genericName.trim(), mode: "insensitive" } },
    select: medSelect
  });
  // Also catch spacing/case differences in the generic name
  const loose = await prisma.product.findMany({
    where: { businessId, active: true, id: { notIn: [p.id, ...same.map((s) => s.id)] }, genericName: { contains: p.genericName.trim().split(/\s+/)[0], mode: "insensitive" } },
    select: medSelect,
    take: 200
  });
  const g = normGeneric(p.genericName);
  const all = [...same, ...loose.filter((x) => normGeneric(x.genericName) === g)];
  const sameStrength = (x: { strength: string | null; dosageForm: string | null }) =>
    normGeneric(x.strength) === normGeneric(p.strength) && (!p.dosageForm || !x.dosageForm || normGeneric(x.dosageForm) === normGeneric(p.dosageForm));
  const rank = (a: (typeof all)[0], b: (typeof all)[0]) => Number(b.stock.greaterThan(0)) - Number(a.stock.greaterThan(0)) || a.salePrice.comparedTo(b.salePrice);
  const exact = all.filter(sameStrength).sort(rank);
  const otherStrengths = all.filter((x) => !sameStrength(x)).sort(rank);
  res.json({
    product: p,
    alternatives: exact.map((x) => ({ ...x, priceDifference: money(x.salePrice.sub(p.salePrice)), inStock: x.stock.greaterThan(0) })),
    otherStrengths: otherStrengths.map((x) => ({ ...x, inStock: x.stock.greaterThan(0) })),
    note: "Suggest a substitute only as allowed by the prescriber and local rules."
  });
});

// ---------------- Prescriptions ----------------
const MAX_IMAGE = 1_500_000;
const rxSchema = z.object({
  customerId: zId.optional().nullable(),
  patientName: z.string().trim().min(1).max(120),
  patientAge: z.number().int().min(0).max(130).optional().nullable(),
  doctorName: zOptText(120),
  doctorRegNo: zOptText(60),
  issuedAt: zDate.optional().nullable(),
  notes: zOptText(1000),
  // Photo of the prescription: data URL or base64 (JPEG/PNG/WebP, up to about 1.5 MB)
  image: z.string().max(2_100_000).optional().nullable()
});

function parseImage(raw: string) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/s.exec(raw);
  const buf = Buffer.from(m ? m[2] : raw, "base64");
  if (!buf.length) throw badRequest("The image could not be read");
  if (buf.length > MAX_IMAGE) throw badRequest("The image is larger than 1.5 MB; send a smaller photo");
  const type =
    m?.[1] ?? (buf[0] === 0xff && buf[1] === 0xd8 ? "image/jpeg" : buf[0] === 0x89 && buf[1] === 0x50 ? "image/png" : buf.subarray(8, 12).toString() === "WEBP" ? "image/webp" : null);
  if (!type) throw badRequest("Use a JPEG, PNG or WebP image");
  return { image: buf, imageType: type };
}

const rxView = <T extends { image: Uint8Array | null }>(r: T) => {
  const { image, ...rest } = r;
  return { ...rest, hasImage: !!image };
};

pharmacyRouter.post("/prescriptions", async (req, res) => {
  const data = rxSchema.parse(req.body);
  const businessId = bid(req);
  if (data.customerId && !(await prisma.customer.findFirst({ where: { id: data.customerId, businessId } }))) throw badRequest("Customer not found");
  const img = data.image ? parseImage(data.image) : null;
  const rx = await prisma.prescription.create({
    data: {
      businessId,
      customerId: data.customerId ?? null,
      patientName: data.patientName,
      patientAge: data.patientAge ?? null,
      doctorName: data.doctorName ?? null,
      doctorRegNo: data.doctorRegNo ?? null,
      issuedAt: data.issuedAt ?? null,
      notes: data.notes ?? null,
      image: img?.image ?? null,
      imageType: img?.imageType ?? null,
      userId: req.user!.id
    }
  });
  await logActivity(prisma, req, "create", "prescription", rx.id, { patient: rx.patientName });
  res.status(201).json(rxView(rx));
});

pharmacyRouter.get("/prescriptions", async (req, res) => {
  const q = pageQuery.extend({ customerId: z.string().optional(), q: z.string().trim().max(100).optional() }).parse(req.query);
  const where: Prisma.PrescriptionWhereInput = { businessId: bid(req) };
  if (q.customerId) where.customerId = q.customerId;
  if (q.q) where.OR = [{ patientName: { contains: q.q, mode: "insensitive" } }, { doctorName: { contains: q.q, mode: "insensitive" } }];
  const [rows, total] = await Promise.all([
    prisma.prescription.findMany({ where, orderBy: { createdAt: "desc" }, omit: { image: true }, ...paging(q) }),
    prisma.prescription.count({ where })
  ]);
  const withImage = new Set((await prisma.prescription.findMany({ where: { id: { in: rows.map((r) => r.id) }, image: { not: null } }, select: { id: true } })).map((r) => r.id));
  res.json({ items: rows.map((r) => ({ ...r, hasImage: withImage.has(r.id) })), total, page: q.page, pageSize: q.pageSize });
});

pharmacyRouter.get("/prescriptions/:id", async (req, res) => {
  const businessId = bid(req);
  const rx = await prisma.prescription.findFirst({ where: { id: String(req.params.id), businessId } });
  if (!rx) throw notFound("Prescription");
  const sales = await prisma.sale.findMany({ where: { businessId, prescriptionId: rx.id }, select: { id: true, invoiceNo: true, date: true, total: true }, orderBy: { date: "desc" } });
  res.json({ ...rxView(rx), sales });
});

pharmacyRouter.get("/prescriptions/:id/image", async (req, res) => {
  const rx = await prisma.prescription.findFirst({ where: { id: String(req.params.id), businessId: bid(req) }, select: { image: true, imageType: true } });
  if (!rx?.image) throw notFound("Prescription image");
  res.setHeader("Content-Type", rx.imageType ?? "application/octet-stream");
  res.setHeader("Cache-Control", "private, max-age=300");
  res.send(Buffer.from(rx.image));
});

// ---------------- Dashboard ----------------
pharmacyRouter.get("/dashboard", async (req, res) => {
  const businessId = bid(req);
  const today = startOfBdDay();
  const batches = await prisma.productBatch.findMany({
    where: { businessId, quantity: { gt: 0 }, expiryDate: { not: null, lt: addDays(today, 91) } },
    include: { product: { select: { id: true, name: true, genericName: true, costPrice: true } } },
    orderBy: { expiryDate: "asc" }
  });
  const bucket = (days: number, fromDays: number) =>
    batches.filter((b) => b.expiryDate! >= addDays(today, fromDays) && b.expiryDate! < addDays(today, days));
  const value = (xs: typeof batches) => money(xs.reduce((s, b) => s.add(b.quantity.mul(b.unitCost ?? b.product.costPrice)), dec(0)));
  const view = (xs: typeof batches) =>
    xs.slice(0, 50).map((b) => ({ batchId: b.id, batchNo: b.batchNo, expiryDate: b.expiryDate, quantity: b.quantity, product: { id: b.product.id, name: b.product.name, genericName: b.product.genericName } }));
  const expired = batches.filter((b) => b.expiryDate! < today);
  const in30 = bucket(30, 0);
  const in60 = bucket(60, 30);
  const in90 = bucket(91, 60);
  const monthStart = addDays(today, -30);
  const [rxSales, rxCount, missingGeneric, topGenerics] = await Promise.all([
    prisma.sale.count({ where: { businessId, prescriptionId: { not: null }, date: { gte: monthStart } } }),
    prisma.prescription.count({ where: { businessId, createdAt: { gte: monthStart } } }),
    prisma.product.count({ where: { businessId, active: true, genericName: null } }),
    prisma.$queryRaw<{ genericName: string; units: Prisma.Decimal; revenue: Prisma.Decimal }[]>`
      SELECT p."genericName", SUM(si."quantity") AS units, SUM(si."total") AS revenue
      FROM "SaleItem" si JOIN "Sale" s ON s."id" = si."saleId" JOIN "Product" p ON p."id" = si."productId"
      WHERE s."businessId" = ${businessId} AND s."date" >= ${monthStart} AND p."genericName" IS NOT NULL
      GROUP BY p."genericName" ORDER BY revenue DESC LIMIT 10`
  ]);
  res.json({
    expiry: {
      expired: { batches: expired.length, value: value(expired), items: view(expired) },
      within30Days: { batches: in30.length, value: value(in30), items: view(in30) },
      within60Days: { batches: in60.length, value: value(in60), items: view(in60) },
      within90Days: { batches: in90.length, value: value(in90), items: view(in90) }
    },
    last30Days: { prescriptionSales: rxSales, prescriptions: rxCount },
    topGenerics: topGenerics.map((t) => ({ genericName: t.genericName, units: t.units, revenue: money(t.revenue) })),
    productsWithoutGenericName: missingGeneric
  });
});
