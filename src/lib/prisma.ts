import { PrismaClient } from "@prisma/client";

const log: ("warn" | "error")[] =
  process.env.NODE_ENV === "development" ? ["warn", "error"] : process.env.NODE_ENV === "test" ? [] : ["error"];

export const prisma = new PrismaClient({ log });
