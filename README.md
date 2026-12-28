# 24/5 VPS Market Monitor (5-Engine Radar)

Lightweight, zero-broker-credential **Linux VPS daemon** (~30 MB RAM) that continuously monitors your live portfolio, trailing stops, active **Options Level 3** spreads, watchlist pullbacks, macro/ETF regimes, FX/Gold setups, and upcoming earnings/expiry dates — sending instant alerts via **Telegram + Discord / Slack + Email (SMTP)**.

> **Strictly Alert & Research Only:** Never stores broker passwords, never stores OTPs, and never places orders. It auto-syncs `portfolio/portfolio_state.json` directly from your private GitHub repo (`avim2809/skills`).

---

## Quick Start on Your Linux VPS

### Option A — Docker Compose (Recommended)
```bash
scp -r market-monitor user@YOUR_VPS_IP:/opt/
ssh user@YOUR_VPS_IP
cd /opt/market-monitor
cp .env.example .env && chmod 600 .env && nano .env
docker compose up -d --build
docker compose exec market-monitor node src/index.mjs --test-notify
docker compose logs -f
```

### Option B — Ubuntu / Debian `systemd`
```bash
scp -r market-monitor user@YOUR_VPS_IP:~/
ssh user@YOUR_VPS_IP
cd ~/market-monitor
chmod +x deploy/install-ubuntu.sh && ./deploy/install-ubuntu.sh
```

---

## Setting Up the 3 Notification Channels

All configured channels fire **in parallel** — leave any unused channel blank.

1. **Telegram Bot (2 min, instant phone push):**
   - Message `@BotFather` → `/newbot` → copy `TELEGRAM_BOT_TOKEN`.
   - Send one message to your new bot, then open `https://api.telegram.org/bot<TOKEN>/getUpdates` to copy your `TELEGRAM_CHAT_ID`.
2. **Discord and/or Slack Webhook (1 min):**
   - **Discord:** Server Settings → Integrations → Webhooks → New Webhook → copy into `DISCORD_WEBHOOK_URL`.
   - **Slack:** Incoming Webhooks app → copy into `SLACK_WEBHOOK_URL`.
3. **Email SMTP (2 min):**
   - For Gmail: enable 2-Step Verification → create an **App Password** → set `SMTP_USER`, `SMTP_PASS`, and `EMAIL_TO` in `.env` (`smtp.gmail.com`, port `465`, `SMTP_SECURE=true`).

### GitHub Portfolio Auto-Sync (Read-Only)
Create a **fine-grained GitHub Personal Access Token** with ONLY **`Contents: Read`** on `avim2809/skills`, and set `GITHUB_TOKEN=` in `.env`. Every poll cycle automatically pulls the latest `portfolio_state.json` (and caches it in `data/portfolio_cache.json` for resilience).

### Optional Read-Only `ai-trading-system` Bridge (Same VPS, No Danelfin Needed)
If `avim2809/ai-trading-system` is running on the same VPS, leave your live checkout untouched and optionally set in `.env`:
```env
AI_TRADING_API_URL=http://127.0.0.1:8000
AI_TRADING_API_KEY=
AI_TRADING_MIN_PATTERN_CONFIDENCE=0.70
```
This strictly read-only bridge polls only `GET /api/patterns/history?limit=15` (new chart patterns in last 24h) and `GET /api/live/alerts` (forwarding `warning`/`critical` operational alerts to Telegram + Discord/Slack + Email).
- **Docker Note:** If running via Docker Compose on the same host, either use `network_mode: host` or point `AI_TRADING_API_URL` at `http://host.docker.internal:8000` (adding `extra_hosts: ["host.docker.internal:host-gateway"]`).

---

## Useful Commands
```bash
npm test                                    # Run unit tests
node src/index.mjs --test-notify            # Verify Telegram + Discord/Slack + Email
DRY_RUN=true node src/index.mjs --once --digest  # Live dry-run scan + morning digest
```

## Agent Alert API & Live Web Dashboard
When running in daemon mode, `market-monitor` serves a zero-dependency web dashboard and alert review API on **`http://127.0.0.1:8090`** (loopback-only by default; configurable via `API_ENABLED`, `API_HOST`, `API_PORT`, and optional `API_KEY`).

| Endpoint | Purpose |
| --- | --- |
| `GET /` | Live dark-mode web dashboard (SSE updates, filters, Ack, Scan Now, Copy Markdown) |
| `GET /api/health` | Service health, uptime, scan timestamps, alert counts by severity |
| `GET /api/summary` | Full structured agent summary (`?format=markdown` returns LLM-ready Markdown) |
| `GET /api/alerts` | Active alerts (`?severity=CRITICAL,WARNING`, `?engine=...`, `?unacked=true`, `?since=<ISO>`) |
| `GET /api/alerts/history` | Triggered/notified/resolved/acknowledged history (`?limit=50`, `?event=...`, `?severity=...`) |
| `GET /api/snapshot` | Latest position, option, and ETF snapshot + morning digest |
| `GET /api/digest` | Latest morning digest (`?format=text` for plain text) |
| `GET /api/brief` | Latest Cloud AI Decision Brief (`?format=text` for plain text) |
| `POST /api/brief` | Generate Cloud AI Decision Brief on demand (`{"notify":true\|false}`) |
| `GET /api/events` | Real-time Server-Sent Events (`connected`, `scan`, `alerts`, `ack`, `brief`) |
| `POST /api/alerts/ack` | Acknowledge alert(s): `{"key":"...","by":"agent","note":"..."}` or `{"all":true}` |
| `POST /api/alerts/unack` | Clear acknowledgement(s): `{"key":"..."}` or `{"all":true}` |
| `POST /api/scan` | Trigger an immediate scan (`{"notify":true|false}`; returns `409` if busy) |

```bash
curl -s http://127.0.0.1:8090/api/summary?format=markdown
curl -s "http://127.0.0.1:8090/api/alerts?unacked=true&severity=CRITICAL,WARNING"
curl -s -X POST http://127.0.0.1:8090/api/alerts/ack \
  -H 'Content-Type: application/json' -d '{"key":"pos:stop-near:TASE:ARPT","by":"agent","note":"Reviewed"}'
curl -s -X POST http://127.0.0.1:8090/api/scan \
  -H 'Content-Type: application/json' -d '{"notify":false}'
```

To view the dashboard from your local machine over SSH:
```bash
ssh -L 8090:127.0.0.1:8090 user@YOUR_VPS_IP
# Open http://127.0.0.1:8090 in your browser
```

## Editing Watchlists & Alert Rules
- Watchlist, ETF universe & FX pairs: `config/watchlist.json` (live-reloaded every poll — no restart needed!).
- Active positions, stops, `SLV` option bounds & calendar dates: synced automatically from `portfolio/portfolio_state.json` in `avim2809/skills`.
- Polling window: Mon–Fri `09:45–23:15 Asia/Jerusalem` (covers both TASE Mon–Fri and US sessions), plus a daily **Morning Digest** at `09:30`.
