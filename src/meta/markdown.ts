import { conventions, endpoints, type Endpoint } from "./endpoints";

const phaseTitles: Record<number, string> = {
  0: "Phase 0 - Foundation",
  1: "Phase 1 - MVP",
  2: "Phase 2 - Returns, expenses, exports, settings, AI",
  3: "Phase 3 - Warehouses, batches, variants, serials, SMS, AI scan/import, anomalies",
  4: "Phase 4 - SaaS plans, courier, chatbot, voice, forecasting",
  5: "Phase 5 - Premium: share links, purchase orders, stock count, price lists, loyalty, cashbook, installments, labels, advanced reports",
  6: "Phase 6 - Pharmacy edition and demo, two-step login, sessions, backup, API keys and webhooks"
};

function row(e: Endpoint) {
  const parts = [`### \`${e.method} ${e.path}\``, "", `${e.summary}. Access: **${e.access}**.`];
  if (e.query) parts.push("", `- Query: \`${e.query}\``);
  if (e.body) parts.push(`- Body: \`${e.body}\``);
  if (e.response) parts.push(`- Response: \`${e.response}\``);
  if (e.notes) parts.push(`- Notes: ${e.notes}`);
  return parts.join("\n");
}

/** Generates docs/API.md. Do not edit API.md by hand: edit src/meta/endpoints.ts and run `npm run docs`. */
export function renderMarkdown() {
  const out = [
    "# StockSathi API",
    "",
    "<!-- Generated from src/meta/endpoints.ts by `npm run docs`. Do not edit by hand. -->",
    "",
    "The same contract is served as JSON at `GET /api/meta/docs`; `GET /api/meta` reports the highest phase that is live.",
    "",
    "## Conventions",
    "",
    ...conventions.map((c) => `- ${c}`)
  ];
  const phases = [...new Set(endpoints.map((e) => e.phase))].sort();
  for (const p of phases) {
    out.push("", `## ${phaseTitles[p] ?? `Phase ${p}`}`, "");
    out.push(endpoints.filter((e) => e.phase === p).map(row).join("\n\n"));
  }
  return out.join("\n") + "\n";
}
