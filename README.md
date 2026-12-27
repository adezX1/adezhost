# ADEZ HOST — WhatsApp Bot Deploy Only

By ADEZ Tech Nexus (Arnold Adez). Pick a WhatsApp bot template, paste your
SESSION_ID, configure owner/prefix/mode, deploy, and keep the bot online 24/7.

- Live: https://adezhost.indevs.in
- Pair site (get SESSION_ID): https://www.adezxmd.nx.kg
- Runtime: 35 days KSh 70 · 2 months KSh 140 · 3 months KSh 210 ·
  6 months KSh 420 · 1 year KSh 840. Free trial first.
- Plans: Free 1 bot/256MB · Starter 3/512MB · Pro 10/1GB · Business 25/2GB.
- Tools: Overview, My Bots, Deploy New Bot, Bot Templates, Recovery,
  Referral, Billing/Top Up, Support, Account Settings.
- First registered account becomes Super Admin (closes after that).
  Super Admin manages users, bots, templates, plans, payments,
  subscriptions, settings and announcements.

## Run on Render (current)
Web service, Node, build `npm install`, start `npm start`,
health check `/api/health`, free Postgres via `DATABASE_URL`.
Env: `JWT_SECRET`, `DATABASE_URL`, `BASE_URL`, `BASE_DOMAIN`,
`REQUIRE_EMAIL_VERIFY=0`, `SIGNUP_OPEN=1`. Optional: Paystack, Brevo,
GitHub OAuth, Turnstile keys.

## Run on a VPS (Docker)
```bash
cp .env.example .env   # set JWT_SECRET and BASE_URL at minimum
docker compose up -d --build
```
Then reverse-proxy your domain to port 3000 (Caddy/Nginx) with HTTPS.
For wildcard bot subdomains point `*.your-domain` DNS at the VPS and set
`BASE_DOMAIN=your-domain`.

## Run without Docker
Node 22+, `npm install`, set env vars, `npm start`.
Use Postgres (`DATABASE_URL`) in production; without it a local JSON
file is used (not persistent on ephemeral hosts).

## Honest limitations
Bots run as isolated child processes/directories on one host — not
per-bot Docker containers. No Redis/Prisma, no ZIP template upload,
no per-bot terminal/file manager/CPU-RAM graphs yet.
