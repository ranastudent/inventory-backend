# StockSathi – Inventory Management API

Backend for the StockSathi inventory management system (Bangladesh-focused, multi-tenant SaaS-ready).

- **Stack:** Node.js 22, Express 5, TypeScript, Prisma 6, PostgreSQL (Neon)
- **Frontend repo:** `inventory-frontend` (Next.js)
- **Hosting:** Render (web service, Singapore) + Neon Postgres (Singapore)

## Local setup
```bash
cp .env.example .env      # fill in DATABASE_URL, DIRECT_URL, JWT_SECRET
npm install
npx prisma migrate deploy
npm run dev               # http://localhost:4000
```

## Quality gates
- `npm run check` = lint + typecheck + tests (also runs as a git **pre-push hook**)
- GitHub Actions (`.github/workflows/ci.yml`) runs lint, typecheck, tests against Postgres 17 and a build on every push.
- Render auto-deploys **only after CI checks pass**, so a broken commit never replaces the running server.

## API contract
- `docs/API.md` (generated from `src/meta/endpoints.ts` with `npm run docs`; a test fails if it is stale)
- Live JSON: `GET /api/meta` (highest live phase) and `GET /api/meta/docs` (full contract)
- Things that need the owner: `docs/USER-TODO.md`

## Roadmap
| Phase | Scope |
|---|---|
| 0 | Foundation: schema, auth, health, CI, deploy |
| 1 | MVP: products, categories, suppliers, customers, purchases, sales, due ledger, stock alerts, dashboard, reports |
| 2 | POS/barcode, returns, expenses, P&L, exports, Bangla, AI assistant, smart daily summary, reorder suggestions |
| 3 | Multi-branch/warehouse, batches & expiry, variants, SMS, AI invoice scan, AI import, due reminders, anomaly alerts |
| 4 | SaaS plans, courier integration, customer chatbot, voice input, demand forecasting |
| 5 | PWA + Android APK |
