import type { Prisma } from "@prisma/client";
import { prisma } from "./prisma";

/** Interactive transaction with generous timeouts (Neon computes can be cold). */
export function withTx<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, opts: { timeout?: number } = {}): Promise<T> {
  return prisma.$transaction(fn, { maxWait: 10000, timeout: opts.timeout ?? 20000 });
}
