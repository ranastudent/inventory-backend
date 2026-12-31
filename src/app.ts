import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import { env } from "./lib/env";
import { errorHandler } from "./lib/errors";
import { prisma } from "./lib/prisma";
import { authRouter } from "./routes/auth";
import { apiRouter } from "./routes";

export function createApp() {
  const app = express();
  app.set("trust proxy", 1);
  app.use(helmet());
  app.use(
    cors({
      origin: (origin, cb) => {
        // Allow server-to-server / curl (no origin) and configured frontends
        if (!origin || env.corsOrigins.includes("*") || env.corsOrigins.includes(origin)) return cb(null, true);
        return cb(null, false);
      },
      credentials: true
    })
  );
  app.use(express.json({ limit: "10mb" }));
  if (env.nodeEnv !== "test") app.use(morgan("tiny"));

  app.get("/", (_req, res) => res.json({ name: "Inventory Management API", status: "ok" }));

  // Liveness: used by Render health check
  app.get("/health", (_req, res) => res.json({ status: "ok", time: new Date().toISOString() }));

  // Readiness: also checks the database
  app.get("/health/db", async (_req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.json({ status: "ok", database: "connected" });
    } catch {
      res.status(503).json({ status: "error", database: "unreachable" });
    }
  });

  app.use("/api/auth", authRouter);
  app.use("/api", apiRouter);

  app.use((_req, res) => res.status(404).json({ error: "Not found" }));
  app.use(errorHandler);
  return app;
}
