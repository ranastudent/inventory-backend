import { Router, type Request } from "express";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { z } from "zod";
import type { User } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { HttpError, badRequest, notFound } from "../lib/errors";
import { env } from "../lib/env";
import { blockDemo, denyApiKey, requireAuth, signToken, tokenLifetimeMs } from "../middleware/auth";
import { newTotpSecret, otpauthUri, verifyTotp } from "../lib/totp";
import { open, seal, sha256 } from "../lib/secretBox";
import { logActivity } from "../lib/activity";

export const authRouter = Router();

const registerSchema = z.object({
  businessName: z.string().trim().min(2).max(120),
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(100),
  phone: z.string().trim().max(30).optional(),
  businessType: z.enum(["GENERAL", "PHARMACY"]).optional()
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1)
});

export function publicUser(u: { id: string; name: string; email: string; role: string; businessId: string; totpEnabled?: boolean }) {
  return { id: u.id, name: u.name, email: u.email, role: u.role, businessId: u.businessId, twoFactorEnabled: !!u.totpEnabled };
}

const publicBusiness = (b: { id: string; name: string; businessType?: string; isDemo?: boolean; demoExpiresAt?: Date | null }) => ({
  id: b.id,
  name: b.name,
  businessType: b.businessType ?? "GENERAL",
  isDemo: !!b.isDemo,
  demoExpiresAt: b.demoExpiresAt ?? null
});

/** Starts a login session and returns its token */
export async function startSession(user: Pick<User, "id" | "businessId" | "role" | "name">, req: Request) {
  const s = await prisma.userSession.create({
    data: {
      userId: user.id,
      businessId: user.businessId,
      ip: req.ip ?? null,
      userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300) || null,
      expiresAt: new Date(Date.now() + tokenLifetimeMs())
    }
  });
  return signToken({ ...user, sid: s.id });
}

// Sign up: creates a new business with its OWNER account (multi-tenant / SaaS ready)
authRouter.post("/register", async (req, res) => {
  const data = registerSchema.parse(req.body);
  const exists = await prisma.user.findUnique({ where: { email: data.email } });
  if (exists) throw new HttpError(409, "An account with this email already exists");

  const passwordHash = await bcrypt.hash(data.password, 10);
  const business = await prisma.business.create({
    data: {
      name: data.businessName,
      phone: data.phone,
      businessType: data.businessType ?? "GENERAL",
      users: { create: { name: data.name, email: data.email, passwordHash, role: "OWNER" } }
    },
    include: { users: true }
  });
  const user = business.users[0];
  const token = await startSession(user, req);
  res.status(201).json({ token, user: publicUser(user), business: publicBusiness(business) });
});

// ---------------- Two-step login ----------------
const CHALLENGE_MINUTES = 5;
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;

function challengeToken(userId: string) {
  return jwt.sign({ id: userId, purpose: "2fa" }, env.jwtSecret, { expiresIn: `${CHALLENGE_MINUTES}m` });
}

authRouter.post("/login", async (req, res) => {
  const data = loginSchema.parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: data.email }, include: { business: true } });
  if (!user || !user.active || !(await bcrypt.compare(data.password, user.passwordHash))) {
    throw new HttpError(401, "Invalid email or password");
  }
  if (user.totpEnabled) {
    // Password was right; the code from the authenticator app is still needed
    return res.json({ twoFactorRequired: true, challengeToken: challengeToken(user.id), expiresInSeconds: CHALLENGE_MINUTES * 60 });
  }
  const token = await startSession(user, req);
  res.json({ token, user: publicUser(user), business: publicBusiness(user.business) });
});

const normCode = (c: string) => c.replace(/[\s-]/g, "").toUpperCase();

/** Checks a TOTP or recovery code, with lockout after repeated failures. Consumes recovery codes and blocks code reuse. */
async function checkSecondFactor(user: User, code: string) {
  if (user.twoFactorLockedUntil && user.twoFactorLockedUntil > new Date()) {
    throw new HttpError(429, "Too many wrong codes. Try again in a few minutes.");
  }
  let ok = false;
  let usedRecovery = false;
  const c = normCode(code);
  if (/^\d{6}$/.test(c) && user.totpSecret) {
    const step = verifyTotp(open(user.totpSecret), c);
    if (step !== null && (user.totpLastStep === null || step > user.totpLastStep)) {
      ok = true;
      await prisma.user.update({ where: { id: user.id }, data: { totpLastStep: step } });
    }
  } else if (c.length >= 8) {
    const h = sha256(c);
    if (user.recoveryCodes.includes(h)) {
      ok = true;
      usedRecovery = true;
      await prisma.user.update({ where: { id: user.id }, data: { recoveryCodes: user.recoveryCodes.filter((x) => x !== h) } });
    }
  }
  if (!ok) {
    const failures = user.twoFactorFailures + 1;
    await prisma.user.update({
      where: { id: user.id },
      data: failures >= MAX_FAILURES ? { twoFactorFailures: 0, twoFactorLockedUntil: new Date(Date.now() + LOCK_MINUTES * 60_000) } : { twoFactorFailures: failures }
    });
    throw new HttpError(401, "Wrong code");
  }
  if (user.twoFactorFailures) await prisma.user.update({ where: { id: user.id }, data: { twoFactorFailures: 0, twoFactorLockedUntil: null } });
  return { usedRecovery, recoveryCodesLeft: usedRecovery ? user.recoveryCodes.length - 1 : user.recoveryCodes.length };
}

authRouter.post("/login/2fa", async (req, res) => {
  const data = z.object({ challengeToken: z.string().min(10), code: z.string().trim().min(6).max(20) }).parse(req.body);
  let id: string;
  try {
    const p = jwt.verify(data.challengeToken, env.jwtSecret) as { id: string; purpose?: string };
    if (p.purpose !== "2fa") throw new Error();
    id = p.id;
  } catch {
    throw new HttpError(401, "The login step expired. Enter your password again.");
  }
  const user = await prisma.user.findUnique({ where: { id }, include: { business: true } });
  if (!user || !user.active || !user.totpEnabled) throw new HttpError(401, "The login step expired. Enter your password again.");
  const r = await checkSecondFactor(user, data.code);
  const token = await startSession(user, req);
  res.json({ token, user: publicUser(user), business: publicBusiness(user.business), ...(r.usedRecovery ? { recoveryCodesLeft: r.recoveryCodesLeft } : {}) });
});

authRouter.get("/me", requireAuth, denyApiKey, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user!.id }, include: { business: true } });
  if (!user || !user.active) throw new HttpError(401, "Account not found or disabled");
  const business: Partial<typeof user.business> = { ...user.business };
  delete business.demoIpHash;
  res.json({ user: publicUser(user), business, sessionId: req.user!.sessionId ?? null });
});

const me = Router();
me.use(requireAuth, denyApiKey);
authRouter.use(me);

me.get("/2fa", async (req, res) => {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  res.json({ enabled: u.totpEnabled, recoveryCodesLeft: u.recoveryCodes.length, setupPending: !!u.totpPending });
});

// Step 1: a new secret to scan into the authenticator app (not active until confirmed)
me.post("/2fa/setup", blockDemo, async (req, res) => {
  const u = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  if (u.totpEnabled) throw badRequest("Two-step login is already on. Turn it off first to change the phone.");
  const secret = newTotpSecret();
  await prisma.user.update({ where: { id: u.id }, data: { totpPending: seal(secret) } });
  res.json({ secret, otpauthUri: otpauthUri(secret, u.email), note: "Show otpauthUri as a QR code, or let the user type the secret into the app. Then confirm with POST /api/auth/2fa/enable." });
});

function newRecoveryCodes() {
  const codes = Array.from({ length: 10 }, () => {
    const raw = crypto.randomBytes(5).toString("hex").toUpperCase();
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  return { codes, hashes: codes.map((c) => sha256(normCode(c))) };
}

// Step 2: confirm with a code from the app; returns recovery codes (shown once)
me.post("/2fa/enable", blockDemo, async (req, res) => {
  const { code } = z.object({ code: z.string().trim().min(6).max(10) }).parse(req.body);
  const u = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  if (u.totpEnabled) throw badRequest("Two-step login is already on");
  if (!u.totpPending) throw badRequest("Start with POST /api/auth/2fa/setup");
  const secret = open(u.totpPending);
  const step = verifyTotp(secret, code);
  if (step === null) throw badRequest("Wrong code. Check that the phone's time is correct and try the newest code.");
  const rc = newRecoveryCodes();
  await prisma.user.update({
    where: { id: u.id },
    data: { totpSecret: seal(secret), totpPending: null, totpEnabled: true, totpLastStep: step, recoveryCodes: rc.hashes, twoFactorFailures: 0 }
  });
  // Other devices must log in again with the second step
  await prisma.userSession.updateMany({ where: { userId: u.id, revokedAt: null, NOT: { id: req.user!.sessionId ?? "" } }, data: { revokedAt: new Date() } });
  await logActivity(prisma, req, "enable_2fa", "user", u.id, {});
  res.json({ enabled: true, recoveryCodes: rc.codes, note: "Save these codes on paper. Each works once if the phone is lost." });
});

me.post("/2fa/disable", async (req, res) => {
  const { password, code } = z.object({ password: z.string().min(1), code: z.string().trim().min(6).max(20) }).parse(req.body);
  const u = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  if (!u.totpEnabled) throw badRequest("Two-step login is not on");
  if (!(await bcrypt.compare(password, u.passwordHash))) throw new HttpError(401, "Wrong password");
  await checkSecondFactor(u, code);
  await prisma.user.update({ where: { id: u.id }, data: { totpEnabled: false, totpSecret: null, totpPending: null, totpLastStep: null, recoveryCodes: [] } });
  await logActivity(prisma, req, "disable_2fa", "user", u.id, {});
  res.json({ enabled: false });
});

me.post("/2fa/recovery-codes", async (req, res) => {
  const { code } = z.object({ code: z.string().trim().min(6).max(10) }).parse(req.body);
  const u = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  if (!u.totpEnabled) throw badRequest("Two-step login is not on");
  await checkSecondFactor(u, code);
  const rc = newRecoveryCodes();
  await prisma.user.update({ where: { id: u.id }, data: { recoveryCodes: rc.hashes } });
  res.json({ recoveryCodes: rc.codes });
});

// ---------------- Sessions (devices) ----------------
function describeAgent(ua: string | null) {
  if (!ua) return "Unknown device";
  const os = /Android/i.test(ua) ? "Android" : /iPhone|iPad/i.test(ua) ? "iPhone/iPad" : /Windows/i.test(ua) ? "Windows" : /Mac OS/i.test(ua) ? "Mac" : /Linux/i.test(ua) ? "Linux" : "";
  const app = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : /okhttp|Dart|Expo|ReactNative/i.test(ua) ? "App" : "";
  return [app, os].filter(Boolean).join(" on ") || ua.slice(0, 40);
}

export async function listSessions(userId: string, currentId?: string) {
  const rows = await prisma.userSession.findMany({ where: { userId, revokedAt: null, expiresAt: { gt: new Date() } }, orderBy: { lastSeenAt: "desc" } });
  return rows.map((s) => ({ id: s.id, device: describeAgent(s.userAgent), ip: s.ip, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt, expiresAt: s.expiresAt, current: s.id === currentId }));
}

me.get("/sessions", async (req, res) => {
  res.json(await listSessions(req.user!.id, req.user!.sessionId));
});

me.delete("/sessions/:id", async (req, res) => {
  const r = await prisma.userSession.updateMany({ where: { id: String(req.params.id), userId: req.user!.id, revokedAt: null }, data: { revokedAt: new Date() } });
  if (!r.count) throw notFound("Session");
  res.status(204).end();
});

me.post("/sessions/revoke-others", async (req, res) => {
  const r = await prisma.userSession.updateMany({ where: { userId: req.user!.id, revokedAt: null, NOT: { id: req.user!.sessionId ?? "" } }, data: { revokedAt: new Date() } });
  res.json({ revoked: r.count });
});

me.post("/logout", async (req, res) => {
  if (req.user!.sessionId) await prisma.userSession.update({ where: { id: req.user!.sessionId }, data: { revokedAt: new Date() } });
  res.status(204).end();
});

me.post("/change-password", blockDemo, async (req, res) => {
  const data = z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(8).max(100) }).parse(req.body);
  const u = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  if (!(await bcrypt.compare(data.currentPassword, u.passwordHash))) throw new HttpError(401, "Wrong password");
  await prisma.user.update({ where: { id: u.id }, data: { passwordHash: await bcrypt.hash(data.newPassword, 10) } });
  // Every other device is logged out
  const r = await prisma.userSession.updateMany({ where: { userId: u.id, revokedAt: null, NOT: { id: req.user!.sessionId ?? "" } }, data: { revokedAt: new Date() } });
  await logActivity(prisma, req, "change_password", "user", u.id, { otherSessionsEnded: r.count });
  res.json({ changed: true, otherSessionsEnded: r.count });
});
