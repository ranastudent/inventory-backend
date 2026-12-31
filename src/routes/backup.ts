import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { bid, denyApiKey, requireRole } from "../middleware/auth";
import { logActivity } from "../lib/activity";
import { bdDateKey } from "../lib/time";
import { buildBackup, buildBackupXlsx } from "../services/backup";

export const backupRouter = Router();
backupRouter.use(denyApiKey, requireRole("OWNER"));

backupRouter.get("/", async (req, res) => {
  const { format } = z.object({ format: z.enum(["json", "xlsx"]).default("json") }).parse(req.query);
  const businessId = bid(req);
  const name = `stocksathi-backup-${bdDateKey(new Date())}`;
  await logActivity(prisma, req, "export_backup", "business", businessId, { format });
  if (format === "xlsx") {
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${name}.xlsx"`);
    return res.send(await buildBackupXlsx(businessId));
  }
  res.setHeader("Content-Disposition", `attachment; filename="${name}.json"`);
  res.json(await buildBackup(businessId));
});
