import type { Prisma } from "@prisma/client";
import type { Request } from "express";

type Tx = Prisma.TransactionClient;

/** Writes an ActivityLog row inside the caller's transaction. */
export async function logActivity(
  tx: Tx,
  req: Request,
  action: string,
  entity: string,
  entityId?: string | null,
  meta?: Prisma.InputJsonValue
) {
  await tx.activityLog.create({
    data: {
      businessId: req.user!.businessId,
      userId: req.user!.id,
      action,
      entity,
      entityId: entityId ?? null,
      meta: meta ?? undefined
    }
  });
}
