import Anthropic from "@anthropic-ai/sdk";
import { HttpError } from "./errors";
import { prisma } from "./prisma";
import { bdDateKey } from "./time";
import { aiLimitFor } from "../services/plans";
import { geminiClient } from "./gemini";

export type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
export type AiMessage = Anthropic.Beta.BetaMessage;

/** The only surface the app uses, so tests can swap in a fake. */
export interface AiClient {
  create(params: CreateParams): Promise<AiMessage>;
}

let override: AiClient | null = null;
let real: AiClient | null = null;

export function setAiClient(c: AiClient | null) {
  override = c;
}

/**
 * Which AI service answers: AI_PROVIDER=gemini|anthropic, or automatically the one whose key is set
 * (Gemini first, since it has a free tier).
 */
export function aiProvider(): "gemini" | "anthropic" | null {
  const p = (process.env.AI_PROVIDER ?? "").toLowerCase();
  if (p === "gemini") return process.env.GEMINI_API_KEY ? "gemini" : null;
  if (p === "anthropic") return process.env.ANTHROPIC_API_KEY ? "anthropic" : null;
  if (process.env.GEMINI_API_KEY) return "gemini";
  if (process.env.ANTHROPIC_API_KEY) return "anthropic";
  return null;
}

export const AI_NOT_CONFIGURED = "AI features are not configured: set GEMINI_API_KEY (free) or ANTHROPIC_API_KEY on the server. Everything else keeps working.";

export const aiModels = {
  fast: () =>
    aiProvider() === "gemini" ? process.env.GEMINI_MODEL_FAST || "gemini-3.5-flash-lite" : process.env.AI_MODEL_FAST || "claude-haiku-5-5",
  smart: () =>
    aiProvider() === "gemini" ? process.env.GEMINI_MODEL_SMART || "gemini-3.6-flash" : process.env.AI_MODEL_SMART || "claude-sonnet-5-5"
};

export function aiAvailable() {
  return !!override || aiProvider() !== null;
}

let realGemini: AiClient | null = null;

export function getAiClient(): AiClient {
  if (override) return override;
  const provider = aiProvider();
  if (!provider) throw new HttpError(503, AI_NOT_CONFIGURED);
  if (provider === "gemini") {
    realGemini ??= geminiClient(process.env.GEMINI_API_KEY!, { fallbackModel: aiModels.fast });
    return realGemini;
  }
  if (!real) {
    const sdk = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY, timeout: 60_000, maxRetries: 2 });
    real = { create: (params) => sdk.beta.messages.create(params) as Promise<AiMessage> };
  }
  return real;
}

/**
 * Sends a request. Sonnet/Opus-class models get server-side refusal fallbacks
 * ("default" routing); Haiku has none.
 */
export async function aiCreate(params: CreateParams): Promise<AiMessage> {
  const client = getAiClient();
  const withFallback = /^claude-.*(sonnet|opus|fable)/.test(params.model) && (override || aiProvider() === "anthropic")
    ? { ...params, betas: [...(params.betas ?? []), "server-side-fallback-2026-07-01"], fallbacks: "default" as const }
    : params;
  try {
    return await client.create(withFallback as CreateParams);
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) throw new HttpError(503, "The AI service is busy, please try again in a minute");
    if (e instanceof Anthropic.AuthenticationError) throw new HttpError(503, "The AI service rejected the server's API key");
    if (e instanceof Anthropic.APIError) throw new HttpError(502, `AI service error (${e.status ?? "network"})`);
    throw e;
  }
}

export function textOf(msg: AiMessage): string {
  return msg.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("\n")
    .trim();
}

/** Counts one AI request against the business's daily limit (Bangladesh day). 429 when exceeded. */
export async function consumeAiQuota(businessId: string) {
  const biz = await prisma.business.findUnique({ where: { id: businessId }, select: { isDemo: true } });
  if (biz?.isDemo) throw new HttpError(403, "AI is not available in the demo. Create a free account to use it.");
  const limit = await aiLimitFor(businessId);
  const day = bdDateKey(new Date());
  const rows = await prisma.$queryRaw<{ count: number }[]>`
    INSERT INTO "AiUsage" ("businessId", "day", "count") VALUES (${businessId}, ${day}, 1)
    ON CONFLICT ("businessId", "day") DO UPDATE SET "count" = "AiUsage"."count" + 1
    RETURNING "count"`;
  const used = rows[0].count;
  if (used > limit) {
    throw new HttpError(429, `Daily AI limit reached (${limit} requests). It resets at midnight Bangladesh time.`, { limit, used: used - 1 });
  }
  return { used, limit };
}
