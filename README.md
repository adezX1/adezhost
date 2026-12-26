# ADEZ HOST

Deploy websites, web apps and WhatsApp / Telegram / Discord bots straight from GitHub.
Priced in KES and paid with M-Pesa. By ADEZ Tech Nexus (Arnold Adez).

## Run it

```bash
npm install
npm start
```

Node 20+. Storage uses Postgres when `DATABASE_URL` is set (the `mh_docs` table is
created automatically); without it, the app falls back to local JSON storage.

## Deploy (Render)

- Build command: `npm install`
- Start command: `npm start`
- Environment:
  - `DATABASE_URL` — Internal Database URL of your Render Postgres
  - Remove any old `MONGODB_URI`
  - Set `BASE_URL` to the public URL of this service
  - Set `BASE_DOMAIN` only when the real ADEZ HOST domain is connected
    (project sites then live at `name.<BASE_DOMAIN>`)
- Clear build cache & deploy after changing environment variables.

Health check: `GET /api/health`
