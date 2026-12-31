import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { bid, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { zMoney, zOptText } from "../lib/validate";

export const settingsRouter = Router();

export const settingsSelect = {
  id: true,
  name: true,
  phone: true,
  address: true,
  currency: true,
  vatPercent: true,
  invoiceFooter: true,
  language: true,
  aiDailyLimit: true
} as const;

settingsRouter.get("/", async (req, res) => {
  res.json(await prisma.business.findUniqueOrThrow({ where: { id: bid(req) }, select: settingsSelect }));
});

const updateSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  phone: zOptText(30),
  address: zOptText(300),
  vatPercent: zMoney().refine((d) => d.lessThanOrEqualTo(100), "VAT % must be between 0 and 100").optional(),
  invoiceFooter: zOptText(500),
  language: z.enum(["bn", "en"]).optional()
});

settingsRouter.put("/", requireRole("OWNER"), async (req, res) => {
  const data = updateSchema.parse(req.body);
  const updated = await withTx(async (tx) => {
    const b = await tx.business.update({ where: { id: bid(req) }, data, select: settingsSelect });
    await logActivity(tx, req, "update", "settings", b.id, Object.keys(data));
    return b;
  });
  res.json(updated);
});
