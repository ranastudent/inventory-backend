import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import { env } from "./lib/env";
import { errorHandler } from "./lib/errors";
import { prisma } from "./lib/prisma";
import { authRouter } from "./routes/auth";
import { apiRouter } from "./routes";
import { metaRouter } from "./routes/meta";
import { cronRouter } from "./routes/cron";
import { publicPlansRouter } from "./routes/plan";
import { adminRouter } from "./routes/admin";
import { publicChatRouter, webhooksRouter } from "./routes/chatbot";
import { publicShareRouter } from "./routes/share";
import { demoRouter } from "./routes/demo";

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
  app.use(
    express.json({
      limit: "10mb",
      // Webhook signatures (Meta X-Hub-Signature-256) are computed over the raw bytes
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody?: Buffer }).rawBody = buf;
      }
    })
  );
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

  // Public routes first: apiRouter requires auth for everything else under /api
  app.use("/api/meta", metaRouter);
  app.use("/api/cron", cronRouter);
  app.use("/api/plans", publicPlansRouter);
  app.use("/api/admin", adminRouter);
  app.use("/api/webhooks", webhooksRouter);
  app.use("/api/public", publicChatRouter);
  app.use("/api/p", publicShareRouter);
  app.use("/api/demo", demoRouter);
  app.use("/api/auth", authRouter);
  app.use("/api", apiRouter);

  app.use((_req, res) => res.status(404).json({ error: "Not found" }));
  app.use(errorHandler);
  return app;
}
