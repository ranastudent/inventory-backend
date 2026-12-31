import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import { prisma } from "../lib/prisma";
import { HttpError } from "../lib/errors";
import { bid, requireRole } from "../middleware/auth";
import { aiAvailable, aiCreate, aiModels, consumeAiQuota, textOf } from "../lib/ai";
import { bdDateKey } from "../lib/time";
import { runTool, toolsFor } from "../services/aiTools";
import { dailySummaryData } from "../services/summaries";
import { reorderSuggestions } from "../services/reorder";

export const aiRouter = Router();

/** 503 before anything else when no API key is configured */
export function requireAi(_req: Request, _res: Response, next: NextFunction) {
  if (!aiAvailable()) {
    return next(new HttpError(503, "AI features are not configured: set ANTHROPIC_API_KEY on the server. Everything else keeps working."));
  }
  next();
}
aiRouter.use(requireAi);

aiRouter.get("/status", async (req, res) => {
  const businessId = bid(req);
  const b = await prisma.business.findUniqueOrThrow({ where: { id: businessId }, select: { aiDailyLimit: true } });
  const u = await prisma.aiUsage.findUnique({ where: { businessId_day: { businessId, day: bdDateKey(new Date()) } } });
  res.json({ available: true, limit: b.aiDailyLimit, usedToday: u?.count ?? 0, models: { fast: aiModels.fast(), smart: aiModels.smart() } });
});

async function businessLanguage(businessId: string, override?: string) {
  if (override === "bn" || override === "en") return override;
  const b = await prisma.business.findUniqueOrThrow({ where: { id: businessId }, select: { language: true } });
  return b.language === "en" ? "en" : "bn";
}

const langName = (l: string) => (l === "en" ? "English" : "Bangla (বাংলা)");

// ---------------- Assistant chat ----------------
const chatSchema = z.object({
  message: z.string().trim().min(1).max(2000),
  history: z
    .array(z.object({ role: z.enum(["user", "assistant"]), content: z.string().max(4000) }))
    .max(20)
    .optional()
});

const MAX_STEPS = 6;

aiRouter.post("/chat", async (req, res) => {
  const data = chatSchema.parse(req.body);
  const businessId = bid(req);
  const role = req.user!.role;
  await consumeAiQuota(businessId);
  const business = await prisma.business.findUniqueOrThrow({ where: { id: businessId }, select: { name: true } });

  const system = [
    `You are the business assistant inside StockSathi, an inventory app, for the shop "${business.name}" in Bangladesh.`,
    `Today is ${bdDateKey(new Date())} (Bangladesh time, UTC+6). Money is Bangladeshi Taka (৳).`,
    "Reply in the language of the user's latest message: Bangla if they write Bangla (or Banglish), otherwise English.",
    "Every number you state must come from a tool result in this conversation. Never guess, estimate or invent figures; if the tools cannot answer, say so plainly.",
    "You can only read data. If asked to change something (create a sale, edit stock), explain where in the app to do it.",
    role === "STAFF" ? "This user is staff: cost and profit figures are not available to them; do not try to derive them." : "",
    "Keep answers short and practical."
  ]
    .filter(Boolean)
    .join("\n");

  const messages: Anthropic.Beta.BetaMessageParam[] = [
    ...(data.history ?? []).map((h) => ({ role: h.role, content: h.content })),
    { role: "user", content: data.message }
  ];
  const tools = toolsFor(role);
  const used: { name: string; input: unknown }[] = [];

  for (let step = 0; step < MAX_STEPS; step++) {
    const response = await aiCreate({ model: aiModels.fast(), max_tokens: 8000, system, tools, messages, output_config: { effort: "medium" } });
    if (response.stop_reason === "refusal") {
      return res.json({ reply: "দুঃখিত, এই প্রশ্নের উত্তর দিতে পারছি না। / Sorry, I can't help with that request.", toolsUsed: used, model: response.model });
    }
    if (response.stop_reason !== "tool_use") {
      return res.json({ reply: textOf(response), toolsUsed: used, model: response.model });
    }
    messages.push({ role: "assistant", content: response.content as Anthropic.Beta.BetaContentBlockParam[] });
    const calls = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = await Promise.all(
      calls.map(async (c) => {
        used.push({ name: c.name, input: c.input });
        const r = await runTool(businessId, role, c.name, c.input);
        return { type: "tool_result" as const, tool_use_id: c.id, content: r.content, is_error: r.isError };
      })
    );
    messages.push({ role: "user", content: results });
  }
  res.json({ reply: "The question needed too many lookups. Please ask something more specific.", toolsUsed: used, model: aiModels.fast() });
});

// ---------------- Daily summary ----------------
aiRouter.get("/daily-summary", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const { lang } = z.object({ lang: z.enum(["bn", "en"]).optional() }).parse(req.query);
  const businessId = bid(req);
  await consumeAiQuota(businessId);
  const language = await businessLanguage(businessId, lang);
  const data = await dailySummaryData(businessId);
  const response = await aiCreate({
    model: aiModels.fast(),
    max_tokens: 2000,
    output_config: { effort: "low" },
    system: `You write a short end-of-day summary for a Bangladeshi shop owner in ${langName(language)}. Use only the numbers in the JSON you are given, exactly as written, with ৳ for money. 3-5 sentences, then one practical suggestion based only on the data (e.g. reorder low stock, collect dues).`,
    messages: [{ role: "user", content: JSON.stringify(data) }]
  });
  res.json({ date: data.date, language, data, summary: response.stop_reason === "refusal" ? null : textOf(response), model: response.model });
});

// ---------------- Reorder suggestions ----------------
aiRouter.get("/reorder-suggestions", requireRole("OWNER", "MANAGER"), async (req, res) => {
  const q = z
    .object({
      days: z.coerce.number().int().min(7).max(365).default(30),
      coverDays: z.coerce.number().int().min(1).max(180).default(14),
      lang: z.enum(["bn", "en"]).optional()
    })
    .parse(req.query);
  const businessId = bid(req);
  const suggestions = await reorderSuggestions(businessId, q);
  let explanation: string | null = null;
  let model: string | null = null;
  if (suggestions.count > 0) {
    await consumeAiQuota(businessId);
    const language = await businessLanguage(businessId, q.lang);
    const compact = suggestions.drafts.map((d) => ({
      supplier: d.supplierName ?? "No supplier yet",
      lines: d.lines.slice(0, 15).map((l) => ({ name: l.name, stock: l.stock, avgDailySales: l.avgDailySales, daysOfStockLeft: l.daysOfStockLeft, leadTimeDays: l.leadTimeDays, quantity: l.quantity, reason: l.reason }))
    }));
    const response = await aiCreate({
      model: aiModels.fast(),
      max_tokens: 2000,
      output_config: { effort: "low" },
      system: `Explain these reorder suggestions to a shop owner in ${langName(language)}, in a few short bullet points: which items are most urgent and why. The quantities were computed statistically; do not change them and do not add numbers that are not in the data.`,
      messages: [{ role: "user", content: JSON.stringify({ method: suggestions.method, drafts: compact }) }]
    });
    explanation = response.stop_reason === "refusal" ? null : textOf(response);
    model = response.model;
  }
  res.json({ ...suggestions, explanation, model, approval: "These are drafts. Create the purchase with POST /api/purchases after review." });
});
