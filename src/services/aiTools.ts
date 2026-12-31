import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Role } from "@prisma/client";
import { prisma } from "../lib/prisma";
import { parseRange } from "../lib/time";
import { lowStockProducts, salesTotals, stockValue } from "./analytics";
import { profitLoss, topProducts } from "../routes/reports";
import { stripSensitive } from "../middleware/staffFilter";

const rangeInput = z.object({ from: z.string().optional(), to: z.string().optional() });

interface ToolDef {
  tool: Anthropic.Beta.BetaTool;
  staff: boolean;
  run: (businessId: string, input: unknown) => Promise<unknown>;
}

const dateProps = {
  from: { type: "string", description: "Start date YYYY-MM-DD (Bangladesh calendar day). Defaults to 30 days ago." },
  to: { type: "string", description: "End date YYYY-MM-DD, inclusive. Defaults to today." }
};

function rng(input: unknown, defaultDays = 30) {
  const q = rangeInput.parse(input ?? {});
  return parseRange(q.from, q.to, defaultDays);
}

// Read-only business queries the assistant may call. Every number it reports must come from these.
const defs: ToolDef[] = [
  {
    staff: true,
    tool: {
      name: "get_sales_summary",
      description: "Sales totals for a date range: invoice count, gross sales, returns, net sales, VAT, collected, due created, profit.",
      input_schema: { type: "object", properties: dateProps }
    },
    run: async (b, input) => {
      const { from, to } = rng(input);
      return { from, to, ...(await salesTotals(b, from, to)) };
    }
  },
  {
    staff: true,
    tool: {
      name: "get_low_stock",
      description: "Products at or below their reorder level, lowest stock first.",
      input_schema: { type: "object", properties: { limit: { type: "integer", description: "Max items, default 20" } } }
    },
    run: async (b, input) => {
      const { limit } = z.object({ limit: z.number().int().min(1).max(100).default(20) }).parse(input ?? {});
      return lowStockProducts(b, limit);
    }
  },
  {
    staff: true,
    tool: {
      name: "get_customer_dues",
      description: "Customers who owe money (baki), largest first, and the total due.",
      input_schema: { type: "object", properties: { limit: { type: "integer", description: "Max customers, default 20" } } }
    },
    run: async (b, input) => {
      const { limit } = z.object({ limit: z.number().int().min(1).max(100).default(20) }).parse(input ?? {});
      const where = { businessId: b, balanceDue: { gt: 0 } };
      const [customers, agg] = await Promise.all([
        prisma.customer.findMany({ where, orderBy: { balanceDue: "desc" }, take: limit, select: { name: true, phone: true, balanceDue: true } }),
        prisma.customer.aggregate({ where, _sum: { balanceDue: true }, _count: true })
      ]);
      return { totalDue: agg._sum.balanceDue ?? "0", customersWithDue: agg._count, customers };
    }
  },
  {
    staff: true,
    tool: {
      name: "get_top_products",
      description: "Best selling products by revenue in a date range.",
      input_schema: { type: "object", properties: { ...dateProps, limit: { type: "integer", description: "Max items, default 10" } } }
    },
    run: async (b, input) => {
      const { from, to } = rng(input);
      const { limit } = z.object({ limit: z.number().int().min(1).max(50).default(10) }).parse({ limit: (input as any)?.limit });
      return { from, to, items: await topProducts(b, from, to, limit) };
    }
  },
  {
    staff: true,
    tool: {
      name: "search_products",
      description: "Find products by name, SKU or barcode and return their current stock and sale price.",
      input_schema: { type: "object", properties: { query: { type: "string", description: "Name, SKU or barcode (Bangla or English)" } }, required: ["query"] }
    },
    run: async (b, input) => {
      const { query } = z.object({ query: z.string().min(1).max(100) }).parse(input);
      return prisma.product.findMany({
        where: {
          businessId: b,
          active: true,
          OR: [{ name: { contains: query, mode: "insensitive" } }, { sku: { equals: query, mode: "insensitive" } }, { barcode: query }]
        },
        take: 10,
        select: { name: true, sku: true, unit: true, stock: true, salePrice: true, costPrice: true, reorderLevel: true }
      });
    }
  },
  {
    staff: false,
    tool: { name: "get_stock_value", description: "Total value of current stock at cost and at sale price.", input_schema: { type: "object", properties: {} } },
    run: async (b) => stockValue(b)
  },
  {
    staff: false,
    tool: {
      name: "get_profit_loss",
      description: "Profit and loss for a date range: revenue, cost of goods sold, gross profit, expenses by category, net profit.",
      input_schema: { type: "object", properties: dateProps }
    },
    run: async (b, input) => {
      const { from, to } = rng(input);
      return profitLoss(b, from, to);
    }
  }
];

export function toolsFor(role: Role) {
  return defs.filter((d) => role !== "STAFF" || d.staff).map((d) => d.tool);
}

export async function runTool(businessId: string, role: Role, name: string, input: unknown): Promise<{ content: string; isError: boolean }> {
  const def = defs.find((d) => d.tool.name === name && (role !== "STAFF" || d.staff));
  if (!def) return { content: `Unknown tool: ${name}`, isError: true };
  try {
    let result = await def.run(businessId, input);
    if (role === "STAFF") result = stripSensitive(JSON.parse(JSON.stringify(result)));
    return { content: JSON.stringify(result), isError: false };
  } catch (e) {
    return { content: `Tool failed: ${(e as Error).message}`, isError: true };
  }
}
