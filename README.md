# ADEZCLOUD — built by Arnold Adez
WhatsApp bot hosting. Deploys run on the existing ADEZ HOST engine (`engine.js` + `db.js` + `sandbox.js`): git clone, install, run as isolated child process, live logs, start/stop/restart/redeploy/delete, env vars.

1. `npm install`
2. Copy `.env.example` to `.env` and fill it in (`MONGODB_URI` MongoDB Atlas, or `DATABASE_URL` Postgres fallback, `JWT_SECRET`).
3. `npm start`, open http://localhost:3000
4. Register with `ADMIN_EMAIL` (default adezx80@gmail.com) — that account is admin.
5. M-Pesa Daraja: set consumer key/secret, shortcode, passkey and sandbox/live in Admin Settings; callback is `https://YOUR_SITE/api/pay/daraja/callback`. Manual Till payment remains as fallback.
6. Admin → add a bot template (GitHub repo, picture URL, cost, pair link, install/start commands). Users pick it, fill env values (SESSION_ID etc.), choose runtime plan, KShs are charged and the bot deploys on the engine. First-deploy failure refunds KShs automatically.
7. My Bots: real engine status, start/stop/restart/redeploy/delete, logs, env edit. Recovery: template + old app name + Session ID redeploys on the engine keeping app name/remaining days.
8. Health: `GET /api/health` (shows `engine: true`), config: `GET /api/config`.

Hosting: set `MONGODB_URI` (MongoDB Atlas, database `adezcloud` or `MONGODB_DB`) for hub + engine data — existing Postgres/JSON collections migrate into Mongo on first boot (missing docs only, never overwriting). Without it, Postgres `DATABASE_URL` is used, then JSON file. Render (disk work dir; free disk is wiped on restart so bots rebuild from GitHub on boot) or Pxxl (JSON file fallback for hub + engine data in `DATA_DIR`; set `DATA_DIR` to a persistent volume if available, otherwise data/bots reset on redeploy). Long-running Node host required.

## GitHub / Google sign-in
Create a GitHub OAuth App (Settings → Developer settings → OAuth Apps):
- Homepage URL: `https://adezhost.indevs.in`
- Authorization callback URL: `https://adezhost.indevs.in/api/auth/github/callback`
Set `GITHUB_CLIENT_ID` + `GITHUB_CLIENT_SECRET` in host env (Render/Pxxl), never in repo.
For adezhost.ryzn.pro add a second OAuth app with callback `https://adezhost.ryzn.pro/api/auth/github/callback` (GitHub allows one callback per app).
Google: OAuth client with redirect `https://adezhost.indevs.in/api/auth/google/callback`, set `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET`.
Without keys, buttons show an honest "not configured" message; email/password still works.

## Boosting API
Set `BOOSTING_API_URL` + `BOOSTING_API_KEY` in host env only (never repo/chat). SMM panel API v2 style: POST form `key` + `action=services|add|status|balance`.
KShs charged = `ceil(rate * quantity/1000 * BOOSTING_MARKUP * BOOSTING_KSh_RATE)` (markup default 1.5, KSh rate default 1 — set KSh rate to convert provider currency to KShs). Failed/canceled orders auto-refund KShs. Orders are stored in DB (`boostOrders`).
Endpoints: `GET /api/boosting/services`, `POST /api/boosting/order`, `GET /api/boosting/orders`, `POST /api/boosting/orders/:id/status`, admin `GET /api/admin/boosting/balance`.
Panels/Web Hosting are not offered.
