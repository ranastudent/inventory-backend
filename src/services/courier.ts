// Courier integration: Steadfast and Pathao adapters. A business without saved credentials for a
// provider gets a mock adapter (no network, statuses advance on each refresh) so the flow can be built
// and tested end to end.
import type { ShipmentStatus } from "@prisma/client";
import { HttpError } from "../lib/errors";

export interface ConsignmentInput {
  orderRef: string;
  recipientName: string;
  recipientPhone: string;
  recipientAddress: string;
  codAmount: number;
  note?: string | null;
  itemQuantity?: number;
}

export interface CourierAdapter {
  provider: string;
  mock: boolean;
  create(input: ConsignmentInput): Promise<{ consignmentId: string; trackingCode: string | null; providerStatus: string; charge?: number | null }>;
  status(consignmentId: string, current: { providerStatus: string | null }): Promise<{ providerStatus: string }>;
}

export const PROVIDERS = {
  steadfast: { name: "Steadfast Courier", credentialFields: ["apiKey", "secretKey"], optionalFields: ["baseUrl"] },
  pathao: { name: "Pathao Courier", credentialFields: ["clientId", "clientSecret", "username", "password", "storeId"], optionalFields: ["baseUrl"] }
} as const;
export type ProviderId = keyof typeof PROVIDERS;

export function isProvider(p: string): p is ProviderId {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, p);
}

/** Maps provider status text to our status. */
export function mapStatus(raw: string | null | undefined): ShipmentStatus {
  const s = (raw ?? "").toLowerCase().replace(/[\s-]+/g, "_");
  if (!s) return "PENDING";
  if (s.includes("cancel")) return "CANCELLED";
  if (s.includes("return")) return "RETURNED";
  if (s.includes("approval_pending")) return "IN_TRANSIT";
  if (s.includes("delivered")) return "DELIVERED";
  if (s.includes("transit") || s.includes("hub") || s.includes("hold") || s.includes("on_the_way") || s.includes("out_for_delivery")) return "IN_TRANSIT";
  if (s === "picked" || s.includes("picked_up") || s.includes("pickup_done")) return "PICKED_UP";
  return "PENDING";
}

// ---------------- Mock ----------------
const MOCK_FLOW = ["pending", "picked_up", "in_transit", "delivered"];

export function mockAdapter(provider: string): CourierAdapter {
  return {
    provider,
    mock: true,
    async create(input) {
      const id = `MOCK-${provider.slice(0, 3).toUpperCase()}-${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
      return { consignmentId: id, trackingCode: id, providerStatus: "pending", charge: input.recipientAddress.toLowerCase().includes("dhaka") ? 60 : 120 };
    },
    async status(_id, current) {
      const i = MOCK_FLOW.indexOf(current.providerStatus ?? "pending");
      return { providerStatus: MOCK_FLOW[Math.min(i + 1, MOCK_FLOW.length - 1)] ?? "pending" };
    }
  };
}

async function httpJson(url: string, init: RequestInit) {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
  } catch {
    throw new HttpError(502, "Courier service is unreachable, please try again");
  }
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text.slice(0, 200) };
  }
  if (!res.ok) throw new HttpError(502, `Courier rejected the request (${res.status})`, { courier: body?.message ?? body?.errors ?? null });
  return body;
}

// ---------------- Steadfast ----------------
export function steadfastAdapter(c: Record<string, string>): CourierAdapter {
  const base = c.baseUrl || "https://portal.packzy.com/api/v1";
  const headers = { "Api-Key": c.apiKey, "Secret-Key": c.secretKey, "Content-Type": "application/json" };
  return {
    provider: "steadfast",
    mock: false,
    async create(input) {
      const body = await httpJson(`${base}/create_order`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          invoice: input.orderRef,
          recipient_name: input.recipientName,
          recipient_phone: input.recipientPhone,
          recipient_address: input.recipientAddress,
          cod_amount: input.codAmount,
          note: input.note ?? ""
        })
      });
      const cons = body?.consignment;
      if (!cons?.consignment_id) throw new HttpError(502, "Courier did not return a consignment", { courier: body?.message ?? null });
      return { consignmentId: String(cons.consignment_id), trackingCode: cons.tracking_code ?? null, providerStatus: cons.status ?? "in_review" };
    },
    async status(id) {
      const body = await httpJson(`${base}/status_by_cid/${encodeURIComponent(id)}`, { headers });
      return { providerStatus: String(body?.delivery_status ?? "unknown") };
    }
  };
}

// ---------------- Pathao ----------------
export function pathaoAdapter(c: Record<string, string>): CourierAdapter {
  const base = c.baseUrl || "https://api-hermes.pathao.com";
  let token: string | null = null;
  async function auth() {
    if (token) return token;
    const body = await httpJson(`${base}/aladdin/api/v1/issue-token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: c.clientId, client_secret: c.clientSecret, username: c.username, password: c.password, grant_type: "password" })
    });
    if (!body?.access_token) throw new HttpError(502, "Pathao login failed: check the saved credentials");
    token = body.access_token as string;
    return token;
  }
  return {
    provider: "pathao",
    mock: false,
    async create(input) {
      const t = await auth();
      const body = await httpJson(`${base}/aladdin/api/v1/orders`, {
        method: "POST",
        headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          store_id: Number(c.storeId),
          merchant_order_id: input.orderRef,
          recipient_name: input.recipientName,
          recipient_phone: input.recipientPhone,
          recipient_address: input.recipientAddress,
          delivery_type: 48,
          item_type: 2,
          item_quantity: input.itemQuantity ?? 1,
          item_weight: 0.5,
          amount_to_collect: Math.round(input.codAmount),
          special_instruction: input.note ?? ""
        })
      });
      const d = body?.data;
      if (!d?.consignment_id) throw new HttpError(502, "Courier did not return a consignment", { courier: body?.message ?? null });
      return { consignmentId: String(d.consignment_id), trackingCode: String(d.consignment_id), providerStatus: d.order_status ?? "Pending", charge: d.delivery_fee ?? null };
    },
    async status(id) {
      const t = await auth();
      const body = await httpJson(`${base}/aladdin/api/v1/orders/${encodeURIComponent(id)}/info`, { headers: { Authorization: `Bearer ${t}` } });
      return { providerStatus: String(body?.data?.order_status ?? "unknown") };
    }
  };
}

type AdapterFactory = (provider: ProviderId, credentials: Record<string, string> | null) => CourierAdapter;

let factoryOverride: AdapterFactory | null = null;
/** Tests can swap adapters */
export function setCourierFactory(f: AdapterFactory | null) {
  factoryOverride = f;
}

export function adapterFor(provider: ProviderId, credentials: Record<string, string> | null): CourierAdapter {
  if (factoryOverride) return factoryOverride(provider, credentials);
  const complete = credentials && PROVIDERS[provider].credentialFields.every((f) => credentials[f]);
  if (!complete) return mockAdapter(provider);
  return provider === "steadfast" ? steadfastAdapter(credentials!) : pathaoAdapter(credentials!);
}
