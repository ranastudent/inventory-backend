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

## Login
- Email + password (`POST /api/auth/login`), optional two-step login (TOTP, `/api/auth/2fa/*`).
- **Sign in with Google** (`POST /api/auth/google`): the frontend gets an ID token from Google Identity Services and sends it as `credential`; the server verifies it with `google-auth-library` against `GOOGLE_CLIENT_ID` (public Web client ID, no client secret, no redirect). Existing accounts are matched by email and linked (`User.googleSub`); new people are asked for a shop name (`needsBusiness`) and get a business + OWNER account like `/register`. Accounts created this way have no password until they set one with `change-password`. `GET /api/auth/config` tells the frontend whether to show the button.
- `/login` and `/google` share a limit of 20 tries per IP per 10 minutes.

## Roadmap
| Phase | Scope |
|---|---|
| 0 | Foundation: schema, auth, health, CI, deploy |
| 1 | MVP: products, categories, suppliers, customers, purchases, sales, due ledger, stock alerts, dashboard, reports |
| 2 | POS/barcode, returns, expenses, P&L, exports, Bangla, AI assistant, smart daily summary, reorder suggestions |
| 3 | Multi-branch/warehouse, batches & expiry, variants, SMS, AI invoice scan, AI import, due reminders, anomaly alerts |
| 4 | SaaS plans, courier integration, customer chatbot, voice input, demand forecasting |
| 5 | PWA + Android APK |
