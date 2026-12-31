// Understands short shop phrases in Bangla, Banglish or English, e.g.
// "রহিমকে ২ কেজি চিনি আর দেড় লিটার তেল বাকিতে" or "2 kg sugar and 1 oil for Karim cash".
import { normName, similarity } from "./matching";

const BN_DIGITS = "০১২৩৪৫৬৭৮৯";
const NUMBER_WORDS: Record<string, number> = Object.fromEntries(
  Object.entries({
    এক: 1, একটা: 1, একটি: 1, দুই: 2, দুটো: 2, দুটি: 2, দুইটা: 2, তিন: 3, তিনটা: 3, তিনটি: 3, চার: 4, চারটা: 4, পাঁচ: 5, পাঁচটা: 5,
    ছয়: 6, সাত: 7, আট: 8, নয়: 9, দশ: 10, এগারো: 11, বারো: 12, পনেরো: 15, বিশ: 20, কুড়ি: 20, পঁচিশ: 25, ত্রিশ: 30, চল্লিশ: 40,
    পঞ্চাশ: 50, একশ: 100, একশো: 100, আধা: 0.5, আধ: 0.5, হাফ: 0.5, দেড়: 1.5, আড়াই: 2.5,
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, half: 0.5, dozen: 12, ek: 1, dui: 2, tin: 3, char: 4, pach: 5
  } as Record<string, number>).map(([k, v]) => [k.normalize("NFC"), v])
);
const nfcSet = (xs: string[]) => new Set(xs.map((x) => x.normalize("NFC")));
const UNIT_WORDS = nfcSet([
  "কেজি", "কিলো", "kg", "kgs", "kilo", "লিটার", "litre", "liter", "ltr", "l", "পিস", "pcs", "pc", "piece", "pieces", "টা", "টি", "খানা", "প্যাকেট",
  "packet", "pack", "বোতল", "bottle", "গ্রাম", "gram", "grams", "g", "gm", "ডজন", "বস্তা", "bag", "box", "বক্স", "কার্টন"
]);
const GRAM = nfcSet(["গ্রাম", "gram", "grams", "g", "gm"]);
const DOZEN = nfcSet(["ডজন", "dozen"]);
const STOP = nfcSet(["আর", "এবং", "ও", "and", "&", "plus", "দাও", "দিন", "দেন", "চাই", "লাগবে", "নিব", "নেব", "নিবো", "পাঠান", "please", "plz"]);

export function toAsciiDigits(s: string) {
  return s.replace(/[০-৯]/g, (d) => String(BN_DIGITS.indexOf(d)));
}

export function tokenize(text: string) {
  return normName(toAsciiDigits(text))
    .replace(/(\d)(?=[^\d\s.])/gu, "$1 ")
    .replace(/(?<=[^\d\s.])(\d)/gu, " $1")
    .split(" ")
    .filter(Boolean);
}

function numberOf(tok: string): number | null {
  if (/^\d+(\.\d+)?$/.test(tok)) return Number(tok);
  return NUMBER_WORDS[tok] ?? null;
}

export interface ProductLike {
  id: string;
  name: string;
  unit?: string | null;
  sku?: string | null;
  barcode?: string | null;
}

export interface FoundItem<P extends ProductLike> {
  product: P;
  quantity: number;
  score: number;
  mention: string;
  start: number;
  end: number;
}

/** Finds products mentioned in the text with quantities (default 1). */
export function findItems<P extends ProductLike>(text: string, products: P[], min = 0.72): FoundItem<P>[] {
  const tokens = tokenize(text);
  const candidates: { product: P; score: number; start: number; end: number }[] = [];
  for (const p of products) {
    const nameTokens = tokenize(p.name).filter((t) => numberOf(t) === null && !UNIT_WORDS.has(t));
    const name = nameTokens.join(" ");
    if (!name) continue;
    const n = nameTokens.length;
    let best = { score: 0, start: -1, end: -1 };
    for (let size = Math.max(1, n - 1); size <= n + 1; size++) {
      for (let i = 0; i + size <= tokens.length; i++) {
        const win = tokens.slice(i, i + size);
        if (win.some((t) => numberOf(t) !== null || STOP.has(t))) continue;
        const w = win.join(" ");
        const s = name.length < 3 || w.length < 3 ? (w === name ? 1 : 0) : similarity(w, name);
        // Bangla case endings: "চিনির", "তেলের"
        const s2 = win.length === 1 && w.length > name.length && w.startsWith(name) && w.length - name.length <= 2 ? 0.9 : 0;
        const score = Math.max(s, s2) - Math.abs(size - n) * 0.02;
        if (score > best.score) best = { score, start: i, end: i + size };
      }
    }
    if (best.score >= min) candidates.push({ product: p, ...best });
  }
  candidates.sort((a, b) => b.score - a.score || b.end - b.start - (a.end - a.start));
  const taken: boolean[] = [];
  const found: FoundItem<P>[] = [];
  for (const c of candidates) {
    let free = true;
    for (let i = c.start; i < c.end; i++) if (taken[i]) free = false;
    if (!free || found.some((f) => f.product.id === c.product.id)) continue;
    for (let i = c.start; i < c.end; i++) taken[i] = true;
    found.push({ product: c.product, quantity: 1, score: Math.round(c.score * 100) / 100, mention: tokens.slice(c.start, c.end).join(" "), start: c.start, end: c.end });
  }
  found.sort((a, b) => a.start - b.start);
  // Quantity: nearest number in the 3 tokens before the mention (after the previous mention), else right after it
  found.forEach((f, idx) => {
    const prevEnd = idx > 0 ? found[idx - 1].end : 0;
    const nextStart = idx + 1 < found.length ? found[idx + 1].start : tokens.length;
    const pick = (from: number, to: number, dir: 1 | -1) => {
      for (let i = dir === -1 ? to - 1 : from; dir === -1 ? i >= from : i < to; i += dir) {
        const q = numberOf(tokens[i]);
        if (q !== null) {
          const unit = tokens[i + 1] ?? "";
          let qty = q;
          if (GRAM.has(unit) && /kg|কেজি/i.test(f.product.unit ?? "")) qty = q / 1000;
          if (DOZEN.has(unit) && !/ডজন|dozen/i.test(f.product.unit ?? "")) qty = q * 12;
          // "500 গ্রাম" + product sold by kg; "1 ডজন" + product sold by piece
          return qty;
        }
      }
      return null;
    };
    const q = pick(Math.max(prevEnd, f.start - 3), f.start, -1) ?? pick(f.end, Math.min(nextStart, f.end + 3), 1);
    if (q !== null && q > 0) f.quantity = Math.round(q * 1000) / 1000;
  });
  return found;
}

export interface PaymentHint {
  mode: "due" | "cash" | "partial" | null;
  amount: number | null;
  method: "CASH" | "BKASH" | "NAGAD" | "CARD" | "BANK" | null;
}

export function paymentOf(text: string): PaymentHint {
  const t = toAsciiDigits(text.toLowerCase());
  let method: PaymentHint["method"] = null;
  if (/বিকাশ|bkash/.test(t)) method = "BKASH";
  else if (/nagad app|নগদ অ্যাপ|নগদে পাঠ/.test(t)) method = "NAGAD";
  else if (/কার্ড|card/.test(t)) method = "CARD";
  const paid = t.match(/(\d+(?:\.\d+)?)\s*(?:টাকা|tk|taka)?\s*(?:দিয়েছে|দিয়েছে|দিল|দিলো|দিছে|জমা|paid|advance|অগ্রিম)/) ?? t.match(/(?:paid|জমা|অগ্রিম)\s*(\d+(?:\.\d+)?)/);
  if (paid) return { mode: "partial", amount: Number(paid[1]), method: method ?? "CASH" };
  if (/বাকি|বাকিতে|baki|due|credit|ধার/.test(t)) return { mode: "due", amount: null, method };
  if (/নগদ|ক্যাশ|cash|পরিশোধ|পুরো টাকা/.test(t) || method) return { mode: "cash", amount: null, method: method ?? "CASH" };
  return { mode: null, amount: null, method: null };
}

/** Customer named like "রহিমকে", "রহিমের", "for Karim", "to Karim", "customer Karim". */
export function findCustomer<C extends { id: string; name: string }>(text: string, customers: C[]) {
  const tokens = tokenize(text);
  const names: string[] = [];
  tokens.forEach((t, i) => {
    const m = t.match(/^(.{2,})(কে|এর|ের|র)$/u);
    if (m) names.push(m[1]);
    if (["for", "to", "customer", "কাস্টমার"].includes(t) && tokens[i + 1]) names.push(tokens[i + 1]);
  });
  let best: { customer: C; score: number } | null = null;
  for (const c of customers) {
    const first = normName(c.name).split(" ")[0];
    for (const n of names) {
      const s = Math.max(similarity(n, first), similarity(n, normName(c.name)));
      if (s >= 0.8 && (!best || s > best.score)) best = { customer: c, score: Math.round(s * 100) / 100 };
    }
  }
  return best;
}

export function extractPhone(text: string) {
  const m = toAsciiDigits(text).replace(/[\s-]/g, "").match(/(?:\+?88)?01[3-9]\d{8}/);
  return m ? m[0] : null;
}

export function isBangla(text: string) {
  return /[\u0980-\u09FF]/.test(text);
}
