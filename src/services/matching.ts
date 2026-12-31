// Fuzzy name matching for AI scans and imports (Bangla and English names).
import { prisma } from "../lib/prisma";

export function normName(s: string) {
  return s
    .toLowerCase()
    .normalize("NFC")
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function bigrams(s: string) {
  const t = ` ${s} `;
  const out = new Map<string, number>();
  for (let i = 0; i < t.length - 1; i++) {
    const g = t.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

/** Dice coefficient on character bigrams, 0..1 */
export function similarity(a: string, b: string) {
  const x = normName(a);
  const y = normName(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const A = bigrams(x);
  const B = bigrams(y);
  let inter = 0;
  for (const [g, n] of A) inter += Math.min(n, B.get(g) ?? 0);
  const total = [...A.values()].reduce((s, n) => s + n, 0) + [...B.values()].reduce((s, n) => s + n, 0);
  return (2 * inter) / total;
}

export interface Candidate {
  id: string;
  name: string;
  sku?: string | null;
  barcode?: string | null;
}

export function bestMatch<T extends Candidate>(name: string, list: T[], min = 0.55, code?: string | null) {
  if (code) {
    const exact = list.find((c) => c.barcode === code || c.sku === code);
    if (exact) return { item: exact, score: 1, by: "code" as const };
  }
  let best: T | null = null;
  let score = 0;
  for (const c of list) {
    const s = similarity(name, c.name);
    if (s > score) {
      score = s;
      best = c;
    }
  }
  return best && score >= min ? { item: best, score: Math.round(score * 100) / 100, by: "name" as const } : null;
}

export async function productCandidates(businessId: string) {
  return prisma.product.findMany({
    where: { businessId, active: true },
    select: { id: true, name: true, sku: true, barcode: true, costPrice: true, salePrice: true, unit: true }
  });
}
