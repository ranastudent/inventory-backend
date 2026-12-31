import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { authed, createCustomer, createMember, createProduct, registerBusiness } from "./helpers";
import { setAiClient, type AiMessage, type CreateParams } from "../src/lib/ai";
import { prisma } from "../src/lib/prisma";

function msg(content: AiMessage["content"], stop: AiMessage["stop_reason"] = "end_turn"): AiMessage {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 }
  } as unknown as AiMessage;
}
const text = (t: string) => ({ type: "text", text: t, citations: null }) as unknown as AiMessage["content"][number];
const toolUse = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input }) as unknown as AiMessage["content"][number];

let owner: string;
let businessId: string;

beforeAll(async () => {
  const r = await registerBusiness("AI Shop");
  owner = r.token;
  businessId = r.businessId;
  const p = await createProduct(owner, { name: "Chal", costPrice: 50, salePrice: 70, openingStock: 3, reorderLevel: 5 });
  const c = await createCustomer(owner, { name: "Rahim" });
  await authed(owner).post("/api/sales").send({ customerId: c.id, items: [{ productId: p.id, quantity: 2 }], paid: 40 });
});

afterEach(() => setAiClient(null));

describe("AI without API key", () => {
  it("returns 503 and other endpoints keep working", async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const res = await authed(owner).post("/api/ai/chat").send({ message: "hi" });
    expect(res.status).toBe(503);
    expect(res.body.error).toMatch(/ANTHROPIC_API_KEY/);
    expect((await authed(owner).get("/api/ai/daily-summary")).status).toBe(503);
    expect((await authed(owner).get("/api/ai/reorder-suggestions")).status).toBe(503);
    expect((await authed(owner).get("/api/dashboard")).status).toBe(200);
    expect((await authed(owner).get("/api/reports/reorder")).status).toBe(200);
    if (saved) process.env.ANTHROPIC_API_KEY = saved;
  });
});

describe("AI chat", () => {
  it("answers using tool results from live data", async () => {
    const calls: CreateParams[] = [];
    setAiClient({
      create: async (params) => {
        calls.push(structuredClone(params));
        if (calls.length === 1) return msg([toolUse("t1", "get_sales_summary", {}), toolUse("t2", "get_customer_dues", { limit: 5 })], "tool_use");
        return msg([text("আজ বিক্রি ৳140, বাকি ৳100")]);
      }
    });
    const res = await authed(owner).post("/api/ai/chat").send({ message: "আজ কত বিক্রি হলো?" });
    expect(res.status).toBe(200);
    expect(res.body.reply).toBe("আজ বিক্রি ৳140, বাকি ৳100");
    expect(res.body.toolsUsed.map((t: { name: string }) => t.name)).toEqual(["get_sales_summary", "get_customer_dues"]);
    expect(calls[0].model).toBe("claude-haiku-5-5");
    expect(calls[0].system).toContain("AI Shop");
    // second call carries real tool results
    const last = calls[1].messages.at(-1)!;
    const results = last.content as { type: string; content: string }[];
    expect(results[0].type).toBe("tool_result");
    expect(JSON.parse(results[0].content).total).toBe("140");
    expect(JSON.parse(results[1].content).totalDue).toBe("100");
  });

  it("does not give staff the profit tools and strips cost from tool results", async () => {
    const staff = await createMember(owner, "STAFF");
    const calls: CreateParams[] = [];
    setAiClient({
      create: async (params) => {
        calls.push(structuredClone(params));
        if (calls.length === 1) return msg([toolUse("t1", "search_products", { query: "Chal" }), toolUse("t2", "get_profit_loss", {})], "tool_use");
        return msg([text("ok")]);
      }
    });
    const res = await authed(staff.token).post("/api/ai/chat").send({ message: "Chal er dam koto?" });
    expect(res.status).toBe(200);
    const toolNames = (calls[0].tools ?? []).map((t) => (t as { name: string }).name);
    expect(toolNames).not.toContain("get_profit_loss");
    expect(toolNames).not.toContain("get_stock_value");
    const results = calls[1].messages.at(-1)!.content as { content: string; is_error: boolean }[];
    const products = JSON.parse(results[0].content);
    expect(products[0].salePrice).toBe("70");
    expect(products[0]).not.toHaveProperty("costPrice");
    expect(results[1].is_error).toBe(true);
  });

  it("handles refusals", async () => {
    setAiClient({ create: async () => msg([], "refusal") });
    const res = await authed(owner).post("/api/ai/chat").send({ message: "x" });
    expect(res.status).toBe(200);
    expect(res.body.reply).toMatch(/Sorry/);
  });

  it("enforces the per-business daily limit", async () => {
    setAiClient({ create: async () => msg([text("ok")]) });
    await prisma.business.update({ where: { id: businessId }, data: { aiDailyLimit: 1 } });
    await prisma.aiUsage.deleteMany({ where: { businessId } });
    expect((await authed(owner).post("/api/ai/chat").send({ message: "1" })).status).toBe(200);
    const res = await authed(owner).post("/api/ai/chat").send({ message: "2" });
    expect(res.status).toBe(429);
    const status = await authed(owner).get("/api/ai/status");
    expect(status.body.limit).toBe(1);
    await prisma.business.update({ where: { id: businessId }, data: { aiDailyLimit: 50 } });
  });
});

describe("AI daily summary and reorder", () => {
  it("summarizes today's real numbers", async () => {
    let prompt = "";
    setAiClient({
      create: async (params) => {
        prompt = JSON.stringify(params.messages);
        return msg([text("আজ ১টি বিক্রি হয়েছে।")]);
      }
    });
    const res = await authed(owner).get("/api/ai/daily-summary?lang=bn");
    expect(res.status).toBe(200);
    expect(res.body.summary).toBe("আজ ১টি বিক্রি হয়েছে।");
    expect(res.body.data.salesTotal).toBe("140");
    expect(prompt).toContain("140");
  });

  it("explains statistical suggestions without changing them; sonnet-class gets fallbacks", async () => {
    let params: CreateParams | null = null;
    setAiClient({
      create: async (p) => {
        params = p;
        return msg([text("- Chal is urgent")]);
      }
    });
    const res = await authed(owner).get("/api/ai/reorder-suggestions");
    expect(res.status).toBe(200);
    expect(res.body.count).toBe(1);
    expect(res.body.drafts[0].lines[0].name).toBe("Chal");
    expect(res.body.explanation).toBe("- Chal is urgent");
    expect(params!.model).toBe("claude-haiku-5-5");
    expect((params as unknown as { fallbacks?: string }).fallbacks).toBeUndefined();

    const { aiCreate } = await import("../src/lib/ai");
    await aiCreate({ model: "claude-sonnet-5-5", max_tokens: 10, messages: [{ role: "user", content: "x" }] });
    expect((params as unknown as { fallbacks: string }).fallbacks).toBe("default");
  });
});
