// AI-assisted CSV / Excel product import: preview (column mapping, validation, duplicate detection) then commit.
import { Router } from "express";
import { z } from "zod";
import ExcelJS from "exceljs";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError, badRequest } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { nextNumber } from "../lib/sequence";
import { aiAvailable, aiCreate, aiModels, consumeAiQuota, textOf } from "../lib/ai";
import { moveStock, resolveWarehouse } from "../services/stock";
import { normName, similarity } from "../services/matching";
import { assertWithinLimit } from "../services/plans";

export const importRouter = Router();
importRouter.use(requireRole("OWNER", "MANAGER"));

export const IMPORT_FIELDS = ["name", "sku", "barcode", "category", "unit", "costPrice", "salePrice", "stock", "reorderLevel"] as const;
type Field = (typeof IMPORT_FIELDS)[number];

const SYNONYMS: Record<Field, string[]> = {
  name: ["name", "product", "product name", "item", "item name", "title", "পণ্য", "পণ্যের নাম", "নাম", "আইটেম", "মালের নাম"],
  sku: ["sku", "code", "item code", "product code", "কোড", "পণ্য কোড"],
  barcode: ["barcode", "bar code", "ean", "upc", "বারকোড"],
  category: ["category", "group", "type", "ক্যাটাগরি", "বিভাগ", "ধরন"],
  unit: ["unit", "uom", "একক", "ইউনিট"],
  costPrice: ["cost", "cost price", "purchase price", "buy price", "buying price", "ক্রয়মূল্য", "ক্রয় মূল্য", "কেনা দাম", "ক্রয় দাম"],
  salePrice: ["price", "sale price", "selling price", "mrp", "retail price", "বিক্রয়মূল্য", "বিক্রয় মূল্য", "বিক্রি দাম", "দাম", "মূল্য"],
  stock: ["stock", "qty", "quantity", "opening stock", "on hand", "স্টক", "পরিমাণ", "মজুদ"],
  reorderLevel: ["reorder", "reorder level", "min stock", "minimum", "alert qty", "রিঅর্ডার", "সর্বনিম্ন"]
};

const fileSchema = z.object({
  /** CSV text, or base64 of a .xlsx/.csv file */
  csv: z.string().max(5_000_000).optional(),
  file: z.string().max(9_000_000).optional(),
  filename: z.string().max(200).optional(),
  /** Override the detected mapping: field -> column header */
  mapping: z.record(z.string(), z.string()).optional(),
  useAi: z.boolean().optional()
});

// ---------------- Parsing ----------------
export function parseCsv(text: string): string[][] {
  const t = text.replace(/^\uFEFF/, "");
  const delim = (t.split("\n")[0].match(/;/g)?.length ?? 0) > (t.split("\n")[0].match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"' && t[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === delim) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && t[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.map((r) => r.map((c) => c.trim())).filter((r) => r.some((c) => c !== ""));
}

async function parseXlsx(buf: Buffer): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const ws = wb.worksheets[0];
  if (!ws) throw badRequest("The Excel file has no sheets");
  const rows: string[][] = [];
  ws.eachRow({ includeEmpty: false }, (r) => {
    const vals: string[] = [];
    for (let c = 1; c <= ws.columnCount; c++) {
      const v = r.getCell(c).value as unknown;
      let s = "";
      if (v == null) s = "";
      else if (typeof v === "object" && v !== null && "result" in v) s = String((v as { result: unknown }).result ?? "");
      else if (typeof v === "object" && v !== null && "richText" in v) s = (v as { richText: { text: string }[] }).richText.map((x) => x.text).join("");
      else if (typeof v === "object" && v !== null && "text" in v) s = String((v as { text: unknown }).text);
      else if (v instanceof Date) s = v.toISOString().slice(0, 10);
      else s = String(v);
      vals.push(s.trim());
    }
    rows.push(vals);
  });
  return rows.filter((r) => r.some((c) => c !== ""));
}

async function readRows(data: z.infer<typeof fileSchema>) {
  if (data.csv) return parseCsv(data.csv);
  if (!data.file) throw badRequest("Send csv (text) or file (base64)");
  const buf = Buffer.from(data.file.replace(/^data:[^;]+;base64,/, ""), "base64");
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b; // xlsx is a zip
  if (isZip || /\.xlsx$/i.test(data.filename ?? "")) {
    try {
      return await parseXlsx(buf);
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw badRequest("Could not read the Excel file (only .xlsx is supported)");
    }
  }
  return parseCsv(buf.toString("utf8"));
}

// ---------------- Column mapping ----------------
const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
export function toNumber(s: string | undefined): number | null {
  if (s == null) return null;
  const t = s.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d))).replace(/[,৳\s]|tk\.?|taka/gi, "");
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}

export function heuristicMapping(headers: string[]): Partial<Record<Field, number>> {
  const map: Partial<Record<Field, number>> = {};
  const used = new Set<number>();
  for (const f of IMPORT_FIELDS) {
    let best = -1;
    let score = 0;
    headers.forEach((h, i) => {
      if (used.has(i)) return;
      const n = normName(h);
      for (const syn of SYNONYMS[f]) {
        const s = n === normName(syn) ? 1 : similarity(n, syn);
        if (s > score) {
          score = s;
          best = i;
        }
      }
    });
    if (best >= 0 && score >= 0.75) {
      map[f] = best;
      used.add(best);
    }
  }
  return map;
}

async function aiMapping(businessId: string, headers: string[], sample: string[][]): Promise<Partial<Record<Field, number>>> {
  await consumeAiQuota(businessId);
  const schema = {
    type: "object",
    additionalProperties: false,
    required: [...IMPORT_FIELDS],
    properties: Object.fromEntries(IMPORT_FIELDS.map((f) => [f, { type: ["integer", "null"], description: "0-based column index, or null" }]))
  };
  const response = await aiCreate({
    model: aiModels.fast(),
    max_tokens: 2000,
    output_config: { effort: "low", format: { type: "json_schema", schema } },
    system:
      "Map spreadsheet columns of a product list (Bangla or English headers) to inventory fields: name, sku, barcode, category, unit, costPrice (purchase price), salePrice (selling price), stock (current quantity), reorderLevel. Use null when no column fits. Each column at most once.",
    messages: [{ role: "user", content: JSON.stringify({ headers: headers.map((h, i) => `${i}: ${h}`), sampleRows: sample }) }]
  } as Parameters<typeof aiCreate>[0]);
  if (response.stop_reason !== "end_turn") return {};
  try {
    const raw = JSON.parse(textOf(response)) as Record<string, number | null>;
    const out: Partial<Record<Field, number>> = {};
    const used = new Set<number>();
    for (const f of IMPORT_FIELDS) {
      const i = raw[f];
      if (typeof i === "number" && i >= 0 && i < headers.length && !used.has(i)) {
        out[f] = i;
        used.add(i);
      }
    }
    return out;
  } catch {
    return {};
  }
}

interface PreviewRow {
  row: number;
  name: string;
  sku: string | null;
  barcode: string | null;
  category: string | null;
  unit: string | null;
  costPrice: string | null;
  salePrice: string | null;
  stock: string | null;
  reorderLevel: string | null;
  status: "new" | "duplicate" | "error";
  errors: string[];
  duplicateOf?: { id: string; name: string; reason: string };
}

async function buildPreview(businessId: string, data: z.infer<typeof fileSchema>) {
  const rows = await readRows(data);
  if (rows.length < 2) throw badRequest("The file needs a header row and at least one product row");
  if (rows.length > 2001) throw badRequest("At most 2000 products per import");
  const headers = rows[0];
  const body = rows.slice(1);

  let mapping: Partial<Record<Field, number>>;
  let mappedBy: "manual" | "heuristic" | "ai" = "heuristic";
  if (data.mapping) {
    mappedBy = "manual";
    mapping = {};
    for (const [f, h] of Object.entries(data.mapping)) {
      if (!(IMPORT_FIELDS as readonly string[]).includes(f)) throw badRequest(`Unknown field "${f}"`);
      const i = headers.indexOf(h);
      if (i < 0) throw badRequest(`Column "${h}" not found`);
      mapping[f as Field] = i;
    }
  } else {
    mapping = heuristicMapping(headers);
    const weak = mapping.name === undefined || Object.keys(mapping).length < Math.min(3, headers.length);
    if ((data.useAi ?? weak) && aiAvailable()) {
      const ai = await aiMapping(businessId, headers, body.slice(0, 5));
      if (ai.name !== undefined) {
        mapping = ai;
        mappedBy = "ai";
      }
    }
  }
  if (mapping.name === undefined) throw badRequest("Could not find the product name column; send a mapping", { headers });

  const existing = await prisma.product.findMany({ where: { businessId }, select: { id: true, name: true, sku: true, barcode: true } });
  const byName = new Map(existing.map((p) => [normName(p.name), p]));
  const bySku = new Map(existing.map((p) => [p.sku.toLowerCase(), p]));
  const byBarcode = new Map(existing.filter((p) => p.barcode).map((p) => [p.barcode!, p]));
  const seen = new Map<string, number>();

  const get = (r: string[], f: Field) => (mapping[f] !== undefined ? (r[mapping[f]!] ?? "").trim() || null : null);
  const out: PreviewRow[] = body.map((r, idx) => {
    const errors: string[] = [];
    const name = get(r, "name") ?? "";
    if (!name) errors.push("Name is empty");
    const nums: Record<string, string | null> = {};
    for (const f of ["costPrice", "salePrice", "stock", "reorderLevel"] as const) {
      const n = toNumber(get(r, f) ?? undefined);
      if (Number.isNaN(n)) errors.push(`${f} is not a number`);
      else if (n != null && n < 0) errors.push(`${f} cannot be negative`);
      nums[f] = n == null || Number.isNaN(n) ? null : String(n);
    }
    const row: PreviewRow = {
      row: idx + 2,
      name,
      sku: get(r, "sku"),
      barcode: get(r, "barcode"),
      category: get(r, "category"),
      unit: get(r, "unit"),
      costPrice: nums.costPrice,
      salePrice: nums.salePrice,
      stock: nums.stock,
      reorderLevel: nums.reorderLevel,
      status: "new",
      errors
    };
    if (errors.length) row.status = "error";
    else {
      const dup =
        (row.barcode && byBarcode.get(row.barcode) && { p: byBarcode.get(row.barcode)!, reason: "same barcode" }) ||
        (row.sku && bySku.get(row.sku.toLowerCase()) && { p: bySku.get(row.sku.toLowerCase())!, reason: "same SKU" }) ||
        (byName.get(normName(name)) && { p: byName.get(normName(name))!, reason: "same name" }) ||
        null;
      if (dup) {
        row.status = "duplicate";
        row.duplicateOf = { id: dup.p.id, name: dup.p.name, reason: dup.reason };
      } else {
        const key = normName(name);
        if (seen.has(key)) {
          row.status = "duplicate";
          row.duplicateOf = { id: "", name, reason: `repeated in the file (row ${seen.get(key)})` };
        } else seen.set(key, row.row);
      }
    }
    return row;
  });
  return {
    headers,
    mapping: Object.fromEntries(Object.entries(mapping).map(([f, i]) => [f, headers[i!]])),
    mappedBy,
    rows: out,
    summary: {
      total: out.length,
      new: out.filter((r) => r.status === "new").length,
      duplicates: out.filter((r) => r.status === "duplicate").length,
      errors: out.filter((r) => r.status === "error").length
    }
  };
}

importRouter.post("/products/preview", async (req, res) => {
  res.json(await buildPreview(bid(req), fileSchema.parse(req.body)));
});

const commitSchema = fileSchema.extend({
  /** What to do with rows that match an existing product */
  onDuplicate: z.enum(["skip", "update"]).default("skip"),
  warehouseId: z.string().optional()
});

importRouter.post("/products/commit", async (req, res) => {
  const data = commitSchema.parse(req.body);
  const businessId = bid(req);
  const preview = await buildPreview(businessId, { ...data, useAi: data.mapping ? false : data.useAi });
  const result = await withTx(
    async (tx) => {
      const toCreate = preview.rows.filter((r) => r.status === "new").length;
      if (toCreate) await assertWithinLimit(tx, businessId, "products", toCreate);
      const warehouseId = await resolveWarehouse(tx, businessId, data.warehouseId);
      const cats = new Map((await tx.category.findMany({ where: { businessId } })).map((c) => [normName(c.name), c.id]));
      async function categoryId(name: string | null) {
        if (!name) return null;
        const k = normName(name);
        if (!cats.has(k)) cats.set(k, (await tx.category.create({ data: { businessId, name } })).id);
        return cats.get(k)!;
      }
      let created = 0;
      let updated = 0;
      let skipped = 0;
      for (const r of preview.rows) {
        if (r.status === "error") {
          skipped++;
          continue;
        }
        if (r.status === "duplicate") {
          if (data.onDuplicate === "update" && r.duplicateOf?.id) {
            await tx.product.update({
              where: { id: r.duplicateOf.id },
              data: {
                costPrice: r.costPrice ?? undefined,
                salePrice: r.salePrice ?? undefined,
                reorderLevel: r.reorderLevel ?? undefined,
                barcode: r.barcode ?? undefined,
                unit: r.unit ?? undefined,
                categoryId: r.category ? await categoryId(r.category) : undefined
              }
            });
            updated++;
          } else skipped++;
          continue;
        }
        const p = await tx.product.create({
          data: {
            businessId,
            name: r.name,
            sku: r.sku ?? (await nextNumber(tx, businessId, "SKU")),
            barcode: r.barcode,
            categoryId: await categoryId(r.category),
            unit: r.unit ?? "pcs",
            costPrice: r.costPrice ?? 0,
            salePrice: r.salePrice ?? 0,
            reorderLevel: r.reorderLevel ?? 0
          }
        });
        if (r.stock && Number(r.stock) > 0) {
          await moveStock(tx, {
            businessId,
            productId: p.id,
            warehouseId,
            delta: new Prisma.Decimal(r.stock),
            type: "OPENING",
            unitCost: r.costPrice ? new Prisma.Decimal(r.costPrice) : null,
            note: "Opening stock (import)",
            userId: req.user!.id
          });
        }
        created++;
      }
      await logActivity(tx, req, "import", "product", businessId, { created, updated, skipped });
      return { created, updated, skipped };
    },
    { timeout: 120_000 }
  );
  res.status(201).json({ ...result, summary: preview.summary, mappedBy: preview.mappedBy });
});
