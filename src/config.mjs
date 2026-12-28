import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '..');

/**
 * Zero-dependency .env loader. Existing process.env values take precedence.
 */
export function loadDotEnv(envPath = path.join(ROOT_DIR, '.env')) {
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function toBool(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
}

function toNum(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function loadConfig() {
  loadDotEnv();
  return {
    tz: process.env.TZ || 'Asia/Jerusalem',
    pollIntervalMinutes: Math.max(1, toNum(process.env.POLL_INTERVAL_MINUTES, 10)),
    activeHoursOnly: toBool(process.env.ACTIVE_HOURS_ONLY, true),
    morningDigestTime: (process.env.MORNING_DIGEST_TIME || '09:30').trim(),
    cooldownHours: Math.max(0.25, toNum(process.env.COOLDOWN_HOURS, 6)),
    suppressAckedNotifications: toBool(process.env.SUPPRESS_ACKED_NOTIFICATIONS, true),
    suppressFailedQuantNotifications: toBool(process.env.SUPPRESS_FAILED_QUANT_NOTIFICATIONS, true),
    dryRun: toBool(process.env.DRY_RUN, false),

    github: {
      token: (process.env.GITHUB_TOKEN || '').trim(),
      repo: (process.env.GITHUB_REPO || 'avim2809/skills').trim(),
      branch: (process.env.GITHUB_BRANCH || 'main').trim(),
      portfolioPath: (process.env.GITHUB_PORTFOLIO_PATH || 'portfolio/portfolio_state.json').trim(),
    },
    portfolioLocalPath: (process.env.PORTFOLIO_LOCAL_PATH || '').trim(),

    aiTrading: {
      apiUrl: (process.env.AI_TRADING_API_URL || '').trim(),
      apiKey: (process.env.AI_TRADING_API_KEY || '').trim(),
      minPatternConfidence: toNum(process.env.AI_TRADING_MIN_PATTERN_CONFIDENCE, 0.70),
    },

    ibkrFlex: {
      token: (process.env.IBKR_FLEX_TOKEN || '').trim(),
      queryId: (process.env.IBKR_FLEX_QUERY_ID || '').trim(),
      refreshMinutes: Math.max(5, toNum(process.env.IBKR_FLEX_REFRESH_MINUTES, 60)),
      cachePath: path.join(ROOT_DIR, 'data', 'ibkr_flex_cache.json'),
    },

    aiBrief: {
      enabled: toBool(process.env.AI_BRIEF_ENABLED, true),
      times: (process.env.AI_BRIEF_TIMES || '10:30,16:50')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      onlyOnAction: toBool(process.env.AI_BRIEF_ONLY_ON_ACTION, false),
      onUrgent: toBool(process.env.AI_BRIEF_ON_URGENT, true),
      urgentCooldownMinutes: Math.max(5, toNum(process.env.AI_BRIEF_URGENT_COOLDOWN_MINUTES, 30)),
      autoScoreOptions: toBool(process.env.AUTO_SCORE_OPTIONS, true),
      provider: (process.env.AI_BRIEF_PROVIDER || '').trim(),
      model: (process.env.AI_BRIEF_MODEL || '').trim(),
      geminiApiKey: (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim(),
      openaiApiKey: (process.env.OPENAI_API_KEY || '').trim(),
      anthropicApiKey: (process.env.ANTHROPIC_API_KEY || '').trim(),
      groqApiKey: (process.env.GROQ_API_KEY || '').trim(),
      openrouterApiKey: (process.env.OPENROUTER_API_KEY || '').trim(),
      latestBriefPath: path.join(ROOT_DIR, 'data', 'latest_brief.json'),
    },

    telegram: {
      botToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
      chatId: (process.env.TELEGRAM_CHAT_ID || '').trim(),
    },
    discord: {
      webhookUrl: (process.env.DISCORD_WEBHOOK_URL || '').trim(),
    },
    slack: {
      webhookUrl: (process.env.SLACK_WEBHOOK_URL || '').trim(),
    },
    email: {
      host: (process.env.SMTP_HOST || '').trim(),
      port: toNum(process.env.SMTP_PORT, 465),
      secure: toBool(process.env.SMTP_SECURE, true),
      user: (process.env.SMTP_USER || '').trim(),
      pass: (process.env.SMTP_PASS || '').trim(),
      from: (process.env.EMAIL_FROM || process.env.SMTP_USER || '').trim(),
      to: (process.env.EMAIL_TO || '').trim(),
    },

    watchlistPath: path.join(ROOT_DIR, 'config', 'watchlist.json'),
    dataDir: path.join(ROOT_DIR, 'data'),
    portfolioCachePath: path.join(ROOT_DIR, 'data', 'portfolio_cache.json'),
    alertStatePath: path.join(ROOT_DIR, 'data', 'alert_state.json'),
    alertFeedPath: path.join(ROOT_DIR, 'data', 'alerts_feed.json'),

    api: {
      enabled: toBool(process.env.API_ENABLED, true),
      host: (process.env.API_HOST || '127.0.0.1').trim(),
      port: toNum(process.env.API_PORT, 8090),
      apiKey: (process.env.API_KEY || '').trim(),
    },
  };
}

export function loadWatchlist(watchlistPath) {
  return JSON.parse(fs.readFileSync(watchlistPath, 'utf8'));
}

export function getLocalParts(now = new Date(), tz = 'Asia/Jerusalem') {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const map = {};
  for (const part of fmt.formatToParts(now)) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const hour = map.hour === '24' ? 0 : Number(map.hour);
  const minute = Number(map.minute);
  return {
    weekday: map.weekday, // Mon..Sun
    dateStr: `${map.year}-${map.month}-${map.day}`,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
    timeStr: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

/**
 * Covers TASE (Mon-Fri 10:00-17:35, Fri 10:00-13:50) AND US (Mon-Fri 16:30-23:00)
 * with 15-minute buffers: Mon-Fri 09:45-23:15 Asia/Jerusalem.
 */
export function isMarketWindowActive(now = new Date(), tz = 'Asia/Jerusalem') {
  const p = getLocalParts(now, tz);
  if (p.weekday === 'Sat' || p.weekday === 'Sun') return false;
  return p.minutesOfDay >= 9 * 60 + 45 && p.minutesOfDay <= 23 * 60 + 15;
}
