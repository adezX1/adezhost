# ADEZ BOT HUB — built by Arnold Adez
Node + Express + Postgres + Paystack. Replaced the previous ADEZ HOST in adezX1/adezhost (2026-12-27).

1. `npm install`
2. Copy `.env.example` to `.env` and fill it in (`DATABASE_URL` Postgres, `JWT_SECRET`).
3. `npm start`, open http://localhost:3000
4. Register with `ADMIN_EMAIL` (default adezx80@gmail.com) — that account is admin.
5. Paystack webhook: `https://YOUR_SITE/api/pay/webhook` (needs `PAYSTACK_SECRET`).
6. Admin → add a bot (GitHub repo, picture URL, cost, pair link). Users pick it, hub reads env keys from repo `app.json` / `.env.example`, they fill values, deploy via Heroku (needs `HEROKU_API_KEY`; without it deploy refunds coins with an honest error).
7. Health: `GET /api/health`, config: `GET /api/config` (KES, coin price default 10).

Hosting: Render/Railway/VPS long-running Node. Data in Postgres table `adez_bot_hub_store` (JSONB).

Pxxl: deploy adezX1/adezhost, start `npm start`, env `JWT_SECRET`, `BASE_URL=https://adezhost.nx.kg`, optional `DATABASE_URL` (Postgres) — without it uses JSON file `data.json` (set `DATA_DIR` to a persistent volume if available). Domain: adezhost.nx.kg.
