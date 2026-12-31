import { Router, type NextFunction, type Request, type Response } from "express";
import crypto from "node:crypto";
import { HttpError } from "../lib/errors";
import { getNotifier } from "../lib/notifier";
import { businessesWithOwner, dailySummaryData, dailySummaryText } from "../services/summaries";
import { lowStockProducts } from "../services/analytics";
import { runDueReminders } from "../services/reminders";
import { runExpiryAlerts } from "../services/expiry";
import { cleanupDemos } from "../services/demo";
import { dispatchPending } from "../services/webhooks";

export const cronRouter = Router();

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function requireCronSecret(req: Request, _res: Response, next: NextFunction) {
  const secret = process.env.CRON_SECRET ?? "";
  if (!secret) return next(new HttpError(503, "Cron endpoints are disabled: CRON_SECRET is not configured"));
  const given = req.header("x-cron-secret") ?? "";
  if (!safeEqual(given, secret)) return next(new HttpError(401, "Invalid cron secret"));
  next();
}
cronRouter.use(requireCronSecret);

// Registry so later phases can add jobs (due reminders, expiry alerts, ...)
export type CronJob = () => Promise<unknown>;
export const cronJobs: Record<string, CronJob> = {
  "daily-summary": async () => {
    const notifier = getNotifier();
    const results = [];
    for (const b of await businessesWithOwner()) {
      const summary = await dailySummaryData(b.id);
      let sent = null;
      if (b.owner && summary.salesCount + summary.purchasesCount + summary.lowStockCount > 0) {
        sent = await notifier.send({ to: b.owner.email, subject: `${b.name}: daily summary ${summary.date}`, text: dailySummaryText(b.name, summary) });
      }
      results.push({ businessId: b.id, summary, sent });
    }
    return { job: "daily-summary", businesses: results.length, results };
  },
  "low-stock": async () => {
    const notifier = getNotifier();
    const results = [];
    for (const b of await businessesWithOwner()) {
      const low = await lowStockProducts(b.id, 30);
      if (low.count === 0) continue;
      let sent = null;
      if (b.owner) {
        const text = [`${b.name}: ${low.count} products are at or below their reorder level`, ...low.items.map((p) => `- ${p.name}: ${p.stock} ${p.unit} (reorder at ${p.reorderLevel})`)].join("\n");
        sent = await notifier.send({ to: b.owner.email, subject: `${b.name}: low stock alert (${low.count})`, text });
      }
      results.push({ businessId: b.id, lowStockCount: low.count, sent });
    }
    return { job: "low-stock", businessesAlerted: results.length, results };
  }
};

cronJobs["due-reminders"] = () => runDueReminders();
cronJobs["expiry-alerts"] = () => runExpiryAlerts();
cronJobs["demo-cleanup"] = async () => ({ job: "demo-cleanup", deleted: await cleanupDemos(100) });
cronJobs["webhooks"] = async () => ({ job: "webhooks", sent: await dispatchPending(100) });

cronRouter.post("/:job", async (req, res) => {
  const job = cronJobs[String(req.params.job)];
  if (!job) throw new HttpError(404, "Unknown cron job");
  res.json(await job());
});
