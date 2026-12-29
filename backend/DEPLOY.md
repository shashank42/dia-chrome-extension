# Dia backend — deploy runbook

Slim FastAPI backend that powers the paid Dia extension: email login, Paddle
billing, OpenRouter-proxied chat (key server-side), free-tier gating, and
token/spend accounting. Runs on the shared Azure VM (`98.70.32.0`) behind the
existing naturaldevs.com nginx, exposed at `https://www.naturaldevs.com/dia-api`.

## Layout
- `main.py` — app + routes wiring + CORS
- `auth.py` — email-code login, JWT, `/auth/me`
- `paddle.py` — webhook **with HMAC signature verification** + subscription sync
- `llm.py` — `/api/chat` streaming proxy (OpenRouter), gating + metering
- `usage.py` — plan resolution, free-tier counter, spend ledger
- `pricing.py` — per-model USD rates
- `database.py` — SQLite schema (users, auth_codes, subscriptions, usage_daily, free_usage, llm_usage)
- `emailer.py` — Resend verification email
- `deploy/` — deploy scripts + nginx + secrets

## Endpoints (public base `https://www.naturaldevs.com/dia-api`)
| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | liveness |
| GET | `/api/config` | public Paddle token/price + free limit |
| POST | `/auth/send-code` | email a 6-digit code |
| POST | `/auth/verify` | verify code → JWT |
| GET | `/auth/me` | account state (plan, free usage) |
| POST | `/api/chat` | streaming chat (SSE); `402` when free tier exhausted |
| POST | `/webhooks/paddle` | subscription lifecycle (signature-verified) |

## First-time deploy (run in order)
1. **Secrets** — `deploy/secrets.env` is already filled (gitignored). It still
   needs `PADDLE_WEBHOOK_SECRET` (see step 4).
2. **Backend** — `cd backend/deploy && ./deploy-backend.sh`
   - rsyncs source, writes `.env`, creates venv, installs deps, starts the
     `dia-backend` systemd service on `127.0.0.1:4130`, health-checks it.
3. **nginx proxy** — `./install-nginx-dia.sh`
   - inserts the `/dia-api/` location (backup + `nginx -t` + auto-rollback).
   - verify: `curl https://www.naturaldevs.com/dia-api/health`
4. **Paddle webhook** — in the Paddle dashboard create a Notification
   destination → URL `https://www.naturaldevs.com/dia-api/webhooks/paddle`,
   subscribe to `subscription.*`, `transaction.completed`, `adjustment.created` and
   `adjustment.updated`. (The Paddle account sells other products too: events that
   name none of Dia's `PADDLE_PRODUCT_ID` / `PADDLE_PRICE_ID` are ignored.) Copy its **signing
   secret** into `deploy/secrets.env` as `PADDLE_WEBHOOK_SECRET=` and re-run
   `./deploy-backend.sh`. **The webhook is fail-closed**: until the secret is
   set it rejects every event with `503`, so no subscriptions are recorded and
   billing won't function — set it before launch.
5. **Landing page** — `./deploy-landing.sh` → publishes
   `https://www.naturaldevs.com/dia-reader/`.

## Notes / TODO
- **Email sender**: `AUTH_FROM_EMAIL=Dia <noreply@superlei.app>` reuses the
  already Resend-verified `superlei.app` domain so login emails deliver today.
  To send from naturaldevs.com, verify that domain in Resend first.
- **Paddle approved domain**: submit `naturaldevs.com` (domain only — no
  `https://`, no `www`, no path). Paddle treats `www` as the same domain, so
  this covers the `www.naturaldevs.com` checkout; a separate `www` entry is not
  accepted. Only genuinely different subdomains (e.g. `app.naturaldevs.com`)
  need separate approval. The root homepage links to `/dia-reader/` so the
  reviewer can find the product.
- **Chrome Web Store URL**: the landing page's "Add to Chrome" links point at a
  placeholder (`CHROME_STORE_URL` in `landing/dia-reader/index.html`) — update
  once the listing is published.
- **Extension API base** is hardcoded in `api.js` as
  `https://www.naturaldevs.com/dia-api`. Keep in sync with the nginx location.

## Local test
```
cd backend && python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
uvicorn main:app --port 4130     # reads backend/.env if present
curl localhost:4130/health
```
