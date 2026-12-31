// Google Gemini behind the same interface as the Claude client: the app builds Claude-style
// Messages requests (system, messages, tools, JSON schema output, images) and this adapter
// translates them to Gemini's generateContent REST API and the answer back.
import crypto from "node:crypto";
import { HttpError } from "./errors";
import type { AiClient, AiMessage, CreateParams } from "./ai";

const API = "https://generativelanguage.googleapis.com/v1beta/models";

type Part = Record<string, unknown>;
interface Content {
  role: "user" | "model";
  parts: Part[];
}

type AnyBlock = { type: string; [k: string]: unknown };

function systemText(system: CreateParams["system"]): string | undefined {
  if (!system) return undefined;
  if (typeof system === "string") return system;
  return (system as unknown as AnyBlock[]).map((b) => (b.type === "text" ? String(b.text) : "")).join("\n");
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return (content as AnyBlock[]).map((b) => (b.type === "text" ? String(b.text) : "")).join("\n");
  return JSON.stringify(content ?? "");
}

/** Claude-style request -> Gemini generateContent body */
export function toGeminiRequest(params: CreateParams) {
  const names = new Map<string, string>();
  const contents: Content[] = [];
  for (const m of params.messages) {
    const role = m.role === "assistant" ? "model" : "user";
    const blocks: AnyBlock[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content as unknown as AnyBlock[]);
    const parts: Part[] = [];
    for (const b of blocks) {
      if (b.type === "text") {
        if (String(b.text).length) parts.push({ text: b.text });
      } else if (b.type === "image") {
        const src = b.source as { type: string; media_type?: string; data?: string };
        if (src.type === "base64") parts.push({ inlineData: { mimeType: src.media_type, data: src.data } });
      } else if (b.type === "tool_use") {
        names.set(String(b.id), String(b.name));
        // Gemini 3 models require the thought signature of a function call to be sent back
        parts.push({ functionCall: { name: b.name, args: b.input ?? {} }, ...(b.thoughtSignature ? { thoughtSignature: b.thoughtSignature } : {}) });
      } else if (b.type === "tool_result") {
        const name = names.get(String(b.tool_use_id)) ?? "tool";
        const text = toolResultText(b.content);
        let result: unknown = text;
        try {
          result = JSON.parse(text);
        } catch {
          /* plain text result */
        }
        parts.push({ functionResponse: { name, response: b.is_error ? { error: result } : { result } } });
      }
    }
    if (!parts.length) continue;
    // Gemini wants alternating turns: merge consecutive messages of the same role
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  }

  const generationConfig: Record<string, unknown> = {
    // Gemini counts its thinking tokens in this limit, so leave room above the requested answer size
    maxOutputTokens: Math.max(params.max_tokens ?? 0, 8192)
  };
  const format = (params as { output_config?: { format?: { type: string; schema?: unknown } } }).output_config?.format;
  if (format?.type === "json_schema") {
    generationConfig.responseMimeType = "application/json";
    generationConfig.responseJsonSchema = format.schema;
  }
  const tools = (params.tools as unknown as AnyBlock[] | undefined)?.filter((t) => t.input_schema);
  const sys = systemText(params.system);
  return {
    ...(sys ? { systemInstruction: { parts: [{ text: sys }] } } : {}),
    contents,
    ...(tools?.length
      ? { tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description ?? "", parametersJsonSchema: t.input_schema })) }] }
      : {}),
    generationConfig
  };
}

interface GeminiResponse {
  candidates?: { content?: { parts?: Part[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; thoughtsTokenCount?: number };
  modelVersion?: string;
}

const BLOCKED = new Set(["SAFETY", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "RECITATION", "IMAGE_SAFETY", "LANGUAGE"]);

/** Gemini answer -> Claude-style message (only the fields the app reads) */
export function fromGeminiResponse(r: GeminiResponse, model: string): AiMessage {
  const cand = r.candidates?.[0];
  const content: AnyBlock[] = [];
  let calls = 0;
  for (const p of cand?.content?.parts ?? []) {
    if (p.thought) continue;
    if (typeof p.text === "string" && p.text.length) content.push({ type: "text", text: p.text, citations: null });
    else if (p.functionCall) {
      const fc = p.functionCall as { name: string; args?: unknown };
      calls++;
      content.push({ type: "tool_use", id: `toolu_${crypto.randomBytes(8).toString("hex")}`, name: fc.name, input: fc.args ?? {}, ...(p.thoughtSignature ? { thoughtSignature: p.thoughtSignature } : {}) });
    }
  }
  const blocked = !!r.promptFeedback?.blockReason || BLOCKED.has(cand?.finishReason ?? "");
  const stop_reason = blocked ? "refusal" : calls ? "tool_use" : cand?.finishReason === "MAX_TOKENS" ? "max_tokens" : "end_turn";
  return {
    id: `gemini_${crypto.randomBytes(8).toString("hex")}`,
    type: "message",
    role: "assistant",
    model: r.modelVersion ?? model,
    content: blocked ? [] : content,
    stop_reason,
    stop_sequence: null,
    usage: {
      input_tokens: r.usageMetadata?.promptTokenCount ?? 0,
      output_tokens: (r.usageMetadata?.candidatesTokenCount ?? 0) + (r.usageMetadata?.thoughtsTokenCount ?? 0)
    }
  } as unknown as AiMessage;
}

export function geminiClient(apiKey: string): AiClient {
  return {
    async create(params) {
      const body = JSON.stringify(toGeminiRequest(params));
      let res: Response | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          res = await fetch(`${API}/${encodeURIComponent(params.model)}:generateContent`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
            body,
            signal: AbortSignal.timeout(60_000)
          });
        } catch {
          res = null;
        }
        if (res && res.status !== 500 && res.status !== 503) break;
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
      if (!res) throw new HttpError(502, "AI service error (network)");
      if (res.status === 429) throw new HttpError(503, "The AI service is busy or its free limit for today is used up, please try again later");
      if (res.status === 401 || res.status === 403) throw new HttpError(503, "The AI service rejected the server's API key");
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        if (/API key not valid|API_KEY_INVALID/i.test(text)) throw new HttpError(503, "The AI service rejected the server's API key");
        throw new HttpError(502, `AI service error (${res.status})`);
      }
      return fromGeminiResponse((await res.json()) as GeminiResponse, params.model);
    }
  };
}
