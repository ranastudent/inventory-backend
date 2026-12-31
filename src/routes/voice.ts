// Voice input: the app transcribes speech (e.g. Android/iOS speech-to-text in Bangla) and sends the text;
// this turns it into a draft sale for the user to check. Nothing is saved.
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../lib/prisma";
import { bid } from "../middleware/auth";
import { HttpError } from "../lib/errors";
import { aiAvailable, aiCreate, aiModels, consumeAiQuota, textOf } from "../lib/ai";
import { bestMatch } from "../services/matching";
import { findCustomer, findItems, paymentOf, type PaymentHint } from "../services/textOrder";

export const voiceRouter = Router();

const schema = z.object({ text: z.string().trim().min(2).max(1000), useAi: z.boolean().optional() });

const aiSchema = {
  type: "object",
  additionalProperties: false,
  required: ["customerName", "items", "payment", "paidAmount"],
  properties: {
    customerName: { type: ["string", "null"] },
    items: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["name", "quantity"], properties: { name: { type: "string" }, quantity: { type: "number" } } }
    },
    payment: { type: ["string", "null"], enum: ["due", "cash", "partial", "bkash", null] },
    paidAmount: { type: ["number", "null"] }
  }
} as const;

voiceRouter.post("/draft-sale", async (req, res) => {
  const data = schema.parse(req.body);
  const businessId = bid(req);
  const [products, customers] = await Promise.all([
    prisma.product.findMany({ where: { businessId, active: true }, select: { id: true, name: true, unit: true, salePrice: true, stock: true, sku: true, barcode: true } }),
    prisma.customer.findMany({ where: { businessId }, select: { id: true, name: true, phone: true, balanceDue: true } })
  ]);

  let parsedBy: "heuristic" | "ai" = "heuristic";
  let items = findItems(data.text, products).map((f) => ({ product: f.product, quantity: f.quantity, score: f.score, heard: f.mention }));
  let customer = findCustomer(data.text, customers);
  let payment: PaymentHint = paymentOf(data.text);
  const unmatched: string[] = [];

  if ((data.useAi ?? !items.length) && aiAvailable()) {
    await consumeAiQuota(businessId);
    const r = await aiCreate({
      model: aiModels.fast(),
      max_tokens: 2000,
      output_config: { effort: "low", format: { type: "json_schema", schema: aiSchema } },
      system:
        "Extract a shop sale from a transcribed voice note (Bangla, Banglish or English; numbers may be Bangla words or digits, convert them, e.g. দেড় = 1.5, আধা = 0.5). Copy product and customer names as spoken. payment: due (বাকি), cash (নগদ/ক্যাশ), partial (some money paid, put it in paidAmount), bkash, or null.",
      messages: [{ role: "user", content: data.text }]
    } as Parameters<typeof aiCreate>[0]);
    if (r.stop_reason === "end_turn") {
      try {
        const ai = JSON.parse(textOf(r)) as { customerName: string | null; items: { name: string; quantity: number }[]; payment: string | null; paidAmount: number | null };
        parsedBy = "ai";
        items = [];
        for (const it of ai.items) {
          const m = bestMatch(it.name, products, 0.5);
          if (m && it.quantity > 0) items.push({ product: m.item, quantity: it.quantity, score: m.score, heard: it.name });
          else unmatched.push(it.name);
        }
        if (ai.customerName) {
          const m = bestMatch(ai.customerName, customers, 0.6);
          customer = m ? { customer: m.item, score: m.score } : null;
          if (!m) unmatched.push(ai.customerName);
        }
        payment = {
          mode: ai.payment === "bkash" ? "cash" : (ai.payment as PaymentHint["mode"]),
          amount: ai.paidAmount,
          method: ai.payment === "bkash" ? "BKASH" : ai.payment === "due" ? null : ai.payment ? "CASH" : null
        };
        if (ai.payment === "partial" && ai.paidAmount == null) payment.mode = null;
      } catch {
        /* keep the heuristic result */
      }
    }
  }
  if (!items.length) throw new HttpError(422, "No products recognised in the text. Try saying the product name as it is written in the app.", { unmatched });

  const warnings: string[] = [];
  const lines = items.map((i) => {
    if (Number(i.product.stock) < i.quantity) warnings.push(`Only ${i.product.stock} ${i.product.unit} of ${i.product.name} in stock`);
    if (i.score < 0.85) warnings.push(`Check "${i.heard}" → ${i.product.name}`);
    return { productId: i.product.id, name: i.product.name, unit: i.product.unit, quantity: i.quantity, unitPrice: i.product.salePrice, heard: i.heard, score: i.score };
  });
  const estimatedSubtotal = lines.reduce((s, l) => s + l.quantity * Number(l.unitPrice), 0);
  if (payment.mode === "due" && !customer) warnings.push("A due sale needs a customer: pick one before saving");

  res.json({
    text: data.text,
    parsedBy,
    customer: customer ? { id: customer.customer.id, name: customer.customer.name, score: customer.score } : null,
    items: lines,
    payment,
    unmatched,
    warnings,
    estimatedSubtotal: estimatedSubtotal.toFixed(2),
    draft: {
      customerId: customer?.customer.id,
      items: lines.map((l) => ({ productId: l.productId, quantity: String(l.quantity) })),
      ...(payment.mode === "due" ? { paid: "0" } : payment.mode === "partial" && payment.amount != null ? { paid: payment.amount.toFixed(2) } : {}),
      ...(payment.method ? { paymentMethod: payment.method } : {})
    },
    requiresApproval: true
  });
});
