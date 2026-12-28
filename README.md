# ADEZCLOUD — built by Arnold Adez
SMM services only: SMM boosting orders, KSh wallet with M-Pesa top-up (Daraja STK + manual Till), Earn Money, referrals, coupons, support and admin SMM settings. No bot deployment.

1. `npm install`
2. Copy `.env.example` to `.env` and fill it in (`MONGODB_URI` MongoDB Atlas, or `DATABASE_URL` Postgres fallback, `JWT_SECRET`).
3. `npm start`, open http://localhost:3000
4. Register with `ADMIN_EMAIL` (default adezx80@gmail.com) — that account is admin.
5. M-Pesa Daraja: set consumer key/secret, shortcode, passkey and sandbox/live in Admin Settings; callback is `https://YOUR_SITE/api/pay/daraja/callback`. Manual Till payment remains as fallback.
6. SMM provider: set API URL + key, provider currency (USD MrSMM / KES Delix) and profit markup in Admin → Site Settings → SMM Boosting API.
7. Health: `GET /api/health`, config: `GET /api/config`.

Hosting: set `MONGODB_URI` (MongoDB Atlas, database `adezcloud` or `MONGODB_DB`), else Postgres `DATABASE_URL`, else JSON file fallback.

## Boosting API
SMM panel API v2 style: POST form `key` + `action=services|add|status|balance`. Failed/canceled orders auto-refund KSh. Orders are stored in DB (`boostOrders`).
Endpoints: `GET /api/boosting/services`, `POST /api/boosting/order`, `GET /api/boosting/orders`, `POST /api/boosting/orders/:id/status`, admin `GET /api/admin/boosting/balance`.
Public API v1 (user API key): `GET /api/v1/balance`, `GET /api/v1/smm/services`, `POST /api/v1/smm/order`, `GET /api/v1/smm/orders`, `GET /api/v1/smm/status/:id`.
