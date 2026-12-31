import { afterEach, describe, expect, it, vi } from "vitest";
import { fromGeminiResponse, geminiClient, toGeminiRequest } from "../src/lib/gemini";
import { aiModels, aiProvider, type CreateParams } from "../src/lib/ai";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Gemini adapter", () => {
  it("picks the provider from the keys and uses Gemini model names", () => {
    delete process.env.GEMINI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.AI_PROVIDER;
    expect(aiProvider()).toBeNull();
    process.env.ANTHROPIC_API_KEY = "a";
    expect(aiProvider()).toBe("anthropic");
    process.env.GEMINI_API_KEY = "g";
    expect(aiProvider()).toBe("gemini");
    expect(aiModels.fast()).toMatch(/^gemini-/);
    process.env.AI_PROVIDER = "anthropic";
    expect(aiProvider()).toBe("anthropic");
    expect(aiModels.fast()).toMatch(/^claude-/);
  });

  it("translates system, images, tools, tool calls, tool results and JSON output", () => {
    const params = {
      model: "gemini-test",
      max_tokens: 1000,
      system: "You are a shop assistant.",
      output_config: { effort: "low", format: { type: "json_schema", schema: { type: "object", properties: { a: { type: "string" } } } } },
      tools: [{ name: "sales_summary", description: "Sales totals", input_schema: { type: "object", properties: {} } }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Read this" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
        { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "sales_summary", input: { from: "2026-12-01" }, thoughtSignature: "sig123" }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: '{"total":"500"}' }] }
      ]
    } as unknown as CreateParams;
    const body = toGeminiRequest(params) as Record<string, any>;
    expect(body.systemInstruction.parts[0].text).toBe("You are a shop assistant.");
    expect(body.contents[0]).toEqual({ role: "user", parts: [{ text: "Read this" }, { inlineData: { mimeType: "image/png", data: "AAAA" } }] });
    expect(body.contents[1]).toEqual({ role: "model", parts: [{ functionCall: { name: "sales_summary", args: { from: "2026-12-01" } }, thoughtSignature: "sig123" }] });
    expect(body.contents[2].parts[0]).toEqual({ functionResponse: { name: "sales_summary", response: { result: { total: "500" } } } });
    expect(body.tools[0].functionDeclarations[0]).toMatchObject({ name: "sales_summary", parametersJsonSchema: { type: "object" } });
    expect(body.generationConfig).toMatchObject({ responseMimeType: "application/json", maxOutputTokens: 8192 });
  });

  it("maps answers, tool calls and blocked answers back", () => {
    const text = fromGeminiResponse({ candidates: [{ content: { parts: [{ text: "thinking", thought: true }, { text: "আজ বিক্রি ৳500" }] }, finishReason: "STOP" }], modelVersion: "gemini-x" }, "m");
    expect(text).toMatchObject({ stop_reason: "end_turn", model: "gemini-x", content: [{ type: "text", text: "আজ বিক্রি ৳500" }] });
    const call = fromGeminiResponse({ candidates: [{ content: { parts: [{ functionCall: { name: "low_stock", args: { limit: 5 } }, thoughtSignature: "s" }] }, finishReason: "STOP" }] }, "m");
    expect(call.stop_reason).toBe("tool_use");
    expect(call.content[0]).toMatchObject({ type: "tool_use", name: "low_stock", input: { limit: 5 }, thoughtSignature: "s" });
    expect(fromGeminiResponse({ promptFeedback: { blockReason: "SAFETY" } }, "m").stop_reason).toBe("refusal");
    expect(fromGeminiResponse({ candidates: [{ content: { parts: [{ text: "cut" }] }, finishReason: "MAX_TOKENS" }] }, "m").stop_reason).toBe("max_tokens");
  });

  it("calls the REST API with the key in a header and maps errors", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const client = geminiClient("test-key");
    const r = await client.create({ model: "gemini-test", max_tokens: 100, messages: [{ role: "user", content: "hi" }] } as CreateParams);
    expect(r.content[0]).toMatchObject({ type: "text", text: "ok" });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent");
    expect((init.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-key");
    expect(url).not.toContain("test-key");

    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 429 })));
    await expect(client.create({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "hi" }] } as CreateParams)).rejects.toMatchObject({ status: 503 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":{"message":"API key not valid"}}', { status: 400 })));
    await expect(client.create({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "hi" }] } as CreateParams)).rejects.toMatchObject({ status: 503 });
  });

  it("falls back to the fast model when the big one is slow, missing or out of quota, and drops unknown thinking settings", async () => {
    const ok = () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "{}" }] }, finishReason: "STOP" }] }), { status: 200 });
    const seen: string[] = [];
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      seen.push(`${url.split("/models/")[1].split(":")[0]} ${JSON.parse(String(init.body)).generationConfig.thinkingConfig ? "think" : "plain"}`);
      if (url.includes("big-model")) {
        const e = new Error("timeout");
        e.name = "TimeoutError";
        throw e;
      }
      return ok();
    }));
    const client = geminiClient("k", { fallbackModel: () => "small-model" });
    const r = await client.create({ model: "big-model", max_tokens: 10, output_config: { effort: "medium" }, messages: [{ role: "user", content: "x" }] } as unknown as CreateParams);
    expect(r.model).toBe("small-model");
    expect(seen).toEqual(["big-model think", "small-model think"]);

    seen.length = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      const thinking = !!JSON.parse(String(init.body)).generationConfig.thinkingConfig;
      seen.push(thinking ? "think" : "plain");
      return thinking ? new Response('{"error":{"message":"thinking_level is not supported"}}', { status: 400 }) : ok();
    }));
    await client.create({ model: "small-model", max_tokens: 10, output_config: { effort: "low" }, messages: [{ role: "user", content: "x" }] } as unknown as CreateParams);
    expect(seen).toEqual(["think", "plain"]);

    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("big-model") ? new Response("{}", { status: 404 }) : ok())));
    expect((await client.create({ model: "big-model", max_tokens: 10, messages: [{ role: "user", content: "x" }] } as CreateParams)).model).toBe("small-model");

    vi.stubGlobal("fetch", vi.fn(async () => { const e = new Error("t"); e.name = "TimeoutError"; throw e; }));
    await expect(geminiClient("k").create({ model: "m", max_tokens: 1, messages: [{ role: "user", content: "x" }] } as CreateParams)).rejects.toMatchObject({ status: 504 });
  });
});
