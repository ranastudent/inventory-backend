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
AI endpoints (`/api/ai/*`) return 503 until a key is configured; everything else works without it. `GEMINI_API_KEY` is set on Render (31 Dec 2026) and was checked live: chat with tools in Bangla and English, the daily summary and memo photo scanning all work. On Render `GEMINI_MODEL_SMART=gemini-3.5-flash-lite` is set (chosen by the owner, 31 Dec 2026): a memo photo now takes about 6 seconds instead of about a minute on `gemini-3.6-flash`, and read the test memo correctly. Remove that variable to go back to the bigger model if handwritten memos are misread.
Set **one** of the two keys:
- [x] **Free: Google Gemini.** At https://aistudio.google.com sign in with a Google account → **Get API key** → **Create API key**. Render → `stocksathi-api` → Environment: set `GEMINI_API_KEY`.
  - Free-tier limits are per model and per day (check them in AI Studio → Rate limits); when they run out, AI answers 503 "free limit used up" until the next day (midnight US Pacific time).
  - On the free tier Google may use the prompts and answers (shop names, product and customer names in AI requests) to improve its products, and people may review them. A paid Gemini project or Claude does not use them that way. Decide whether that is acceptable for your shops.
  - Models default to `gemini-3.5-flash-lite` (chat, summaries) and `gemini-3.6-flash` (memo photos); change them with `GEMINI_MODEL_FAST` / `GEMINI_MODEL_SMART` if Google renames them.
- [ ] **Paid: Claude.** Create an API key at https://platform.claude.com (Settings → API keys) and add billing credit, then set `ANTHROPIC_API_KEY` on Render. (`AI_MODEL_FAST=claude-haiku-5-5` and `AI_MODEL_SMART=claude-sonnet-5-5` are already set.)
- With both keys set, Gemini is used; set `AI_PROVIDER=anthropic` to prefer Claude. `GET /api/ai/status` shows which one answers.
- Each business has a daily AI request limit (default 50, column `Business.aiDailyLimit`).
- Sonnet requests use Anthropic's server-side refusal fallback (`fallbacks: "default"`), so a declined request is retried on a fallback model automatically.
- Phase 3 adds `/api/ai/scan-invoice` (photo of a memo → draft purchase, uses the smart model) and AI column mapping for product imports. Imports also work without a key (heuristic mapping or a manual `mapping`).

## SMS gateway (Phase 3, optional)
Due reminders and SMS are logged but **not sent** by default (`SMS_PROVIDER=log`, free). To send real SMS, open an account with a Bangladeshi gateway (for example BulkSMSBD) and get a sender ID approved, then on Render set either:
- [ ] `SMS_PROVIDER=bulksmsbd`, `SMS_API_KEY=<key>`, `SMS_SENDER_ID=<approved sender id>`; or
- [ ] `SMS_PROVIDER=http`, `SMS_API_URL=<gateway URL with {to} and {message} placeholders>`, optional `SMS_API_KEY` (sent as Bearer token) for any other gateway.
- Automatic reminders run daily at 09:00 Bangladesh time through the GitHub Actions schedule (needs the `CRON_SECRET` repository secret above). Each business controls the interval with `dueReminderDays` in settings (0 turns it off).

## SaaS plans and super admin (Phase 4)
Every business starts on the FREE plan (limits in `GET /api/plans`). Plans are changed by a super admin through `/api/admin/*`; there is no online payment gateway yet, so collect payment (bKash, bank) yourself and then set the plan and its expiry.
- [ ] Render → `stocksathi-api` → Environment: set `SUPERADMIN_EMAILS` to your own login e-mail (comma separated for several). Until then nobody can use `/api/admin/*`.
- [ ] Optional: `UPGRADE_CONTACT` (e.g. a phone number or link) is shown to shops in `GET /api/plan`.

## Courier (Phase 4, optional)
Without credentials both couriers run in **mock mode** (no network, no charge), so the whole order → consignment → status flow can be used and tested.
- [ ] Each shop enters its own Steadfast (API key + secret key) or Pathao (client id/secret, username, password, store id) credentials with `PUT /api/couriers/:provider` (owner only); they come from the courier's merchant panel.
- [ ] For automatic status updates: `COURIER_WEBHOOK_SECRET` is already set on Render. Copy it from Render → Environment and, in the courier's merchant panel, set the webhook URL to `https://stocksathi-api.onrender.com/api/webhooks/courier/steadfast` (or `/pathao`) with that secret as the Bearer token. Without this, use `POST /api/shipments/:id/refresh`.
- The real Steadfast and Pathao adapters follow their public API documentation but could not be tested against the live couriers without accounts: test with one real parcel first.

## Customer chatbot: Messenger / WhatsApp (Phase 4, optional)
The website chat (`/api/public/chat/:key`) works now. For Facebook Messenger and WhatsApp you need a Meta app (free):
- [ ] Create an app at https://developers.facebook.com, add **Messenger** and/or **WhatsApp**.
- [ ] Webhook: callback URL and verify token come from `GET /api/chatbot/settings` (`urls.messengerWebhook` / `urls.whatsappWebhook`, `verifyToken`). Subscribe to `messages`.
- [ ] Save the Page access token (Messenger) or the WhatsApp token and phone number id with `PUT /api/chatbot/settings`. Without them the bot's replies are stored but not delivered.
- [ ] Recommended: set `META_APP_SECRET` (App settings → Basic → App secret) on Render so webhook signatures are verified.

## Phase 6: security, pharmacy, demo, developer tools
Nothing is required; all of it works on the free Render/Neon setup.
- [ ] **Do not change `JWT_SECRET` on Render** without first adding `SECRETS_KEY` with the old `JWT_SECRET` value: two-step login secrets and webhook signing secrets are encrypted with a key derived from it. (Changing it also logs everyone out.)
- The daily GitHub Actions schedule now also runs `demo-cleanup` and `webhooks` (needs the `CRON_SECRET` repository secret above). Without it, expired demos are still removed whenever someone opens a new demo, and webhook retries are sent while the server is awake.
- Render's free server sleeps after 15 minutes without traffic, so the first demo of the day can take ~1 minute while it wakes up.
- Demo shops are private to each visitor, on the PRO plan, and deleted after 24 hours. SMS, AI, API keys/webhooks, courier and chatbot setup, adding users, 2FA and password change are switched off in demos. Each network can open 5 demos per hour; at most 300 run at once.
- Prescription photos are stored in the database (max 1.5 MB each). Neon's free tier has 0.5 GB of storage; ask shops to send compressed photos.

## Sign in with Google
Done by the owner (1 Jan 2027): Google Cloud project "StockSathi", published consent screen, Web OAuth client with authorized JavaScript origin `https://stocksathi-web.onrender.com`; the public client ID is set on Render as `GOOGLE_CLIENT_ID` (backend) and `NEXT_PUBLIC_GOOGLE_CLIENT_ID` (frontend). No client secret is needed.
- [ ] If the frontend ever moves to another address (custom domain), add that origin in Google Cloud Console → APIs & Services → Credentials → the Web client → **Authorized JavaScript origins**, or the Google button will fail there.
- To turn Google sign-in off, remove `GOOGLE_CLIENT_ID` on Render: `GET /api/auth/config` then says `googleEnabled: false` and `POST /api/auth/google` answers 503.
