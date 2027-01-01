# StockSathi: Inventory Management API

[![CI](https://github.com/ranastudent/inventory-backend/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ranastudent/inventory-backend/actions/workflows/ci.yml)
![Node.js 22](https://img.shields.io/badge/Node.js-22-339933?logo=nodedotjs&logoColor=white)
![Express 5](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![Prisma](https://img.shields.io/badge/Prisma-6-2D3748?logo=prisma&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-Neon-4169E1?logo=postgresql&logoColor=white)

The REST API behind StockSathi, a multi-tenant inventory, POS and accounting app for small shops and pharmacies in Bangladesh. It serves about 250 endpoints, and every business's data is kept apart by `businessId`.

**[Live site](https://stocksathi-4jy0.onrender.com)** · [Open the app](https://stocksathi-web.onrender.com) · [API health](https://stocksathi-api.onrender.com/health) · [Live API contract](https://stocksathi-api.onrender.com/api/meta/docs) · [Frontend repository](https://github.com/ranastudent/inventory-frontend)

![StockSathi dashboard](https://raw.githubusercontent.com/ranastudent/inventory-frontend/main/docs/screenshots/after-dashboard-light-en.png)

> The API runs on Render's free plan, which sleeps when idle, so the first request can take about a minute.

## Features

- **Inventory:** products, categories, variants, batches and expiry with first-expiry-first-out selling, serial/IMEI and warranty, multiple warehouses, stock transfers, stock counts, a full stock movement history, CSV/Excel import and barcode label PDFs.
- **Sales and purchases:** POS sales with invoice numbers, credit limits and stock checks, returns, purchase orders, purchases, coupons, loyalty points, price lists, instalments and pharmacy mode with prescriptions.
- **Money and reports:** customer and supplier ledgers, payments, cashbook and day close, expenses, profit and loss, margin, ABC, VAT, staff commission and busy hours, exported as CSV or PDF (with Bangla fonts).
- **AI (free Gemini API, optional Claude):** an assistant with tools over the shop's own data, daily summary, reorder suggestions, demand forecast (moving average with weekday pattern), memo photo to draft purchase, Bangla voice to draft sale, and AI column mapping for imports. Each business has a daily AI limit.
- **Automation:** anomaly alerts (selling below cost, large adjustments, odd hours), SMS due reminders, low-stock and expiry alerts, all run daily from GitHub Actions.
- **Integrations:** Steadfast and Pathao courier booking and tracking, a customer chatbot for the website, Messenger and WhatsApp that answers from live stock and takes orders, API keys and signed webhooks, and backups.
- **SaaS and security:** FREE/BASIC/PRO plans with usage limits (402 when a limit is reached), a super-admin API, owner/manager/staff roles, JWT with device sessions, TOTP two-step login, Sign in with Google, login rate limits, helmet, CORS and an activity log.

## Architecture

```mermaid
flowchart LR
  W[Next.js web app, PWA, Android] -- "REST + JWT" --> A[Express 5 API]
  A -- Prisma --> D[(PostgreSQL on Neon)]
  A --> G[Gemini / Claude]
  A --> S[SMS, couriers, Meta]
  GA[GitHub Actions] -- "CI: lint, types, tests on Postgres 17" --> R[Render deploy]
  GA -- "cron: daily jobs" --> A
```

- Money and quantities are stored as `Decimal`, never floats.
- Every row that belongs to a shop carries `businessId`, and every query is scoped to it.
- `GET /api/meta/docs` is the live, machine-readable API contract that the frontend follows. A test fails if `docs/API.md` is out of date.
- Render deploys only after CI passes, so a broken commit never replaces the running server.

## Tech stack

Node.js 22 · Express 5 · TypeScript · Prisma 6 · PostgreSQL (Neon) · zod · JWT · bcrypt · google-auth-library · Gemini API / Anthropic SDK · PDFKit · ExcelJS · Vitest and Supertest · GitHub Actions · Render

## Author

**Reduanul Islam** ([@ranastudent](https://github.com/ranastudent)): design, backend, frontend and deployment.

---

## Developer notes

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
