import type { AlertSeverity, Prisma } from "@prisma/client";
import type { Request } from "express";
import { BD_OFFSET_MS } from "../lib/time";
import { dec } from "../lib/decimal";

type Tx = Prisma.TransactionClient;

export type AnomalyEvent =
  | { kind: "sale"; entityId: string; label: string; lines: { name: string; unitPrice: Prisma.Decimal; unitCost: Prisma.Decimal; quantity: Prisma.Decimal }[] }
  | { kind: "adjust"; entityId: string; label: string; quantity: Prisma.Decimal; unitCost: Prisma.Decimal }
  | { kind: "purchase" | "product_update" | "payment" | "expense" | "sale_return" | "transfer"; entityId: string; label: string };

export function bdHour(d = new Date()) {
  return new Date(d.getTime() + BD_OFFSET_MS).getUTCHours();
}

export function isOddHour(hour: number, start: number, end: number) {
  if (start === end) return false;
  return start > end ? hour >= start || hour < end : hour >= start && hour < end;
}

/**
 * Flags suspicious writes as Alerts in the same transaction: sales below cost,
 * large stock adjustments and activity at odd hours (Bangladesh time).
 */
export async function detectAnomalies(tx: Tx, req: Request, e: AnomalyEvent, now = new Date()) {
  const businessId = req.user!.businessId;
  const b = await tx.business.findUniqueOrThrow({
    where: { id: businessId },
    select: { largeAdjustmentValue: true, oddHourStart: true, oddHourEnd: true }
  });
  const alerts: { type: string; severity: AlertSeverity; message: string; meta?: Prisma.InputJsonValue }[] = [];

  if (e.kind === "sale") {
    const below = e.lines.filter((l) => l.unitCost.greaterThan(0) && l.unitPrice.lessThan(l.unitCost));
    if (below.length) {
      const loss = below.reduce((a, l) => a.add(l.unitCost.sub(l.unitPrice).mul(l.quantity)), dec(0)).toDecimalPlaces(2);
      alerts.push({
        type: "SALE_BELOW_COST",
        severity: "WARNING",
        message: `${e.label}: ${below.map((l) => `${l.name} sold at ${l.unitPrice} (cost ${l.unitCost})`).join("; ")}. Loss ৳${loss}`,
        meta: { loss: loss.toString(), items: below.map((l) => ({ name: l.name, unitPrice: l.unitPrice.toString(), unitCost: l.unitCost.toString() })) }
      });
    }
  }
  if (e.kind === "adjust") {
    const value = e.quantity.abs().mul(e.unitCost).toDecimalPlaces(2);
    if (b.largeAdjustmentValue.greaterThan(0) && value.greaterThanOrEqualTo(b.largeAdjustmentValue)) {
      alerts.push({
        type: "LARGE_ADJUSTMENT",
        severity: value.greaterThanOrEqualTo(b.largeAdjustmentValue.mul(5)) ? "CRITICAL" : "WARNING",
        message: `${e.label}: stock adjusted by ${e.quantity} (worth ৳${value}) by ${req.user!.name}`,
        meta: { quantity: e.quantity.toString(), value: value.toString() }
      });
    }
  }
  const hour = bdHour(now);
  if (isOddHour(hour, b.oddHourStart, b.oddHourEnd)) {
    alerts.push({
      type: "ODD_HOUR_ACTIVITY",
      severity: "INFO",
      message: `${e.kind.replace("_", " ")} ${e.label} by ${req.user!.name} at ${String(hour).padStart(2, "0")}:00 Bangladesh time`,
      meta: { hour, kind: e.kind }
    });
  }
  if (alerts.length) {
    await tx.alert.createMany({
      data: alerts.map((a) => ({ businessId, userId: req.user!.id, entity: e.kind, entityId: e.entityId, ...a }))
    });
  }
  return alerts;
}
