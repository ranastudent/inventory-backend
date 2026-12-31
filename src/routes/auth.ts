import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { HttpError } from "../lib/errors";
import { requireAuth, signToken } from "../middleware/auth";

export const authRouter = Router();

const registerSchema = z.object({
  businessName: z.string().trim().min(2).max(120),
  name: z.string().trim().min(2).max(80),
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(8).max(100),
  phone: z.string().trim().max(30).optional()
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  password: z.string().min(1)
});

function publicUser(u: { id: string; name: string; email: string; role: string; businessId: string }) {
  return { id: u.id, name: u.name, email: u.email, role: u.role, businessId: u.businessId };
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
      users: { create: { name: data.name, email: data.email, passwordHash, role: "OWNER" } }
    },
    include: { users: true }
  });
  const user = business.users[0];
  const token = signToken({ id: user.id, businessId: business.id, role: user.role, name: user.name });
  res.status(201).json({ token, user: publicUser(user), business: { id: business.id, name: business.name } });
});

authRouter.post("/login", async (req, res) => {
  const data = loginSchema.parse(req.body);
  const user = await prisma.user.findUnique({ where: { email: data.email }, include: { business: true } });
  if (!user || !user.active || !(await bcrypt.compare(data.password, user.passwordHash))) {
    throw new HttpError(401, "Invalid email or password");
  }
  const token = signToken({ id: user.id, businessId: user.businessId, role: user.role, name: user.name });
  res.json({ token, user: publicUser(user), business: { id: user.business.id, name: user.business.name } });
});

authRouter.get("/me", requireAuth, async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.user!.id }, include: { business: true } });
  if (!user || !user.active) throw new HttpError(401, "Account not found or disabled");
  res.json({ user: publicUser(user), business: user.business });
});
