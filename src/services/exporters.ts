import PDFDocument from "pdfkit";
import path from "node:path";
import fs from "node:fs";

export interface Column {
  key: string;
  label: string;
  /** Relative width in the PDF table */
  width?: number;
  align?: "left" | "right";
}

type Row = Record<string, unknown>;

function cell(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object" && "toString" in v) return String(v);
  return String(v);
}

/** RFC 4180 CSV with a UTF-8 BOM so Excel shows Bangla correctly. */
export function toCsv(columns: Column[], rows: Row[]): string {
  const esc = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const lines = [columns.map((c) => esc(c.label)).join(",")];
  for (const r of rows) lines.push(columns.map((c) => esc(cell(r[c.key]))).join(","));
  return "\uFEFF" + lines.join("\r\n") + "\r\n";
}

// Bangla text needs a font with Bengali glyphs (Noto Sans Bengali, OFL licensed)
const BENGALI = /[\u0980-\u09FF]/;
let bengaliFontPath: string | null | undefined;
function bengaliFont(): string | null {
  if (bengaliFontPath !== undefined) return bengaliFontPath;
  try {
    const p = path.join(path.dirname(require.resolve("@expo-google-fonts/noto-sans-bengali/package.json")), "400Regular", "NotoSansBengali_400Regular.ttf");
    bengaliFontPath = fs.existsSync(p) ? p : null;
  } catch {
    bengaliFontPath = null;
  }
  return bengaliFontPath;
}

export function createDoc(opts: PDFKit.PDFDocumentOptions = {}) {
  const doc = new PDFDocument({ size: "A4", margin: 40, bufferPages: true, ...opts });
  const bn = bengaliFont();
  if (bn) doc.registerFont("bn", bn);
  return doc;
}

/** Picks a font that can render the text */
export function font(doc: PDFKit.PDFDocument, text: string, bold = false) {
  if (BENGALI.test(text) && bengaliFont()) doc.font("bn");
  else doc.font(bold ? "Helvetica-Bold" : "Helvetica");
  return doc;
}

/** Ends the document and returns its bytes, without page footers */
export function toBuffer(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    doc.end();
  });
}

function finish(doc: PDFKit.PDFDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      doc.font("Helvetica").fontSize(8).fillColor("#888").text(`Page ${i + 1} of ${range.count} - StockSathi`, 40, doc.page.height - 30, {
        width: doc.page.width - 80,
        align: "center",
        lineBreak: false
      });
    }
    doc.end();
  });
}

function table(doc: PDFKit.PDFDocument, columns: Column[], rows: Row[], startY?: number) {
  const left = 40;
  const usable = doc.page.width - 80;
  const totalW = columns.reduce((a, c) => a + (c.width ?? 1), 0);
  const widths = columns.map((c) => ((c.width ?? 1) / totalW) * usable);
  let y = startY ?? doc.y + 6;
  const header = () => {
    doc.fontSize(9).fillColor("#000");
    let x = left;
    doc.rect(left, y - 2, usable, 16).fill("#eeeeee").fillColor("#000");
    columns.forEach((c, i) => {
      font(doc, c.label, true).text(c.label, x + 2, y + 2, { width: widths[i] - 4, align: c.align ?? "left", lineBreak: false });
      x += widths[i];
    });
    y += 18;
  };
  header();
  doc.fontSize(9);
  for (const r of rows) {
    const texts = columns.map((c) => cell(r[c.key]));
    const h = Math.max(14, ...texts.map((t, i) => font(doc, t).heightOfString(t, { width: widths[i] - 4 }) + 4));
    if (y + h > doc.page.height - 50) {
      doc.addPage();
      y = 40;
      header();
      doc.fontSize(9);
    }
    let x = left;
    texts.forEach((t, i) => {
      font(doc, t).fillColor("#000").text(t, x + 2, y + 2, { width: widths[i] - 4, align: columns[i].align ?? "left" });
      x += widths[i];
    });
    y += h;
    doc.moveTo(left, y).lineTo(left + usable, y).strokeColor("#dddddd").stroke();
  }
  doc.y = y + 6;
  doc.x = left;
}

export async function reportPdf(opts: { title: string; business: string; subtitle?: string; columns: Column[]; rows: Row[]; summary?: [string, string][] }) {
  const doc = createDoc();
  font(doc, opts.business, true).fontSize(16).text(opts.business);
  font(doc, opts.title, true).fontSize(13).text(opts.title);
  if (opts.subtitle) font(doc, opts.subtitle).fontSize(9).fillColor("#555").text(opts.subtitle).fillColor("#000");
  doc.moveDown(0.5);
  if (opts.summary?.length) {
    doc.fontSize(10);
    for (const [k, v] of opts.summary) font(doc, `${k}: ${v}`).text(`${k}: ${v}`);
    doc.moveDown(0.5);
  }
  table(doc, opts.columns, opts.rows);
  return finish(doc);
}

export interface InvoiceData {
  kind: "INVOICE" | "PURCHASE" | "SALE RETURN" | "PURCHASE RETURN" | "PURCHASE ORDER";
  number: string;
  date: Date;
  business: { name: string; address?: string | null; phone?: string | null; invoiceFooter?: string | null };
  party?: { label: string; name: string; phone?: string | null; address?: string | null } | null;
  items: { name: string; quantity: string; unit: string; price: string; total: string }[];
  totals: [string, string][];
  note?: string | null;
}

export async function invoicePdf(inv: InvoiceData) {
  const doc = createDoc();
  const b = inv.business;
  font(doc, b.name, true).fontSize(18).text(b.name, { align: "center" });
  const contact = [b.address, b.phone].filter(Boolean).join(" | ");
  if (contact) font(doc, contact).fontSize(9).text(contact, { align: "center" });
  doc.moveDown(0.6);
  doc.font("Helvetica-Bold").fontSize(12).text(`${inv.kind} ${inv.number}`, { align: "center" });
  doc.font("Helvetica").fontSize(9).text(`Date: ${inv.date.toISOString().slice(0, 16).replace("T", " ")} UTC`, { align: "center" });
  doc.moveDown(0.6);
  if (inv.party) {
    const line = `${inv.party.label}: ${inv.party.name}${inv.party.phone ? ` (${inv.party.phone})` : ""}`;
    font(doc, line).fontSize(10).text(line);
    if (inv.party.address) font(doc, inv.party.address).fontSize(9).text(inv.party.address);
  }
  table(
    doc,
    [
      { key: "sl", label: "#", width: 0.4 },
      { key: "name", label: "Item", width: 4 },
      { key: "qty", label: "Qty", width: 1.2, align: "right" },
      { key: "price", label: "Price", width: 1.3, align: "right" },
      { key: "total", label: "Total", width: 1.5, align: "right" }
    ],
    inv.items.map((i, n) => ({ sl: n + 1, name: i.name, qty: `${i.quantity} ${i.unit}`, price: i.price, total: i.total }))
  );
  doc.fontSize(10);
  for (const [k, v] of inv.totals) {
    doc.font("Helvetica-Bold").text(`${k}: ${v}`, { align: "right" });
  }
  if (inv.note) {
    doc.moveDown(0.5);
    font(doc, inv.note).fontSize(9).text(`Note: ${inv.note}`);
  }
  if (b.invoiceFooter) {
    doc.moveDown(1);
    font(doc, b.invoiceFooter).fontSize(9).fillColor("#444").text(b.invoiceFooter, { align: "center" });
  }
  return finish(doc);
}
