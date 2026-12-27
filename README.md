# ADEZ BOT HUB — built by Arnold Adez
WhatsApp bot hosting. Deploys run on the existing ADEZ HOST engine (`engine.js` + `db.js` + `sandbox.js`): git clone, install, run as isolated child process, live logs, start/stop/restart/redeploy/delete, env vars.

1. `npm install`
2. Copy `.env.example` to `.env` and fill it in (`DATABASE_URL` Postgres, `JWT_SECRET`).
3. `npm start`, open http://localhost:3000
4. Register with `ADMIN_EMAIL` (default adezx80@gmail.com) — that account is admin.
5. Paystack webhook: `https://YOUR_SITE/api/pay/webhook` (needs `PAYSTACK_SECRET` for wallet top-up).
6. Admin → add a bot template (GitHub repo, picture URL, cost, pair link, install/start commands). Users pick it, fill env values (SESSION_ID etc.), choose runtime plan, coins are charged and the bot deploys on the engine. First-deploy failure refunds coins automatically.
7. My Bots: real engine status, start/stop/restart/redeploy/delete, logs, env edit. Recovery: template + old app name + Session ID redeploys on the engine keeping app name/remaining days.
8. Health: `GET /api/health` (shows `engine: true`), config: `GET /api/config`.

Hosting: Render (Postgres `DATABASE_URL`, disk work dir; free disk is wiped on restart so bots rebuild from GitHub on boot) or Pxxl (JSON file fallback for hub + engine data in `DATA_DIR`; set `DATA_DIR` to a persistent volume if available, otherwise data/bots reset on redeploy). Long-running Node host required.
