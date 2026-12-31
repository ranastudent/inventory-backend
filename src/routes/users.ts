import { Router } from "express";
import { listSessions } from "./auth";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { HttpError, badRequest, notFound } from "../lib/errors";
import { bid, blockDemo, requireRole } from "../middleware/auth";
import { withTx } from "../lib/tx";
import { logActivity } from "../lib/activity";
import { assertWithinLimit } from "../services/plans";

export const usersRouter = Router();
usersRouter.use(requireRole("OWNER"));

const select = { id: true, name: true, email: true, role: true, active: true, commissionPercent: true, totpEnabled: true, createdAt: true } as const;

usersRouter.get("/", async (req, res) => {
  res.json(await prisma.user.findMany({ where: { businessId: bid(req) }, orderBy: { createdAt: "asc" }, select }));
});

const createSchema = z.object({
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(100),
  role: z.enum(["MANAGER", "STAFF"])
});

usersRouter.post("/", blockDemo, async (req, res) => {
  const data = createSchema.parse(req.body);
  if (await prisma.user.findUnique({ where: { email: data.email } })) throw new HttpError(409, "An account with this email already exists");
  const user = await withTx(async (tx) => {
    await assertWithinLimit(tx, bid(req), "users");
    const u = await tx.user.create({
      data: { businessId: bid(req), name: data.name, email: data.email, role: data.role, passwordHash: await bcrypt.hash(data.password, 10) },
      select
    });
    await logActivity(tx, req, "create", "user", u.id, { email: u.email, role: u.role });
    return u;
  });
  res.status(201).json(user);
});

const updateSchema = z.object({
  name: z.string().trim().min(2).max(80).optional(),
  role: z.enum(["MANAGER", "STAFF"]).optional(),
  active: z.boolean().optional(),
  password: z.string().min(8).max(100).optional(),
  commissionPercent: z.coerce.number().min(0).max(100).optional()
});

usersRouter.patch("/:id", async (req, res) => {
  const data = updateSchema.parse(req.body);
  const existing = await prisma.user.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!existing) throw notFound("User");
  if (existing.role === "OWNER" && (data.role || data.active === false)) throw badRequest("The owner's role or status cannot be changed");
  const user = await withTx(async (tx) => {
    const u = await tx.user.update({
      where: { id: existing.id },
      data: {
        name: data.name,
        role: data.role,
        active: data.active,
        commissionPercent: data.commissionPercent,
        passwordHash: data.password ? await bcrypt.hash(data.password, 10) : undefined
      },
      select
    });
    // A new password or deactivation ends the user's logins
    if (data.password || data.active === false) await tx.userSession.updateMany({ where: { userId: u.id, revokedAt: null }, data: { revokedAt: new Date() } });
    await logActivity(tx, req, "update", "user", u.id, { role: data.role, active: data.active, passwordChanged: !!data.password });
    return u;
  });
  res.json(user);
});

// Devices a member is logged in on, and logging them out everywhere
usersRouter.get("/:id/sessions", async (req, res) => {
  const u = await prisma.user.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!u) throw notFound("User");
  res.json(await listSessions(u.id, req.user!.sessionId));
});

usersRouter.delete("/:id/sessions", async (req, res) => {
  const u = await prisma.user.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!u) throw notFound("User");
  const r = await prisma.userSession.updateMany({ where: { userId: u.id, revokedAt: null, NOT: { id: req.user!.sessionId ?? "" } }, data: { revokedAt: new Date() } });
  await logActivity(prisma, req, "logout_everywhere", "user", u.id, { sessions: r.count });
  res.json({ revoked: r.count });
});

// Lost phone: the owner turns off a member's two-step login so they can set it up again
usersRouter.post("/:id/2fa/reset", async (req, res) => {
  const u = await prisma.user.findFirst({ where: { id: String(req.params.id), businessId: bid(req) } });
  if (!u) throw notFound("User");
  if (u.id === req.user!.id) throw badRequest("Use your recovery codes, or POST /api/auth/2fa/disable");
  await prisma.user.update({ where: { id: u.id }, data: { totpEnabled: false, totpSecret: null, totpPending: null, totpLastStep: null, recoveryCodes: [], twoFactorFailures: 0, twoFactorLockedUntil: null } });
  await prisma.userSession.updateMany({ where: { userId: u.id, revokedAt: null }, data: { revokedAt: new Date() } });
  await logActivity(prisma, req, "reset_2fa", "user", u.id, {});
  res.json({ twoFactorEnabled: false });
});
