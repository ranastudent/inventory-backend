# Things only you (the owner) can do

Everything else is automated. Items are added here as phases are built.

## Render
- [ ] **Auto-deploy after CI**: Render dashboard → `stocksathi-api` → Settings → Build & Deploy → Auto-Deploy → **After CI Checks Pass**.
  (At the time of writing it was still "On Commit"; a local pre-push hook runs the same checks, but this setting is the real safety net.)

## Scheduled jobs (daily summary, low stock alerts)
Render cron jobs are not free, so the schedule runs on GitHub Actions instead (`.github/workflows/cron.yml`, free).
- [ ] Copy the value of `CRON_SECRET` from Render dashboard → `stocksathi-api` → Environment.
- [ ] GitHub → `ranastudent/inventory-backend` → Settings → Secrets and variables → Actions → **New repository secret** named `CRON_SECRET` with that value.
  Until then the scheduled workflow is skipped (no failures).

## Notifications (optional)
Notifications are written to the server log by default (`NOTIFIER=log`). To send real e-mail:
- [ ] Create a free [Resend](https://resend.com) account and verify a sender domain/address.
- [ ] On Render set `NOTIFIER=resend`, `RESEND_API_KEY=<key>`, `NOTIFY_FROM_EMAIL=<verified sender>`.

## AI features (Phase 2+)
AI endpoints (`/api/ai/*`) return 503 until a key is configured; everything else works without it.
- [ ] Create an API key at https://platform.claude.com (Settings → API keys) and add billing credit.
- [ ] Render → `stocksathi-api` → Environment: set `ANTHROPIC_API_KEY`. (`AI_MODEL_FAST=claude-haiku-5-5` and `AI_MODEL_SMART=claude-sonnet-5-5` are already set.)
- Each business has a daily AI request limit (default 50, column `Business.aiDailyLimit`).
- Sonnet requests use Anthropic's server-side refusal fallback (`fallbacks: "default"`), so a declined request is retried on a fallback model automatically.
