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

async function raw(path: string) {
  const res = await fetch(BASE + path, { headers: { Authorization: `Bearer ${token}` } });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, type: res.headers.get("content-type") ?? "", buf };
}

async function phase2() {
  const p = ctx.product;
  const sale = ctx.sale;
  const lookup = await call("GET", `/api/products/lookup?barcode=${encodeURIComponent(p.barcode)}`);
  check("barcode lookup", lookup?.id === p.id, lookup);
  const sr = await call("POST", "/api/sale-returns", { saleId: sale.id, items: [{ productId: p.id, quantity: 1 }] });
  check("sale return", sr?.returnNo === "SRET-000001", sr);
  await call("GET", "/api/sale-returns");
  const purchases = await call("GET", "/api/purchases");
  const pr = await call("POST", "/api/purchase-returns", { purchaseId: purchases.items[0].id, items: [{ productId: p.id, quantity: 1 }] });
  check("purchase return", pr?.returnNo === "PRET-000001", pr);
  const cat = await call("POST", "/api/expense-categories", { name: "Rent" });
  await call("POST", "/api/expenses", { categoryId: cat.id, amount: 100, note: "smoke" });
  await call("GET", "/api/expenses");
  const pl = await call("GET", "/api/reports/profit-loss");
  check("profit-loss has netProfit", typeof pl?.netProfit === "string", pl);
  await call("GET", "/api/reports/reorder");
  const st = await call("PUT", "/api/settings", { vatPercent: 5, invoiceFooter: "ধন্যবাদ", language: "bn" });
  check("settings saved", st?.vatPercent === "5", st);
  await call("GET", "/api/settings");
  for (const [path, type] of [
    ["/api/export/reports/sales?format=csv", "text/csv"],
    ["/api/export/reports/stock?format=pdf", "application/pdf"],
    ["/api/export/reports/profit-loss?format=pdf", "application/pdf"],
    [`/api/export/sales/${sale.id}`, "application/pdf"],
    [`/api/export/purchases/${purchases.items[0].id}`, "application/pdf"]
  ]) {
    const r = await raw(path);
    check(`export ${path}`, r.status === 200 && r.type.startsWith(type) && r.buf.length > 50, { status: r.status, type: r.type });
  }
  // AI: 503 without key, 200 with key
  const ai = await fetch(BASE + "/api/ai/status", { headers: { Authorization: `Bearer ${token}` } });
  check("ai status is 200 or 503", ai.status === 200 || ai.status === 503, ai.status);
  console.log(`  (AI ${ai.status === 200 ? "configured" : "not configured: 503 as designed"})`);
}

async function phase3() {
  const iso = (d: number) => new Date(Date.now() + d * 86400000).toISOString().slice(0, 10);
  const whs = await call("GET", "/api/warehouses");
  const main = whs?.find((w: any) => w.isDefault);
  check("default warehouse", !!main, whs);
  const b2 = await call("POST", "/api/warehouses", { name: "Smoke Branch" });
  const p = await call("POST", "/api/products", { name: "Smoke Milk", trackBatch: true, costPrice: 50, salePrice: 70 });
  await call("POST", "/api/purchases", {
    items: [
      { productId: p.id, quantity: 5, unitCost: 50, batchNo: "LATE", expiryDate: iso(60) },
      { productId: p.id, quantity: 3, unitCost: 50, batchNo: "SOON", expiryDate: iso(10) }
    ],
    paid: 400
  });
  const sale = await call("POST", "/api/sales", { items: [{ productId: p.id, quantity: 4 }] });
  check("FEFO allocation", sale?.items?.[0]?.batches?.[0]?.batch?.batchNo === "SOON", sale?.items?.[0]?.batches);
  const t = await call("POST", "/api/transfers", { fromWarehouseId: main.id, toWarehouseId: b2.id, items: [{ productId: p.id, quantity: 2 }] });
  check("transfer number", /^TRF-\d{6}$/.test(t?.transferNo ?? ""), t);
  const ps = await call("GET", `/api/products/${p.id}/stock`);
  check("per-warehouse stock", ps?.warehouses?.length === 2 && ps.total === "4", ps);
  const near = await call("GET", "/api/batches/near-expiry?days=30");
  check("near expiry", Array.isArray(near?.items), near);
  const shirt = await call("POST", "/api/products", { name: "Smoke Shirt", costPrice: 200, salePrice: 300 });
  const v = await call("POST", `/api/products/${shirt.id}/variants`, { attributes: { size: "M", colour: "Blue" }, openingStock: 3 });
  check("variant", v?.parentId === shirt.id, v);
  const ph = await call("POST", "/api/products", { name: "Smoke Phone", trackSerial: true, costPrice: 9000, salePrice: 11000 });
  const imei = `SMK${Date.now()}`;
  await call("POST", "/api/purchases", { items: [{ productId: ph.id, quantity: 1, unitCost: 9000, serials: [imei] }], paid: 9000 });
  await call("POST", "/api/sales", { items: [{ productId: ph.id, quantity: 1, unitPrice: 8000, serials: [imei] }], paid: 10000 });
  const ser = await call("GET", `/api/serials/${imei}`);
  check("serial sold", ser?.status === "SOLD", ser);
  const alerts = await call("GET", "/api/alerts");
  check("below-cost alert", alerts?.items?.some((a: any) => a.type === "SALE_BELOW_COST"), alerts);
  await call("POST", "/api/alerts/read-all");
  const c = await call("POST", "/api/customers", { name: "Smoke Due", phone: "01700000001" });
  await call("POST", "/api/sales", { customerId: c.id, items: [{ productId: shirt.id, quantity: 1 }], paid: 0 }, [201, 400]);
  const sms = await call("POST", `/api/sms/due-reminder/${c.id}`);
  check("sms logged", typeof sms?.delivered === "boolean", sms);
  await call("GET", "/api/sms/logs");
  const csv = "পণ্যের নাম,ক্রয়মূল্য,বিক্রয়মূল্য,স্টক\nSmoke Import A,10,15,4\nSmoke Milk,50,70,1";
  const prev = await call("POST", "/api/import/products/preview", { csv });
  check("import preview", prev?.summary?.new === 1 && prev?.summary?.duplicates === 1, prev?.summary);
  const com = await call("POST", "/api/import/products/commit", { csv });
  check("import commit", com?.created === 1, com);
  const st = await call("PUT", "/api/settings", { dueReminderDays: 7, largeAdjustmentValue: 5000 });
  check("settings thresholds", st?.dueReminderDays === 7, st);
  const scan = await fetch(BASE + "/api/ai/scan-invoice", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ image: "A".repeat(200) })
  });
  check("scan-invoice 503 without key (or 4xx/200 with key)", [503, 422, 200, 502].includes(scan.status), scan.status);
}

async function phase4() {
  const plans = await call("GET", "/api/plans", undefined, [200], false);
  check("plans listed", plans?.length === 3, plans);
  const plan = await call("GET", "/api/plan");
  check("plan usage", typeof plan?.usage?.products === "number", plan);
  await call("GET", "/api/admin/stats", undefined, [403]);
  const couriers = await call("GET", "/api/couriers");
  check("couriers in mock mode", couriers?.every((c: any) => c.mode === "mock"), couriers);
  const p = await call("POST", "/api/products", { name: "Smoke Chal", unit: "kg", costPrice: 60, salePrice: 75, openingStock: 40 });
  const c = await call("POST", "/api/customers", { name: "Smoke Courier", phone: "01711223344" });
  const sale = await call("POST", "/api/sales", { customerId: c.id, items: [{ productId: p.id, quantity: 2 }], paid: 0 });
  const sh = await call("POST", "/api/shipments", { provider: "steadfast", saleId: sale.id, recipientAddress: "House 1, Road 1, Dhanmondi, Dhaka" });
  check("mock consignment", sh?.mock === true && !!sh?.consignmentId, sh);
  const rf = await call("POST", `/api/shipments/${sh.id}/refresh`);
  check("shipment advanced", rf?.status === "PICKED_UP", rf);
  const cs = await call("GET", "/api/chatbot/settings");
  const key = cs?.channelKey;
  const ver = await fetch(`${BASE}/api/webhooks/messenger/${key}?hub.mode=subscribe&hub.verify_token=${cs.verifyToken}&hub.challenge=4242`);
  check("meta webhook verification", ver.status === 200 && (await ver.text()) === "4242", ver.status);
  const sid = `smoke-${Date.now()}`;
  const g = await call("POST", `/api/public/chat/${key}`, { sessionId: sid, message: "hello" }, [200], false);
  check("chat greeting", g?.intent === "greeting", g);
  const q = await call("POST", `/api/public/chat/${key}`, { sessionId: sid, message: "smoke chal price?" }, [200], false);
  check("chat price from live data", q?.intent === "product" && q.reply.includes("75"), q);
  const o = await call("POST", `/api/public/chat/${key}`, { sessionId: sid, message: "order 3 kg smoke chal" }, [200], false);
  check("chat order", o?.intent === "order", o);
  await call("POST", `/api/public/chat/${key}`, { sessionId: sid, message: "01799887766, Road 3, Mirpur 10, Dhaka" }, [200], false);
  const reqs = await call("GET", "/api/order-requests?status=PENDING");
  check("order request with contact", reqs?.items?.[0]?.phone === "8801799887766", reqs?.items?.[0]);
  const conf = await call("POST", `/api/order-requests/${reqs.items[0].id}/confirm`, { paid: 0 });
  check("order confirmed into sale", !!conf?.sale?.invoiceNo, conf);
  const v = await call("POST", "/api/voice/draft-sale", { text: "দুই কেজি smoke chal বাকিতে" });
  check("voice draft", v?.items?.[0]?.productId === p.id && v.payment?.mode === "due", v);
  const f = await call("GET", `/api/forecast/products/${p.id}?horizon=7`);
  check("forecast", f?.days?.length === 7, f);
  await call("GET", "/api/forecast");
}

async function phase5() {
  // The smoke business is on FREE: free features are exercised, premium ones must answer 402
  const plans = await call("GET", "/api/plans", undefined, [200], false);
  check("plans list features", plans?.[1]?.features?.includes("purchaseOrders"), plans?.[1]);
  const p = await call("POST", "/api/products", { name: "Smoke Dal", unit: "kg", costPrice: 100, salePrice: 130, openingStock: 20, barcode: `SMD${Date.now()}` });
  const c = await call("POST", "/api/customers", { name: "Smoke Link", phone: "01755667788" });
  const sale = await call("POST", "/api/sales", { customerId: c.id, items: [{ productId: p.id, quantity: 2 }], paid: 200, vat: 0 });
  const link = await call("POST", `/api/share/sales/${sale.id}`);
  check("whatsapp link", link?.whatsappUrl?.startsWith("https://wa.me/8801755667788"), link);
  const pub = await call("GET", `/api/p/invoice/${link.token}`, undefined, [200], false);
  check("public invoice has no cost", pub?.total === "260" && !JSON.stringify(pub).includes("cost"), pub);
  const page = await fetch(`${BASE}/api/p/invoice/${link.token}/view`);
  check("public invoice page", page.status === 200 && (await page.text()).includes("Smoke Dal"), page.status);
  const pdf = await fetch(`${BASE}/api/p/invoice/${link.token}/pdf`);
  check("public invoice pdf", pdf.headers.get("content-type") === "application/pdf", pdf.status);
  const st = await call("POST", `/api/share/customers/${c.id}`);
  const stmt = await call("GET", `/api/p/statement/${st.token}`, undefined, [200], false);
  check("public statement", stmt?.balanceDue === "60", stmt);
  await call("DELETE", `/api/share/sales/${sale.id}`, undefined, [204]);
  await call("GET", `/api/p/invoice/${link.token}`, undefined, [404], false);

  const count = await call("POST", "/api/stock-counts", { productIds: [p.id] }, [201]);
  for (let i = 0; i < 17; i++) await call("POST", `/api/stock-counts/${count.id}/scan`, { barcode: p.barcode });
  const done = await call("POST", `/api/stock-counts/${count.id}/complete`, {});
  check("stock count adjusted", done?.adjusted?.[0]?.quantity === "-1", done?.adjusted);

  let acc = await call("GET", "/api/cashbook/accounts");
  let cash = acc?.items?.find((a: any) => a.type === "CASH");
  const entries = await call("GET", `/api/cashbook/entries?accountId=${cash?.id}`);
  check("cashbook recorded today's sales", entries?.items?.some((e: any) => e.refType === "SALE"), entries?.items?.length);
  await call("PUT", `/api/cashbook/accounts/${cash.id}`, { openingBalance: 100000 });
  acc = await call("GET", "/api/cashbook/accounts");
  cash = acc?.items?.find((a: any) => a.type === "CASH");
  check("opening balance shifts balance", Number(cash?.balance) > 0 && cash?.openingBalance === "100000", cash);
  const dc = await call("GET", "/api/cashbook/day-close");
  check("day close preview", dc?.account?.type === "CASH" && typeof dc?.expected === "string", dc);
  const closed = await call("POST", "/api/cashbook/day-close", { counted: dc.expected }, [201]);
  check("day close matched", closed?.status === "matched", closed);

  const lab = await fetch(`${BASE}/api/labels`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ items: [{ productId: p.id, copies: 3 }], layout: "roll-50x30" })
  });
  check("label pdf", lab.status === 200 && lab.headers.get("x-label-count") === "3", lab.status);

  for (const path of ["/api/purchase-orders", "/api/price-lists", "/api/coupons", "/api/installments", "/api/reports/abc", "/api/loyalty/settings"]) {
    const r = await call("GET", path, undefined, [402]);
    check(`${path} needs a paid plan`, r?.details?.requiredPlan === "BASIC", r);
  }
}

async function phase6() {
  const docs = await call("GET", "/api/meta/docs", undefined, [200], false);
  check("docs list demo endpoint", docs?.endpoints?.some((e: any) => e.path === "/api/demo"));
  const main = token;

  // Sessions: a second login can be logged out on its own
  const second = await call("POST", "/api/auth/login", { email: ctx.email, password: "smoke-pass-123" }, [200], false);
  const sessions = await call("GET", "/api/auth/sessions");
  check("sessions listed", Array.isArray(sessions) && sessions.length >= 2 && sessions.some((x: any) => x.current), sessions);
  const mine = sessions.find((x: any) => x.current);
  const other = sessions.filter((x: any) => !x.current).sort((a: any, b: any) => b.createdAt.localeCompare(a.createdAt))[0];
  await call("DELETE", `/api/auth/sessions/${other.id}`, undefined, [204]);
  token = second.token;
  await call("GET", "/api/auth/me", undefined, [401]);
  token = main;
  check("this device stays logged in", !!mine);

  // Two-step login with the authenticator code and a recovery code
  const { totp } = await import("../src/lib/totp");
  const setup = await call("POST", "/api/auth/2fa/setup");
  const enabled = await call("POST", "/api/auth/2fa/enable", { code: totp(setup.secret) });
  check("2fa enabled with 10 recovery codes", enabled?.recoveryCodes?.length === 10, enabled);
  const step1 = await call("POST", "/api/auth/login", { email: ctx.email, password: "smoke-pass-123" }, [200], false);
  check("login asks for the second step", step1?.twoFactorRequired === true && !step1?.token, step1);
  await call("POST", "/api/auth/login/2fa", { challengeToken: step1.challengeToken, code: "000000" }, [401], false);
  const step2 = await call("POST", "/api/auth/login/2fa", { challengeToken: step1.challengeToken, code: enabled.recoveryCodes[0] }, [200], false);
  check("recovery code logs in", !!step2?.token && step2?.recoveryCodesLeft === 9, step2);
  await call("POST", "/api/auth/2fa/disable", { password: "smoke-pass-123", code: enabled.recoveryCodes[1] });

  // Backup
  const backup = await call("GET", "/api/backup");
  check("backup has data, no secrets", backup?.format === "stocksathi-backup" && backup?.counts?.products > 0 && !JSON.stringify(backup).includes("passwordHash"), backup?.counts);
  const xlsx = await fetch(`${BASE}/api/backup?format=xlsx`, { headers: { Authorization: `Bearer ${token}` } });
  check("backup xlsx", xlsx.status === 200 && Buffer.from(await xlsx.arrayBuffer()).subarray(0, 2).toString() === "PK", xlsx.status);

  // API keys need PRO
  const keys = await call("GET", "/api/developer/api-keys", undefined, [402]);
  check("api keys need PRO", keys?.details?.requiredPlan === "PRO", keys);

  // Pharmacy mode
  await call("GET", "/api/pharmacy/search?q=napa", undefined, [400]);
  await call("PUT", "/api/settings", { businessType: "PHARMACY", rxEnforce: true });
  const napa = await call("POST", "/api/products", { name: "Smoke Napa 500", genericName: "Paracetamol", strength: "500 mg", dosageForm: "Tablet", salePrice: 12, costPrice: 9, openingStock: 0 });
  await call("POST", "/api/products", { name: "Smoke Ace 500", genericName: "Paracetamol", strength: "500mg", dosageForm: "Tablet", salePrice: 11, costPrice: 8, openingStock: 30 });
  const azi = await call("POST", "/api/products", { name: "Smoke Azithro", genericName: "Azithromycin", rxRequired: true, salePrice: 120, costPrice: 100, openingStock: 5 });
  const search = await call("GET", "/api/pharmacy/search?q=paracetamol");
  check("generic search", search?.count === 2, search);
  const alt = await call("GET", `/api/pharmacy/alternatives/${napa.id}`);
  check("alternatives", alt?.alternatives?.[0]?.name === "Smoke Ace 500", alt?.alternatives);
  const blocked = await call("POST", "/api/sales", { items: [{ productId: azi.id, quantity: 1 }], paid: 120, vat: 0 }, [400]);
  check("prescription required", /prescription/i.test(blocked?.error ?? ""), blocked);
  const rx = await call("POST", "/api/pharmacy/prescriptions", { patientName: "Smoke Patient", doctorName: "Dr. Smoke" }, [201]);
  const rxSale = await call("POST", "/api/sales", { items: [{ productId: azi.id, quantity: 1 }], paid: 120, vat: 0, prescriptionId: rx.id }, [201]);
  check("sale with prescription", rxSale?.prescriptionId === rx.id, rxSale);
  const dash = await call("GET", "/api/pharmacy/dashboard");
  check("pharmacy dashboard", dash?.expiry && dash?.last30Days?.prescriptionSales >= 1, dash?.last30Days);
  await call("PUT", "/api/settings", { businessType: "GENERAL", rxEnforce: false });

  // Demo shop (public): PRO features work, risky ones are off
  const types = await call("GET", "/api/demo/types", undefined, [200], false);
  check("demo types", types?.types?.length === 2, types);
  const demo = await call("POST", "/api/demo", { type: "pharmacy" }, [201, 429], false);
  if (demo?.token) {
    token = demo.token;
    check("demo is a pharmacy", demo.business?.isDemo === true && demo.business?.businessType === "PHARMACY", demo.business);
    const products = await call("GET", "/api/products?pageSize=50");
    check("demo has products", products?.total >= 15, products?.total);
    const sales = await call("GET", "/api/sales?pageSize=1");
    check("demo has sales history", sales?.total >= 100, sales?.total);
    const ddash = await call("GET", "/api/pharmacy/dashboard");
    check("demo has expiring stock", ddash?.expiry?.expired?.batches >= 1, ddash?.expiry?.expired);
    await call("GET", "/api/reports/abc");
    const coupons = await call("GET", "/api/coupons");
    check("demo coupon", JSON.stringify(coupons).includes("WELCOME10"), coupons);
    await call("GET", "/api/developer/api-keys", undefined, [403]);
    await call("POST", "/api/users", { name: "x", email: `x${Date.now()}@stocksathi.test`, password: "password123", role: "STAFF" }, [403]);
    token = main;
  } else {
    console.log("NOTE demo limit reached for this network; skipped demo checks");
  }
}

const phases: Record<number, () => Promise<void>> = { 1: phase1, 2: phase2, 3: phase3, 4: phase4, 5: phase5, 6: phase6 };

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
