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

## Editing Watchlists & Alert Rules
- Watchlist, ETF universe & FX pairs: `config/watchlist.json` (live-reloaded every poll — no restart needed!).
- Active positions, stops, `SLV` option bounds & calendar dates: synced automatically from `portfolio/portfolio_state.json` in `avim2809/skills`.
- Polling window: Mon–Fri `09:45–23:15 Asia/Jerusalem` (covers both TASE Mon–Fri and US sessions), plus a daily **Morning Digest** at `09:30`.
