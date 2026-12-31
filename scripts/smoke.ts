/* Live smoke test: npx tsx scripts/smoke.ts [baseUrl] [phase]
 * Registers a throwaway "Smoke Test" business and exercises the API of every phase up to [phase]. */
const BASE = process.argv[2] ?? "https://stocksathi-api.onrender.com";
const PHASE = Number(process.argv[3] ?? 1);

let token = "";
let failures = 0;
let passes = 0;

async function call(method: string, path: string, body?: unknown, expected = [200, 201, 204], auth = true) {
  const res = await fetch(BASE + path, {
    method,
    headers: { "Content-Type": "application/json", ...(auth && token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  const ok = expected.includes(res.status);
  if (ok) passes++;
  else failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${method} ${path} -> ${res.status}${ok ? "" : ` ${text.slice(0, 300)}`}`);
  return json;
}

function check(label: string, cond: boolean, extra?: unknown) {
  if (cond) passes++;
  else failures++;
  console.log(`${cond ? "PASS" : "FAIL"} ${label}${cond ? "" : ` ${JSON.stringify(extra)?.slice(0, 300)}`}`);
}

export const ctx: Record<string, any> = {};

async function phase1() {
  await call("GET", "/health", undefined, [200], false);
  await call("GET", "/health/db", undefined, [200], false);
  const meta = await call("GET", "/api/meta", undefined, [200], false);
  check("meta has phase", typeof meta?.phase === "number", meta);
  const docs = await call("GET", "/api/meta/docs", undefined, [200], false);
  check("docs list sales endpoint", docs?.endpoints?.some((e: any) => e.path === "/api/sales"));

  const email = `smoke.${Date.now()}@stocksathi.test`;
  const reg = await call("POST", "/api/auth/register", { businessName: "Smoke Test Shop", name: "Smoke Owner", email, password: "smoke-pass-123" }, [201], false);
  token = reg.token;
  ctx.email = email;

  const cat = await call("POST", "/api/categories", { name: "Smoke Category" });
  const p = await call("POST", "/api/products", { name: "Smoke Rice", categoryId: cat.id, costPrice: 50, salePrice: 70, reorderLevel: 5, openingStock: 10, barcode: `SMK${Date.now()}` });
  ctx.product = p;
  check("opening stock", p.stock === "10", p);
  const adj = await call("POST", `/api/products/${p.id}/adjust`, { quantity: -1, note: "smoke" });
  check("adjust", adj.product.stock === "9", adj);
  const list = await call("GET", "/api/products?q=Smoke");
  check("product search", list.total === 1, list);
  await call("GET", `/api/products/${p.id}/movements`);

  const sup = await call("POST", "/api/suppliers", { name: "Smoke Supplier" });
  ctx.supplier = sup;
  const pur = await call("POST", "/api/purchases", { supplierId: sup.id, items: [{ productId: p.id, quantity: 5, unitCost: 55 }], paid: 100, method: "CASH" });
  check("purchase invoice", pur.invoiceNo === "PUR-000001" && pur.due === "175", pur);
  await call("GET", `/api/purchases/${pur.id}`);
  await call("GET", "/api/purchases");

  const cust = await call("POST", "/api/customers", { name: "Smoke Customer", phone: "01700000000", creditLimit: 1000 });
  ctx.customer = cust;
  const sale = await call("POST", "/api/sales", { customerId: cust.id, items: [{ productId: p.id, quantity: 4 }], discount: 10, paid: 200, paymentMethod: "CASH" });
  check("sale totals", sale.invoiceNo === "INV-000001" && sale.total === "270" && sale.due === "70", sale);
  ctx.sale = sale;
  const over = await call("POST", "/api/sales", { items: [{ productId: p.id, quantity: 999 }] }, [400]);
  check("oversell rejected", /Insufficient/.test(over?.error ?? ""), over);
  const detail = await call("GET", `/api/sales/${sale.id}`);
  check("sale detail has business", detail.business?.name === "Smoke Test Shop", detail);
  await call("GET", "/api/sales");

  await call("POST", "/api/payments", { partyType: "CUSTOMER", customerId: cust.id, amount: 20, method: "BKASH" });
  await call("POST", "/api/payments", { partyType: "SUPPLIER", supplierId: sup.id, amount: 75 });
  const cl = await call("GET", `/api/customers/${cust.id}/ledger`);
  check("customer ledger balance", cl.closingBalance === "50", cl);
  const sl = await call("GET", `/api/suppliers/${sup.id}/ledger`);
  check("supplier ledger balance", sl.closingBalance === "100", sl);
  await call("GET", "/api/payments");

  const dash = await call("GET", "/api/dashboard");
  check("dashboard today sales", dash.todaySales === "270", dash);
  await call("GET", "/api/reports/sales");
  await call("GET", "/api/reports/stock");
  await call("GET", "/api/reports/top-products");
  await call("GET", "/api/reports/dead-stock");

  const staffEmail = `smoke.staff.${Date.now()}@stocksathi.test`;
  await call("POST", "/api/users", { name: "Smoke Staff", email: staffEmail, password: "smoke-pass-123", role: "STAFF" });
  await call("GET", "/api/users");
  await call("GET", "/api/activity");
  const ownerToken = token;
  const login = await call("POST", "/api/auth/login", { email: staffEmail, password: "smoke-pass-123" }, [200], false);
  token = login.token;
  const sp = await call("GET", `/api/products/${p.id}`);
  check("staff cannot see costPrice", sp && !("costPrice" in sp), sp);
  await call("GET", "/api/reports/sales", undefined, [403]);
  token = ownerToken;
  await call("POST", "/api/cron/daily-summary", undefined, [401], false);
}

const phases: Record<number, () => Promise<void>> = { 1: phase1 };

export function registerPhase(n: number, fn: () => Promise<void>) {
  phases[n] = fn;
}
export { call, check };

async function main() {
  console.log(`Smoke testing ${BASE} up to phase ${PHASE}`);
  for (let i = 1; i <= PHASE; i++) {
    if (!phases[i]) {
      try {
        await import(`./smoke-phase${i}`);
      } catch {
        /* optional module */
      }
    }
    if (phases[i]) {
      console.log(`--- phase ${i} ---`);
      await phases[i]();
    }
  }
  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
