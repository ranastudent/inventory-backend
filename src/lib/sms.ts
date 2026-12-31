// Pluggable SMS gateway. Default "log" mode sends nothing and costs nothing.
// SMS_PROVIDER=log | bulksmsbd | http
//   bulksmsbd: SMS_API_KEY, SMS_SENDER_ID (BulkSMSBD-compatible GET API)
//   http:      SMS_API_URL with {to} and {message} placeholders, optional SMS_API_KEY sent as Bearer token
import { prisma } from "./prisma";
import { assertWithinLimit } from "../services/plans";
import { HttpError } from "./errors";

export interface SmsProvider {
  name: string;
  send(to: string, message: string): Promise<{ delivered: boolean; error?: string }>;
}

/** Bangladeshi mobile numbers to 8801XXXXXXXXX; null if not a valid BD mobile number. */
export function normalizeBdPhone(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const d = raw.replace(/[^\d]/g, "").replace(/^00/, "");
  let n = d;
  if (/^01[3-9]\d{8}$/.test(d)) n = `88${d}`;
  else if (/^1[3-9]\d{8}$/.test(d)) n = `880${d}`;
  return /^8801[3-9]\d{8}$/.test(n) ? n : null;
}

export const logSms: SmsProvider = {
  name: "log",
  async send(to, message) {
    if (process.env.NODE_ENV !== "test") console.log(`[sms:log] to=***${to.slice(-4)} chars=${message.length}`);
    return { delivered: true };
  }
};

function bulkSmsBd(apiKey: string, senderId: string): SmsProvider {
  return {
    name: "bulksmsbd",
    async send(to, message) {
      const url = new URL("https://bulksmsbd.net/api/smsapi");
      url.search = new URLSearchParams({ api_key: apiKey, type: "text", number: to, senderid: senderId, message }).toString();
      try {
        const r = await fetch(url, { method: "GET" });
        const body = await r.text();
        // BulkSMSBD answers {"response_code":202,...} on success
        const ok = r.ok && /"response_code"\s*:\s*202/.test(body);
        return { delivered: ok, error: ok ? undefined : `HTTP ${r.status}` };
      } catch (e) {
        return { delivered: false, error: (e as Error).message };
      }
    }
  };
}

function httpSms(template: string, apiKey?: string): SmsProvider {
  return {
    name: "http",
    async send(to, message) {
      const url = template.replace("{to}", encodeURIComponent(to)).replace("{message}", encodeURIComponent(message));
      try {
        const r = await fetch(url, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} });
        return { delivered: r.ok, error: r.ok ? undefined : `HTTP ${r.status}` };
      } catch (e) {
        return { delivered: false, error: (e as Error).message };
      }
    }
  };
}

let override: SmsProvider | null = null;
export function setSmsProvider(p: SmsProvider | null) {
  override = p;
}

export function getSmsProvider(): SmsProvider {
  if (override) return override;
  const kind = process.env.SMS_PROVIDER ?? "log";
  if (kind === "bulksmsbd" && process.env.SMS_API_KEY && process.env.SMS_SENDER_ID) return bulkSmsBd(process.env.SMS_API_KEY, process.env.SMS_SENDER_ID);
  if (kind === "http" && process.env.SMS_API_URL) return httpSms(process.env.SMS_API_URL, process.env.SMS_API_KEY);
  return logSms;
}

/** Sends an SMS and records it in SmsLog. */
export async function sendSms(o: { businessId: string; to: string; message: string; kind: string; customerId?: string | null }) {
  const phone = normalizeBdPhone(o.to);
  const provider = getSmsProvider();
  let result: { delivered: boolean; error?: string };
  try {
    await assertWithinLimit(prisma, o.businessId, "smsPerMonth");
    const biz = await prisma.business.findUnique({ where: { id: o.businessId }, select: { isDemo: true } });
    // Demo businesses never send real SMS
    result = biz?.isDemo ? { delivered: false, error: "SMS is not sent from the demo" } : phone ? await provider.send(phone, o.message) : { delivered: false, error: "Invalid Bangladeshi mobile number" };
  } catch (e) {
    if (!(e instanceof HttpError) || e.status !== 402) throw e;
    result = { delivered: false, error: e.message };
  }
  const log = await prisma.smsLog.create({
    data: {
      businessId: o.businessId,
      to: phone ?? o.to,
      message: o.message,
      kind: o.kind,
      provider: provider.name,
      delivered: result.delivered,
      error: result.error ?? null,
      customerId: o.customerId ?? null
    }
  });
  return log;
}
