// Public demo: anyone can open a private, pre-filled shop (general store or pharmacy) for 24 hours.
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { HttpError } from "../lib/errors";
import { sha256 } from "../lib/secretBox";
import { cleanupDemos, createDemoBusiness, DEMO_HOURS, type DemoType } from "../services/demo";
import { startSession } from "./auth";

export const demoRouter = Router();

const TYPES = [
  { type: "pharmacy", name: "Pharmacy / ফার্মেসি", description: "Medicines with generic names, batches and expiry dates, alternatives, prescriptions" },
  { type: "general", name: "General store / মুদি দোকান", description: "Groceries, walk-in and credit customers, cashbook, price lists" }
];

demoRouter.get("/types", (_req, res) => {
  res.json({ hours: DEMO_HOURS, plan: "PRO", types: TYPES });
});

const PER_IP_PER_HOUR = 5;
const GLOBAL_ACTIVE_LIMIT = 300;
let lastCleanup = 0;

demoRouter.post("/", async (req, res) => {
  const { type } = z.object({ type: z.enum(["pharmacy", "general"]).default("pharmacy") }).parse(req.body ?? {});
  // Expired demos are removed now and then without waiting for the cron job
  if (Date.now() - lastCleanup > 10 * 60_000) {
    lastCleanup = Date.now();
    void cleanupDemos().catch(() => undefined);
  }
  const ipHash = sha256(`demo:${req.ip ?? "unknown"}`).slice(0, 32);
  const hourAgo = new Date(Date.now() - 3_600_000);
  const [recent, active] = await Promise.all([
    prisma.business.count({ where: { isDemo: true, demoIpHash: ipHash, createdAt: { gte: hourAgo } } }),
    prisma.business.count({ where: { isDemo: true, demoExpiresAt: { gt: new Date() } } })
  ]);
  if (recent >= PER_IP_PER_HOUR) throw new HttpError(429, "Too many demos from this network. Please try again in an hour.");
  if (active >= GLOBAL_ACTIVE_LIMIT) throw new HttpError(503, "The demo is busy right now. Please try again later.");

  const demo = await createDemoBusiness(type as DemoType, ipHash);
  const owner = await prisma.user.findUniqueOrThrow({ where: { id: demo.ownerId }, include: { business: true } });
  const token = await startSession(owner, req);
  res.status(201).json({
    token,
    user: { id: owner.id, name: owner.name, email: owner.email, role: owner.role, businessId: owner.businessId, twoFactorEnabled: false },
    business: { id: owner.business.id, name: owner.business.name, businessType: owner.business.businessType, isDemo: true, demoExpiresAt: owner.business.demoExpiresAt },
    expiresAt: owner.business.demoExpiresAt,
    note: `This demo shop is private to you and is deleted after ${DEMO_HOURS} hours. SMS, AI, API keys and adding users are off in the demo.`
  });
});
