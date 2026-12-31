import { Router } from "express";
import { bid } from "../middleware/auth";
import { dashboard } from "../services/analytics";

export const dashboardRouter = Router();
dashboardRouter.get("/", async (req, res) => {
  res.json(await dashboard(bid(req)));
});
