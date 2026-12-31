// Demo businesses: each visitor gets a private, pre-filled shop (general or pharmacy) on the PRO plan
// that deletes itself after 24 hours. Data is generated in memory and written with bulk inserts, keeping
// every invariant of the live system (stock = warehouse stock = batches, FEFO, ledgers, cashbook).
import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { Prisma, type PaymentMethod } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { addDays, startOfBdDay } from "../lib/time";

export type DemoType = "general" | "pharmacy";
export const DEMO_HOURS = 24;

type Rand = () => number;
function rng(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: Rand, xs: T[]) => xs[Math.floor(r() * xs.length)];
const int = (r: Rand, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
const id = () => crypto.randomUUID();
const D = (v: number) => new Prisma.Decimal(v.toFixed(3));
const M = (v: number) => new Prisma.Decimal(v.toFixed(2));
const round2 = (v: number) => Math.round(v * 100) / 100;

interface ProductDef {
  name: string;
  unit: string;
  cost: number;
  price: number;
  category: string;
  reorder: number;
  /** relative popularity */
  w: number;
  qty: [number, number];
  generic?: string;
  strength?: string;
  form?: string;
  maker?: string;
  rx?: boolean;
}

const PHARMACY: ProductDef[] = [
  { name: "Napa 500 mg", generic: "Paracetamol", strength: "500 mg", form: "Tablet", maker: "Beximco", cost: 9, price: 12, unit: "strip", category: "Pain & Fever", reorder: 20, w: 10, qty: [1, 3] },
  { name: "Ace 500 mg", generic: "Paracetamol", strength: "500 mg", form: "Tablet", maker: "Square", cost: 9, price: 12, unit: "strip", category: "Pain & Fever", reorder: 15, w: 6, qty: [1, 3] },
  { name: "Renova 500 mg", generic: "Paracetamol", strength: "500 mg", form: "Tablet", maker: "Opsonin", cost: 8.5, price: 11.5, unit: "strip", category: "Pain & Fever", reorder: 10, w: 2, qty: [1, 2] },
  { name: "Napa Extra", generic: "Paracetamol + Caffeine", strength: "500 mg + 65 mg", form: "Tablet", maker: "Beximco", cost: 22, price: 25, unit: "strip", category: "Pain & Fever", reorder: 10, w: 4, qty: [1, 2] },
  { name: "Seclo 20", generic: "Omeprazole", strength: "20 mg", form: "Capsule", maker: "Square", cost: 50, price: 60, unit: "strip", category: "Gastric", reorder: 10, w: 7, qty: [1, 3] },
  { name: "Losectil 20", generic: "Omeprazole", strength: "20 mg", form: "Capsule", maker: "Eskayef", cost: 42, price: 50, unit: "strip", category: "Gastric", reorder: 8, w: 3, qty: [1, 2] },
  { name: "Sergel 20", generic: "Esomeprazole", strength: "20 mg", form: "Capsule", maker: "Healthcare", cost: 60, price: 70, unit: "strip", category: "Gastric", reorder: 8, w: 5, qty: [1, 2] },
  { name: "Maxpro 20", generic: "Esomeprazole", strength: "20 mg", form: "Tablet", maker: "Renata", cost: 58, price: 70, unit: "strip", category: "Gastric", reorder: 8, w: 3, qty: [1, 2] },
  { name: "Azithrocin 500", generic: "Azithromycin", strength: "500 mg", form: "Tablet", maker: "Beximco", cost: 105, price: 120, unit: "strip", category: "Antibiotic", reorder: 6, w: 3, qty: [1, 1], rx: true },
  { name: "Zimax 500", generic: "Azithromycin", strength: "500 mg", form: "Tablet", maker: "Square", cost: 100, price: 120, unit: "strip", category: "Antibiotic", reorder: 6, w: 2, qty: [1, 1], rx: true },
  { name: "Moxacil 500", generic: "Amoxicillin", strength: "500 mg", form: "Capsule", maker: "Square", cost: 80, price: 100, unit: "strip", category: "Antibiotic", reorder: 6, w: 2, qty: [1, 2], rx: true },
  { name: "Fexo 120", generic: "Fexofenadine", strength: "120 mg", form: "Tablet", maker: "Square", cost: 72, price: 90, unit: "strip", category: "Allergy", reorder: 8, w: 4, qty: [1, 2] },
  { name: "Fenadin 120", generic: "Fexofenadine", strength: "120 mg", form: "Tablet", maker: "Renata", cost: 64, price: 80, unit: "strip", category: "Allergy", reorder: 6, w: 2, qty: [1, 2] },
  { name: "Alatrol 10", generic: "Cetirizine", strength: "10 mg", form: "Tablet", maker: "Square", cost: 25, price: 30, unit: "strip", category: "Allergy", reorder: 10, w: 4, qty: [1, 2] },
  { name: "Monas 10", generic: "Montelukast", strength: "10 mg", form: "Tablet", maker: "Acme", cost: 140, price: 160, unit: "strip", category: "Respiratory", reorder: 5, w: 2, qty: [1, 2], rx: true },
  { name: "Osartil 50", generic: "Losartan Potassium", strength: "50 mg", form: "Tablet", maker: "Incepta", cost: 70, price: 80, unit: "strip", category: "Heart & BP", reorder: 6, w: 3, qty: [1, 3], rx: true },
  { name: "Comet 500", generic: "Metformin", strength: "500 mg", form: "Tablet", maker: "Square", cost: 35, price: 40, unit: "strip", category: "Diabetes", reorder: 8, w: 3, qty: [1, 3], rx: true },
  { name: "Orsaline-N", generic: "Oral Rehydration Salts", strength: "10.25 g", form: "Sachet", maker: "SMC", cost: 4.5, price: 6, unit: "pcs", category: "General", reorder: 30, w: 6, qty: [2, 6] },
  { name: "Ceevit 250", generic: "Vitamin C", strength: "250 mg", form: "Chewable tablet", maker: "Square", cost: 25, price: 30, unit: "strip", category: "Vitamins", reorder: 8, w: 3, qty: [1, 2] },
  { name: "Savlon Antiseptic 100 ml", generic: "Chloroxylenol", strength: "4.8%", form: "Liquid", maker: "ACI", cost: 55, price: 65, unit: "bottle", category: "General", reorder: 5, w: 2, qty: [1, 1] }
];

const GENERAL: ProductDef[] = [
  { name: "Miniket Rice / মিনিকেট চাল", cost: 66, price: 74, unit: "kg", category: "Rice & Flour", reorder: 50, w: 10, qty: [2, 10] },
  { name: "Chinigura Rice / চিনিগুড়া চাল", cost: 125, price: 140, unit: "kg", category: "Rice & Flour", reorder: 15, w: 3, qty: [1, 3] },
  { name: "Atta 2 kg / আটা", cost: 110, price: 125, unit: "pack", category: "Rice & Flour", reorder: 10, w: 4, qty: [1, 2] },
  { name: "Soybean Oil 1 L / সয়াবিন তেল", cost: 168, price: 182, unit: "bottle", category: "Oil & Spices", reorder: 15, w: 7, qty: [1, 3] },
  { name: "Mustard Oil 1 L / সরিষার তেল", cost: 260, price: 290, unit: "bottle", category: "Oil & Spices", reorder: 6, w: 2, qty: [1, 1] },
  { name: "Sugar / চিনি", cost: 122, price: 135, unit: "kg", category: "Daily", reorder: 20, w: 7, qty: [1, 3] },
  { name: "Red Lentil / মসুর ডাল", cost: 108, price: 120, unit: "kg", category: "Daily", reorder: 15, w: 6, qty: [1, 3] },
  { name: "Onion / পেঁয়াজ", cost: 72, price: 85, unit: "kg", category: "Daily", reorder: 20, w: 8, qty: [1, 5] },
  { name: "Potato / আলু", cost: 40, price: 50, unit: "kg", category: "Daily", reorder: 25, w: 8, qty: [2, 5] },
  { name: "Egg / ডিম (dozen)", cost: 132, price: 150, unit: "dozen", category: "Daily", reorder: 10, w: 6, qty: [1, 2] },
  { name: "Salt 1 kg / লবণ", cost: 38, price: 45, unit: "pack", category: "Oil & Spices", reorder: 10, w: 3, qty: [1, 2] },
  { name: "Tea 400 g / চা পাতা", cost: 210, price: 240, unit: "pack", category: "Beverages", reorder: 6, w: 3, qty: [1, 1] },
  { name: "Milk Powder 500 g / গুঁড়া দুধ", cost: 380, price: 420, unit: "pack", category: "Beverages", reorder: 5, w: 2, qty: [1, 1] },
  { name: "Bath Soap / সাবান", cost: 45, price: 55, unit: "pcs", category: "Household", reorder: 15, w: 4, qty: [1, 4] },
  { name: "Detergent 1 kg / ডিটারজেন্ট", cost: 140, price: 160, unit: "pack", category: "Household", reorder: 6, w: 3, qty: [1, 1] },
  { name: "Toothpaste / টুথপেস্ট", cost: 90, price: 110, unit: "pcs", category: "Household", reorder: 6, w: 2, qty: [1, 2] },
  { name: "Biscuits / বিস্কুট", cost: 20, price: 25, unit: "pack", category: "Snacks", reorder: 20, w: 5, qty: [1, 5] },
  { name: "Noodles 8-pack / নুডলস", cost: 160, price: 180, unit: "pack", category: "Snacks", reorder: 6, w: 2, qty: [1, 2] }
];

const CUSTOMERS = [
  ["Rahim Uddin", "01711000101"],
  ["Karima Begum", "01811000202"],
  ["Jamal Hossain", "01911000303"],
  ["Shirin Akter", "01611000404"],
  ["Mizanur Rahman", "01511000505"],
  ["Nasrin Sultana", "01311000606"],
  ["Abdul Kader", "01711000707"],
  ["Farzana Islam", "01811000808"]
];
const DOCTORS = ["Dr. A. K. Azad (MBBS, FCPS)", "Dr. Nusrat Jahan (MBBS)", "Dr. M. Rahman (MBBS, MD)"];

export interface DemoResult {
  businessId: string;
  ownerId: string;
  staffId: string;
}

/** Generates and stores a demo business. */
export async function createDemoBusiness(type: DemoType, ipHash: string | null, seed = crypto.randomInt(1, 2 ** 31)): Promise<DemoResult> {
  const r = rng(seed);
  const defs = type === "pharmacy" ? PHARMACY : GENERAL;
  const now = new Date();
  const today = startOfBdDay(now);
  const expires = new Date(now.getTime() + DEMO_HOURS * 3_600_000);
  const businessId = id();
  const ownerId = id();
  const staffId = id();
  const warehouseId = id();
  const tag = crypto.randomBytes(6).toString("hex");
  const passwordHash = await bcrypt.hash(crypto.randomBytes(18).toString("base64url"), 4);

  // ---- catalog ----
  const categories = [...new Set(defs.map((d) => d.category))].map((name) => ({ id: id(), businessId, name }));
  const catId = new Map(categories.map((c) => [c.name, c.id]));
  const products = defs.map((d, i) => ({
    def: d,
    id: id(),
    sku: `${type === "pharmacy" ? "MED" : "GEN"}-${String(i + 1).padStart(3, "0")}`,
    barcode: `20${String(Date.now()).slice(-6)}${String(i).padStart(3, "0")}`.slice(0, 12)
  }));
  const suppliers = (type === "pharmacy"
    ? [["Square Pharma Depot", "01700111222"], ["Beximco Distribution", "01800111333"], ["City Medicine Wholesale", "01900111444"]]
    : [["Karwan Bazar Wholesale", "01700222111"], ["Meghna Traders", "01800222333"], ["City Super Supply", "01900222444"]]
  ).map(([name, phone]) => ({ id: id(), businessId, name, phone, leadTimeDays: int(r, 2, 6) }));
  const supplierOf = (i: number) => suppliers[i % suppliers.length];
  const customers = CUSTOMERS.map(([name, phone]) => ({ id: id(), businessId, name, phone, due: 0, points: 0 }));

  // ---- sales plan (first pass: what was asked for) ----
  type Line = { p: number; qty: number };
  type SalePlan = { at: Date; lines: Line[]; customer: number | null; staff: boolean; credit: boolean; method: PaymentMethod };
  const plans: SalePlan[] = [];
  const weights = defs.map((d) => d.w);
  const totalW = weights.reduce((a, b) => a + b, 0);
  const pickProduct = () => {
    let x = r() * totalW;
    for (let i = 0; i < defs.length; i++) if ((x -= weights[i]) < 0) return i;
    return defs.length - 1;
  };
  const hours = [9, 10, 10, 11, 11, 12, 12, 13, 15, 16, 17, 17, 18, 18, 19, 19, 20, 20, 21];
  for (let day = 30; day >= 0; day--) {
    const date = addDays(today, -day);
    const dow = new Date(date.getTime() + 6 * 3_600_000).getUTCDay();
    let n = int(r, 6, 12) + (dow === 5 ? 3 : 0);
    if (day === 0) n = Math.min(n, Math.max(0, Math.floor((now.getTime() - date.getTime()) / 3_600_000) - 9));
    for (let k = 0; k < n; k++) {
      const at = new Date(date.getTime() + (pick(r, hours) * 60 + int(r, 0, 59)) * 60_000);
      if (at > now) continue;
      const lines: Line[] = [];
      const items = int(r, 1, 3);
      for (let j = 0; j < items; j++) {
        const p = pickProduct();
        if (lines.some((l) => l.p === p)) continue;
        lines.push({ p, qty: int(r, defs[p].qty[0], defs[p].qty[1]) });
      }
      const customer = r() < 0.35 ? int(r, 0, customers.length - 1) : null;
      plans.push({ at, lines, customer, staff: r() < 0.4, credit: customer !== null && r() < 0.3, method: r() < 0.72 ? "CASH" : r() < 0.85 ? "BKASH" : "NAGAD" });
    }
  }
  plans.sort((a, b) => a.at.getTime() - b.at.getTime());
  const demand = defs.map(() => 0);
  for (const s of plans) for (const l of s.lines) demand[l.p] += l.qty;

  // ---- purchases and batches ----
  const openDate = new Date(addDays(today, -35).getTime() + 11 * 3_600_000);
  const restockDate = new Date(addDays(today, -12).getTime() + 12 * 3_600_000);
  type Batch = { id: string; p: number; batchNo: string; expiry: Date | null; qty: number; initial: number; cost: number; receivedAt: Date; purchaseItemId: string; forgotten?: boolean };
  const batches: Batch[] = [];
  const purchases: { id: string; supplierId: string; date: Date; invoiceNo: string; items: { id: string; p: number; qty: number; cost: number }[]; paid: number; total: number }[] = [];
  let purNo = 0;
  const lowStock = new Set([pickProduct(), pickProduct()]);
  for (const [phase, date] of [
    [0, openDate],
    [1, restockDate]
  ] as const) {
    for (const sup of suppliers) {
      const items: { id: string; p: number; qty: number; cost: number }[] = [];
      products.forEach((_, i) => {
        if (supplierOf(i).id !== sup.id) return;
        const d = defs[i];
        const qty = phase === 0 ? Math.ceil(demand[i] * 0.75) + 5 : lowStock.has(i) ? Math.max(1, Math.ceil(d.reorder * 0.3)) : Math.ceil(demand[i] * 0.35) + int(r, 5, 25);
        const itemId = id();
        items.push({ id: itemId, p: i, qty, cost: d.cost });
        if (type === "pharmacy") {
          // Opening stock: one batch expiring soon for a few products, the rest in 1-2 years
          const soon = phase === 0 && i % 6 === 1;
          const expiry = addDays(today, soon ? int(r, 12, 40) : int(r, 300, 720));
          batches.push({ id: id(), p: i, batchNo: `${phase === 0 ? "A" : "B"}${int(r, 1000, 9999)}`, expiry, qty: qty, initial: qty, cost: d.cost, receivedAt: date, purchaseItemId: itemId });
        }
      });
      if (!items.length) continue;
      const total = round2(items.reduce((s, x) => s + x.qty * x.cost, 0));
      const paid = phase === 0 ? total : round2(total * (0.4 + r() * 0.3));
      purchases.push({ id: id(), supplierId: sup.id, date, invoiceNo: `PUR-${String(++purNo).padStart(6, "0")}`, items, paid, total });
    }
  }
  // A small batch left on a back shelf that has now expired (pharmacy), to show the expiry report
  if (type === "pharmacy") {
    const p = 13;
    const pur = purchases.find((x) => x.supplierId === supplierOf(p).id && x.date === openDate)!;
    const itemId = id();
    pur.items.push({ id: itemId, p, qty: 6, cost: defs[p].cost });
    pur.total = round2(pur.total + 6 * defs[p].cost);
    pur.paid = pur.total;
    batches.push({ id: id(), p, batchNo: `X${int(r, 100, 999)}`, expiry: addDays(today, -4), qty: 6, initial: 6, cost: defs[p].cost, receivedAt: openDate, purchaseItemId: itemId, forgotten: true });
  }
  const stock = defs.map(() => 0);
  for (const pu of purchases) for (const it of pu.items) stock[it.p] += it.qty;
  // Stock available over time for products without batches
  const arrivals = defs.map(() => [] as { at: Date; qty: number }[]);
  for (const pu of purchases) for (const it of pu.items) arrivals[it.p].push({ at: pu.date, qty: it.qty });

  // ---- sales (second pass: what could actually be sold, FEFO for batches) ----
  const sales: Prisma.SaleCreateManyInput[] = [];
  const saleItems: Prisma.SaleItemCreateManyInput[] = [];
  const saleItemBatches: Prisma.SaleItemBatchCreateManyInput[] = [];
  const movements: Prisma.StockMovementCreateManyInput[] = [];
  const cash: { method: PaymentMethod; direction: "IN" | "OUT"; amount: number; refType: string; refId: string; note: string; date: Date }[] = [];
  const loyalty: Prisma.LoyaltyTransactionCreateManyInput[] = [];
  const prescriptions: Prisma.PrescriptionCreateManyInput[] = [];
  const sold = defs.map(() => 0);
  let invNo = 0;
  for (const s of plans) {
    const saleId = id();
    const lines: { p: number; qty: number; itemId: string; allocs: { b: Batch; q: number }[] }[] = [];
    for (const l of s.lines) {
      let qty = l.qty;
      const allocs: { b: Batch; q: number }[] = [];
      if (type === "pharmacy") {
        const usable = batches.filter((b) => b.p === l.p && b.qty > 0 && !b.forgotten && b.receivedAt <= s.at && (!b.expiry || b.expiry > s.at)).sort((a, b) => a.expiry!.getTime() - b.expiry!.getTime());
        let need = qty;
        for (const b of usable) {
          if (!need) break;
          const q = Math.min(need, b.qty);
          b.qty -= q;
          need -= q;
          allocs.push({ b, q });
        }
        qty -= need;
      } else {
        const have = arrivals[l.p].filter((a) => a.at <= s.at).reduce((t, a) => t + a.qty, 0) - sold[l.p];
        qty = Math.min(qty, have);
      }
      if (qty <= 0) continue;
      sold[l.p] += qty;
      lines.push({ p: l.p, qty, itemId: id(), allocs });
    }
    if (!lines.length) continue;
    const subtotal = round2(lines.reduce((t, l) => t + l.qty * defs[l.p].price, 0));
    const discount = subtotal >= 1000 && r() < 0.3 ? Math.round(subtotal * 0.02) : 0;
    const total = round2(subtotal - discount);
    const paid = s.credit ? (r() < 0.5 ? 0 : round2(Math.floor((total * 0.5) / 10) * 10)) : total;
    const due = round2(total - paid);
    const costTotal = round2(lines.reduce((t, l) => t + l.qty * defs[l.p].cost, 0));
    const hasRx = type === "pharmacy" && lines.some((l) => defs[l.p].rx);
    let prescriptionId: string | null = null;
    if (hasRx) {
      prescriptionId = id();
      const c = s.customer !== null ? customers[s.customer] : null;
      prescriptions.push({
        id: prescriptionId,
        businessId,
        customerId: c?.id ?? null,
        patientName: c?.name ?? pick(r, ["Walk-in patient", "Md. Hasan", "Rokeya Khatun", "Sabbir Ahmed"]),
        patientAge: int(r, 18, 75),
        doctorName: pick(r, DOCTORS),
        issuedAt: addDays(s.at, -int(r, 0, 3)),
        userId: s.staff ? staffId : ownerId,
        createdAt: s.at
      });
    }
    const points = s.customer !== null ? Math.floor(total / 100) : 0;
    sales.push({
      id: saleId,
      businessId,
      invoiceNo: `INV-${String(++invNo).padStart(6, "0")}`,
      customerId: s.customer !== null ? customers[s.customer].id : null,
      date: s.at,
      subtotal: M(subtotal),
      discount: M(discount),
      vat: M(0),
      total: M(total),
      paid: M(paid),
      due: M(due),
      costTotal: M(costTotal),
      paymentMethod: paid === 0 ? "DUE" : s.method,
      userId: s.staff ? staffId : ownerId,
      warehouseId,
      pointsEarned: points,
      prescriptionId,
      createdAt: s.at
    });
    if (s.customer !== null) {
      customers[s.customer].due = round2(customers[s.customer].due + due);
      customers[s.customer].points += points;
      if (points) loyalty.push({ businessId, customerId: customers[s.customer].id, saleId, type: "EARN", points, note: `INV-${String(invNo).padStart(6, "0")}`, createdAt: s.at });
    }
    if (paid > 0) cash.push({ method: s.method, direction: "IN", amount: paid, refType: "SALE", refId: saleId, note: `INV-${String(invNo).padStart(6, "0")}`, date: s.at });
    for (const l of lines) {
      const d = defs[l.p];
      saleItems.push({ id: l.itemId, saleId, productId: products[l.p].id, quantity: D(l.qty), unitPrice: M(d.price), unitCost: M(d.cost), total: M(l.qty * d.price) });
      for (const a of l.allocs) {
        saleItemBatches.push({ saleItemId: l.itemId, batchId: a.b.id, quantity: D(a.q) });
        movements.push({ businessId, productId: products[l.p].id, type: "SALE", quantity: D(-a.q), unitCost: M(d.cost), refType: "SALE", refId: saleId, userId: s.staff ? staffId : ownerId, warehouseId, batchId: a.b.id, createdAt: s.at });
      }
      if (!l.allocs.length) {
        movements.push({ businessId, productId: products[l.p].id, type: "SALE", quantity: D(-l.qty), unitCost: M(d.cost), refType: "SALE", refId: saleId, userId: s.staff ? staffId : ownerId, warehouseId, createdAt: s.at });
      }
    }
  }

  // ---- customer payments, expenses ----
  const payments: Prisma.PaymentCreateManyInput[] = [];
  for (const c of customers) {
    if (c.due >= 200 && r() < 0.6) {
      const amount = round2(Math.floor((c.due * (0.3 + r() * 0.4)) / 10) * 10);
      const at = new Date(addDays(today, -int(r, 1, 8)).getTime() + 15 * 3_600_000);
      const pid = id();
      payments.push({ id: pid, businessId, partyType: "CUSTOMER", customerId: c.id, amount: M(amount), method: "CASH", date: at, note: "Paid part of the due", userId: ownerId });
      cash.push({ method: "CASH", direction: "IN", amount, refType: "PAYMENT", refId: pid, note: c.name, date: at });
      c.due = round2(c.due - amount);
    }
  }
  const expCats = ["Rent", "Utilities", "Salary", "Snacks & Tea"].map((name) => ({ id: id(), businessId, name }));
  const expenses: Prisma.ExpenseCreateManyInput[] = [];
  const addExpense = (cat: number, amount: number, daysAgo: number, note: string) => {
    const at = new Date(addDays(today, -daysAgo).getTime() + 13 * 3_600_000);
    const eid = id();
    expenses.push({ id: eid, businessId, categoryId: expCats[cat].id, amount: M(amount), date: at, method: "CASH", note, userId: ownerId, createdAt: at });
    cash.push({ method: "CASH", direction: "OUT", amount, refType: "EXPENSE", refId: eid, note: expCats[cat].name, date: at });
  };
  addExpense(0, type === "pharmacy" ? 18000 : 15000, 30, "Shop rent");
  addExpense(1, int(r, 2800, 3600), 9, "Electricity bill");
  addExpense(2, 9000, 1, "Staff salary");
  for (let d = 28; d > 0; d -= 4) addExpense(3, int(r, 80, 200), d, "Tea and snacks");

  for (const pu of purchases) {
    if (pu.paid > 0) cash.push({ method: "CASH", direction: "OUT", amount: pu.paid, refType: "PURCHASE", refId: pu.id, note: pu.invoiceNo, date: pu.date });
    for (const it of pu.items) {
      const batch = batches.find((b) => b.purchaseItemId === it.id);
      movements.push({ businessId, productId: products[it.p].id, type: "PURCHASE", quantity: D(it.qty), unitCost: M(it.cost), refType: "PURCHASE", refId: pu.id, userId: ownerId, warehouseId, batchId: batch?.id ?? null, createdAt: pu.date });
    }
  }
  const supplierDue = new Map<string, number>();
  for (const pu of purchases) supplierDue.set(pu.supplierId, round2((supplierDue.get(pu.supplierId) ?? 0) + pu.total - pu.paid));

  // ---- cash accounts ----
  const accounts = (["CASH", "BKASH", "NAGAD"] as const).map((t) => ({
    id: id(),
    businessId,
    name: t === "CASH" ? "Cash" : t === "BKASH" ? "bKash" : "Nagad",
    type: t,
    isDefault: true,
    openingBalance: t === "CASH" ? 150000 : 0,
    balance: t === "CASH" ? 150000 : 0
  }));
  const accOf = (m: PaymentMethod) => accounts.find((a) => a.type === m) ?? accounts[0];
  for (const c of cash) {
    const a = accOf(c.method);
    a.balance = round2(a.balance + (c.direction === "IN" ? c.amount : -c.amount));
  }

  // ---- write everything in one transaction ----
  const finalStock = defs.map((_, i) => stock[i] - sold[i]);
  const topDebtor = [...customers].sort((a, b) => b.due - a.due)[0];
  await prisma.$transaction(
    async (tx) => {
      await tx.business.create({
        data: {
          id: businessId,
          name: type === "pharmacy" ? "Shifa Pharmacy (Demo)" : "Bismillah Store (Demo)",
          phone: "01700000000",
          address: type === "pharmacy" ? "Road 7, Dhanmondi, Dhaka" : "Mirpur 10, Dhaka",
          invoiceFooter: "ধন্যবাদ! আবার আসবেন।",
          businessType: type === "pharmacy" ? "PHARMACY" : "GENERAL",
          plan: "PRO",
          planExpiresAt: expires,
          isDemo: true,
          demoExpiresAt: expires,
          demoIpHash: ipHash,
          defaultWarehouseId: warehouseId,
          loyaltyEnabled: true,
          dueReminderDays: 0
        }
      });
      await tx.user.createMany({
        data: [
          { id: ownerId, businessId, name: "Demo Owner", email: `demo-owner-${tag}@demo.stocksathi.invalid`, passwordHash, role: "OWNER" },
          { id: staffId, businessId, name: "Rina (Staff)", email: `demo-staff-${tag}@demo.stocksathi.invalid`, passwordHash, role: "STAFF", commissionPercent: 1.5 }
        ]
      });
      await tx.warehouse.create({ data: { id: warehouseId, businessId, name: "Main" } });
      await tx.category.createMany({ data: categories });
      await tx.supplier.createMany({ data: suppliers.map((s) => ({ ...s, balanceDue: M(supplierDue.get(s.id) ?? 0) })) });
      await tx.customer.createMany({
        data: customers.map((c) => ({ id: c.id, businessId, name: c.name, phone: c.phone, balanceDue: M(c.due), loyaltyPoints: c.points, creditLimit: M(5000) }))
      });
      await tx.product.createMany({
        data: products.map((p, i) => ({
          id: p.id,
          businessId,
          name: p.def.name,
          sku: p.sku,
          barcode: p.barcode,
          categoryId: catId.get(p.def.category)!,
          unit: p.def.unit,
          costPrice: M(p.def.cost),
          salePrice: M(p.def.price),
          reorderLevel: D(p.def.reorder),
          stock: D(finalStock[i]),
          trackBatch: type === "pharmacy",
          genericName: p.def.generic ?? null,
          strength: p.def.strength ?? null,
          dosageForm: p.def.form ?? null,
          manufacturer: p.def.maker ?? null,
          rxRequired: !!p.def.rx,
          createdAt: openDate
        }))
      });
      await tx.productStock.createMany({ data: products.map((p, i) => ({ productId: p.id, warehouseId, quantity: D(finalStock[i]) })) });
      await tx.purchase.createMany({
        data: purchases.map((pu) => ({
          id: pu.id,
          businessId,
          invoiceNo: pu.invoiceNo,
          supplierId: pu.supplierId,
          warehouseId,
          date: pu.date,
          subtotal: M(pu.total),
          total: M(pu.total),
          paid: M(pu.paid),
          due: M(pu.total - pu.paid),
          paymentMethod: "CASH",
          userId: ownerId,
          createdAt: pu.date
        }))
      });
      await tx.purchaseItem.createMany({
        data: purchases.flatMap((pu) => pu.items.map((it) => ({ id: it.id, purchaseId: pu.id, productId: products[it.p].id, quantity: D(it.qty), unitCost: M(it.cost), total: M(it.qty * it.cost) })))
      });
      if (batches.length) {
        await tx.productBatch.createMany({
          data: batches.map((b) => ({ id: b.id, businessId, productId: products[b.p].id, warehouseId, purchaseItemId: b.purchaseItemId, batchNo: b.batchNo, expiryDate: b.expiry, quantity: D(b.qty), initialQty: D(b.initial), unitCost: M(b.cost), createdAt: b.receivedAt }))
        });
      }
      if (prescriptions.length) await tx.prescription.createMany({ data: prescriptions });
      await tx.sale.createMany({ data: sales });
      await tx.saleItem.createMany({ data: saleItems });
      if (saleItemBatches.length) await tx.saleItemBatch.createMany({ data: saleItemBatches });
      await tx.stockMovement.createMany({ data: movements });
      if (payments.length) await tx.payment.createMany({ data: payments });
      await tx.expenseCategory.createMany({ data: expCats });
      await tx.expense.createMany({ data: expenses });
      if (loyalty.length) await tx.loyaltyTransaction.createMany({ data: loyalty });
      await tx.account.createMany({ data: accounts.map((a) => ({ ...a, openingBalance: M(a.openingBalance), balance: M(a.balance) })) });
      await tx.cashEntry.createMany({
        data: cash.map((c) => ({ businessId, accountId: accOf(c.method).id, direction: c.direction, amount: M(c.amount), refType: c.refType, refId: c.refId, note: c.note, userId: ownerId, date: c.date, createdAt: c.date }))
      });
      await tx.sequence.createMany({
        data: [
          { businessId, key: "INV", value: invNo },
          { businessId, key: "PUR", value: purNo }
        ]
      });
      // Premium features ready to explore
      const wholesale = id();
      await tx.priceList.create({ data: { id: wholesale, businessId, name: "Wholesale", note: "5% below retail for regular buyers" } });
      await tx.priceListItem.createMany({ data: products.slice(0, 6).map((p) => ({ priceListId: wholesale, productId: p.id, minQty: D(1), price: M(Math.round(p.def.price * 0.95 * 100) / 100) })) });
      await tx.customer.update({ where: { id: customers[6].id }, data: { priceListId: wholesale } });
      await tx.coupon.create({ data: { businessId, code: "WELCOME10", description: "10% off, up to ৳50", type: "PERCENT", value: M(10), maxDiscount: M(50), minAmount: M(200) } });
      if (topDebtor.due >= 300) {
        const parts = 3;
        const each = Math.floor((topDebtor.due / parts) * 100) / 100;
        await tx.installmentPlan.create({
          data: {
            businessId,
            customerId: topDebtor.id,
            totalAmount: M(topDebtor.due),
            count: parts,
            frequency: "WEEKLY",
            startDate: addDays(today, -9),
            note: "Demo installment plan",
            userId: ownerId,
            installments: {
              create: [0, 1, 2].map((k) => ({ seq: k + 1, dueDate: addDays(today, -9 + 7 * k), amount: M(k === parts - 1 ? topDebtor.due - each * (parts - 1) : each) }))
            }
          }
        });
      }
      const low = products.map((p, i) => ({ p, i })).filter(({ i }) => finalStock[i] <= defs[i].reorder);
      if (low.length) {
        await tx.purchaseOrder.create({
          data: {
            businessId,
            poNo: "PO-000001",
            supplierId: supplierOf(low[0].i).id,
            warehouseId,
            note: "Restock low items",
            subtotal: M(low.reduce((t, { i }) => t + defs[i].reorder * 2 * defs[i].cost, 0)),
            userId: ownerId,
            items: { create: low.map(({ p, i }) => ({ productId: p.id, quantity: D(defs[i].reorder * 2), unitCost: M(defs[i].cost) })) }
          }
        });
        await tx.sequence.create({ data: { businessId, key: "PO", value: 1 } });
      }
    },
    { timeout: 60_000, maxWait: 10_000 }
  );
  return { businessId, ownerId, staffId };
}

/** Deletes a business and all its data (rows that do not cascade from the business are removed first). */
export async function deleteBusinessData(businessId: string) {
  await prisma.$transaction(
    async (tx) => {
      await tx.saleReturnItem.deleteMany({ where: { saleReturn: { businessId } } });
      await tx.purchaseReturnItem.deleteMany({ where: { purchaseReturn: { businessId } } });
      await tx.stockTransferItem.deleteMany({ where: { transfer: { businessId } } });
      await tx.saleItem.deleteMany({ where: { sale: { businessId } } });
      await tx.purchaseItem.deleteMany({ where: { purchase: { businessId } } });
      await tx.business.delete({ where: { id: businessId } });
    },
    { timeout: 60_000 }
  );
}

/** Removes demo businesses past their expiry */
export async function cleanupDemos(limit = 20) {
  const old = await prisma.business.findMany({ where: { isDemo: true, demoExpiresAt: { lt: new Date() } }, select: { id: true }, take: limit });
  for (const b of old) await deleteBusinessData(b.id);
  return old.length;
}
