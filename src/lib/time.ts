// Bangladesh Standard Time is UTC+6 all year (no DST), so business days are computed with a fixed offset.
export const BD_OFFSET_MS = 6 * 60 * 60 * 1000;

/** Start of the Bangladesh calendar day containing `d`, as a UTC Date */
export function startOfBdDay(d = new Date()): Date {
  const local = new Date(d.getTime() + BD_OFFSET_MS);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - BD_OFFSET_MS);
}

export function startOfBdMonth(d = new Date()): Date {
  const local = new Date(d.getTime() + BD_OFFSET_MS);
  local.setUTCDate(1);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - BD_OFFSET_MS);
}

export function addDays(d: Date, days: number): Date {
  return new Date(d.getTime() + days * 24 * 60 * 60 * 1000);
}

/** YYYY-MM-DD of the Bangladesh calendar day */
export function bdDateKey(d: Date): string {
  return new Date(d.getTime() + BD_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Parses a `from`/`to` query value. A bare date (YYYY-MM-DD) is a Bangladesh calendar day:
 * `from` = its start, `to` = the start of the following day (exclusive).
 */
export function parseRange(from?: string, to?: string, defaultDays = 30): { from: Date; to: Date } {
  const parse = (v: string, end: boolean) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      const start = new Date(new Date(`${v}T00:00:00Z`).getTime() - BD_OFFSET_MS);
      return end ? addDays(start, 1) : start;
    }
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new Error("bad date");
    return d;
  };
  const toDate = to ? parse(to, true) : addDays(startOfBdDay(), 1);
  const fromDate = from ? parse(from, false) : addDays(toDate, -defaultDays);
  return { from: fromDate, to: toDate };
}
