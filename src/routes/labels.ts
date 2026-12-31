// Barcode label sheets (PDF): A4 sheets for office printers or single labels for thermal roll printers.
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { badRequest } from "../lib/errors";
import { bid } from "../middleware/auth";
import { zId } from "../lib/validate";
import { requireFeature } from "../services/plans";
import { createDoc, font, toBuffer } from "../services/exporters";
import { canEncode, drawCode128 } from "../services/barcode";

export const labelsRouter = Router();
labelsRouter.use(requireFeature("labels"));

const MM = 72 / 25.4;

// Sheet layouts: label size and grid (A4 = 210 x 297 mm)
export const LAYOUTS = {
  "a4-3x8": { page: "A4" as const, cols: 3, rows: 8, w: 70, h: 37, marginX: 0, marginY: 0.5, desc: "A4, 24 labels (70 x 37 mm)" },
  "a4-4x10": { page: "A4" as const, cols: 4, rows: 10, w: 52.5, h: 29.7, marginX: 0, marginY: 0, desc: "A4, 40 labels (52.5 x 29.7 mm)" },
  "a4-5x13": { page: "A4" as const, cols: 5, rows: 13, w: 38.1, h: 21.2, marginX: 9.75, marginY: 10.7, desc: "A4, 65 labels (38.1 x 21.2 mm)" },
  "roll-50x30": { page: [50, 30] as [number, number], cols: 1, rows: 1, w: 50, h: 30, marginX: 0, marginY: 0, desc: "Thermal roll, 50 x 30 mm" },
  "roll-38x25": { page: [38, 25] as [number, number], cols: 1, rows: 1, w: 38, h: 25, marginX: 0, marginY: 0, desc: "Thermal roll, 38 x 25 mm" }
};
type LayoutKey = keyof typeof LAYOUTS;

const schema = z.object({
  items: z.array(z.object({ productId: zId, copies: z.number().int().min(1).max(500).default(1) })).min(1).max(500),
  layout: z.enum(Object.keys(LAYOUTS) as [LayoutKey, ...LayoutKey[]]).default("a4-3x8"),
  showName: z.boolean().default(true),
  showPrice: z.boolean().default(true),
  showBusiness: z.boolean().default(false),
  // Skip this many labels on the first sheet (to reuse a partly used sheet)
  skip: z.number().int().min(0).max(100).default(0)
});

labelsRouter.get("/layouts", (_req, res) => {
  res.json(Object.entries(LAYOUTS).map(([id, l]) => ({ id, description: l.desc, perPage: l.cols * l.rows, widthMm: l.w, heightMm: l.h })));
});

labelsRouter.post("/", async (req, res) => {
  const data = schema.parse(req.body);
  const businessId = bid(req);
  const products = await prisma.product.findMany({ where: { businessId, id: { in: data.items.map((i) => i.productId) } } });
  const byId = new Map(products.map((p) => [p.id, p]));
  const labels: { code: string; name: string; price: string; unit: string }[] = [];
  for (const i of data.items) {
    const p = byId.get(i.productId);
    if (!p) throw badRequest("Product not found");
    const code = p.barcode && canEncode(p.barcode) ? p.barcode : p.sku;
    if (!canEncode(code)) throw badRequest(`"${p.name}" has no printable barcode or SKU`);
    for (let c = 0; c < i.copies; c++) labels.push({ code, name: p.name, price: p.salePrice.toFixed(2), unit: p.unit });
  }
  if (labels.length > 5000) throw badRequest("At most 5000 labels at a time");
  const business = data.showBusiness ? (await prisma.business.findUniqueOrThrow({ where: { id: businessId }, select: { name: true } })).name : null;

  const L = LAYOUTS[data.layout];
  const pageSize = Array.isArray(L.page) ? [L.page[0] * MM, L.page[1] * MM] : L.page;
  const doc = createDoc({ size: pageSize, margin: 0, bufferPages: false, autoFirstPage: true });
  const perPage = L.cols * L.rows;
  const w = L.w * MM;
  const h = L.h * MM;
  const pad = Math.min(w, h) * 0.07;
  let slot = data.skip % perPage;
  labels.forEach((lab, n) => {
    if (n > 0 && slot === 0) doc.addPage({ size: pageSize, margin: 0 });
    const col = slot % L.cols;
    const row = Math.floor(slot / L.cols);
    const x = L.marginX * MM + col * w + pad;
    const y = L.marginY * MM + row * h + pad;
    const iw = w - 2 * pad;
    const ih = h - 2 * pad;
    let cy = y;
    const small = Math.max(5, Math.min(8, ih / 6));
    if (business) {
      font(doc, business, true).fontSize(small * 0.85).fillColor("#000").text(business, x, cy, { width: iw, align: "center", lineBreak: false, ellipsis: true });
      cy += small;
    }
    if (data.showName) {
      font(doc, lab.name, true).fontSize(small).fillColor("#000").text(lab.name, x, cy, { width: iw, align: "center", lineBreak: false, ellipsis: true });
      cy += small * 1.25;
    }
    const bottom = (data.showPrice ? small * 1.3 : 0) + small * 1.05;
    const barH = Math.max(8, y + ih - bottom - cy);
    drawCode128(doc, lab.code, x, cy, iw, barH);
    cy += barH + 1;
    doc.font("Helvetica").fontSize(small * 0.9).text(lab.code, x, cy, { width: iw, align: "center", lineBreak: false });
    cy += small * 1.05;
    if (data.showPrice) doc.font("Helvetica-Bold").fontSize(small * 1.1).text(`Tk ${lab.price} / ${lab.unit}`, x, cy, { width: iw, align: "center", lineBreak: false });
    slot = (slot + 1) % perPage;
  });
  const pdf = await toBuffer(doc);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `attachment; filename="labels-${data.layout}.pdf"`);
  res.setHeader("X-Label-Count", String(labels.length));
  res.send(pdf);
});
