import { Router } from "express";
import { conventions, endpoints } from "../meta/endpoints";
import { LIVE_PHASE } from "../meta/live";
import { renderMarkdown } from "../meta/markdown";

export const metaRouter = Router();

metaRouter.get("/", (_req, res) => {
  res.json({ phase: LIVE_PHASE, endpoints: endpoints.filter((e) => e.phase <= LIVE_PHASE) });
});

metaRouter.get("/docs", (_req, res) => {
  res.json({ livePhase: LIVE_PHASE, conventions, endpoints, markdown: renderMarkdown() });
});
