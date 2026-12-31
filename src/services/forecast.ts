// Demand forecast: damped-trend moving average with day-of-week seasonality.
import { prisma } from "../lib/prisma";
import { BD_OFFSET_MS, addDays, bdDateKey, startOfBdDay } from "../lib/time";
import { dailyUnitsSold, meanStd, series } from "./reorder";

export interface ForecastDay {
  date: string;
  units: number;
  low: number;
  high: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
/** Weekday (0 = Sunday) of an instant on the Bangladesh calendar */
const bdDow = (d: Date) => new Date(d.getTime() + BD_OFFSET_MS).getUTCDay();

/** Pure forecasting on a daily history (oldest first); `firstDay` is the date of history[0]. */
export function forecastSeries(history: number[], firstDay: Date, horizon: number) {
  const n = history.length;
  const window = Math.min(14, n);
  const last = history.slice(n - window);
  const prev = history.slice(Math.max(0, n - 2 * window), n - window);
  const level = meanStd(last).mean;
  const prevLevel = prev.length >= 7 ? meanStd(prev).mean : level;
  // Damped trend, at most ±50% over the window
  let trendPerDay = (level - prevLevel) / window;
  const cap = (level * 0.5) / window;
  trendPerDay = Math.max(-cap, Math.min(cap, trendPerDay));

  // Day-of-week index (needs two full weeks of history and some sales)
  const overall = meanStd(history).mean;
  const index = Array(7).fill(1) as number[];
  if (n >= 14 && overall > 0) {
    const sums = Array(7).fill(0) as number[];
    const counts = Array(7).fill(0) as number[];
    history.forEach((u, i) => {
      const dow = bdDow(addDays(firstDay, i));
      sums[dow] += u;
      counts[dow]++;
    });
    for (let d = 0; d < 7; d++) if (counts[d]) index[d] = Math.max(0.3, Math.min(3, sums[d] / counts[d] / overall));
  }
  // Residual spread of the fitted level for an 80% band
  const resid = last.map((u, i) => u - level * index[bdDow(addDays(firstDay, n - window + i))]);
  const spread = 1.28 * meanStd(resid).std;

  const start = addDays(firstDay, n);
  const days: ForecastDay[] = [];
  for (let h = 0; h < horizon; h++) {
    const date = addDays(start, h);
    const base = Math.max(0, level + trendPerDay * (h + 1) * 0.5);
    const units = base * index[bdDow(date)];
    days.push({ date: bdDateKey(date), units: r2(units), low: r2(Math.max(0, units - spread)), high: r2(units + spread) });
  }
  const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    level: r2(level),
    trendPerDay: r2(trendPerDay),
    trend: Math.abs(trendPerDay) < 0.01 * Math.max(level, 0.01) ? "flat" : trendPerDay > 0 ? "up" : "down",
    seasonality: Object.fromEntries(index.map((v, d) => [weekdayNames[d], r2(v)])),
    days,
    total: r2(days.reduce((s, d) => s + d.units, 0))
  };
}

export async function forecastProducts(businessId: string, opts: { productIds?: string[]; historyDays?: number; horizon?: number } = {}) {
  const historyDays = opts.historyDays ?? 56;
  const horizon = opts.horizon ?? 14;
  const today = startOfBdDay();
  const from = addDays(today, -historyDays);
  const sold = await dailyUnitsSold(businessId, from, today, opts.productIds);
  const ids = opts.productIds ?? [...sold.keys()];
  const products = await prisma.product.findMany({
    where: { businessId, id: { in: ids } },
    select: { id: true, name: true, unit: true, stock: true, reorderLevel: true }
  });
  return products.map((p) => {
    const history = series(sold.get(p.id), from, historyDays);
    const f = forecastSeries(history, from, horizon);
    let left = Number(p.stock);
    let stockoutDate: string | null = left <= 0 ? bdDateKey(today) : null;
    for (const d of f.days) {
      if (stockoutDate) break;
      left -= d.units;
      if (left <= 0) stockoutDate = d.date;
    }
    const avg = f.total / horizon;
    return {
      product: p,
      method: "moving-average (14d) + damped trend + weekday seasonality",
      historyDays,
      horizon,
      history: history.map((u, i) => ({ date: bdDateKey(addDays(from, i)), units: u })),
      ...f,
      daysOfCover: avg > 0 ? r2(Number(p.stock) / avg) : null,
      stockoutDate
    };
  });
}
