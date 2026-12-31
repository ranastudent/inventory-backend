import type { Prisma } from "@prisma/client";

/** Atomically increments a per-business counter and returns e.g. "INV-000042". */
export async function nextNumber(tx: Prisma.TransactionClient, businessId: string, prefix: string): Promise<string> {
  const rows = await tx.$queryRaw<{ value: number }[]>`
    INSERT INTO "Sequence" ("businessId", "key", "value") VALUES (${businessId}, ${prefix}, 1)
    ON CONFLICT ("businessId", "key") DO UPDATE SET "value" = "Sequence"."value" + 1
    RETURNING "value"`;
  return `${prefix}-${String(rows[0].value).padStart(6, "0")}`;
}
