import nodemailer from 'nodemailer';

const SEVERITY_EMOJI = {
  CRITICAL: '[CRITICAL]',
  WARNING: '[WARNING]',
  OPPORTUNITY: '[SETUP]',
  INFO: '[INFO]',
};

const DISCORD_COLORS = {
  CRITICAL: 0xe74c3c,
  WARNING: 0xf39c12,
  OPPORTUNITY: 0x2ecc71,
  INFO: 0x3498db,
};

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function chunkText(text, maxLen = 3800) {
  if (text.length <= maxLen) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > maxLen) {
    const cut = rest.lastIndexOf('\n', maxLen);
    const idx = cut > 0 ? cut : maxLen;
    chunks.push(rest.slice(0, idx));
    rest = rest.slice(idx).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function getConfiguredChannels(config) {
  const channels = [];
  if (config.telegram.botToken && config.telegram.chatId) channels.push('telegram');
  if (config.discord.webhookUrl) channels.push('discord');
  if (config.slack.webhookUrl) channels.push('slack');
  if (config.email.host && config.email.user && config.email.pass && config.email.to) channels.push('email');
  return channels;
}

async function sendTelegram(config, subject, text) {
  const url = `https://api.telegram.org/bot${config.telegram.botToken}/sendMessage`;
  const payload = `<b>${escapeHtml(subject)}</b>\n\n${escapeHtml(text)}`;
  for (const chunk of chunkText(payload, 3900)) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: config.telegram.chatId,
        text: chunk,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Telegram HTTP ${res.status}: ${body.slice(0, 200)}`);
    }
  }
}

async function sendDiscord(config, subject, text, severity = 'INFO') {
  const firstLine = String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean) || '';
  const content = `${subject}${firstLine ? ` — ${firstLine}` : ''}`.slice(0, 1900);
  const body = {
    content,
    embeds: [
      {
        title: subject.slice(0, 250),
        description: text.slice(0, 3900),
        color: DISCORD_COLORS[severity] ?? DISCORD_COLORS.INFO,
        timestamp: new Date().toISOString(),
        footer: { text: 'VPS Market Monitor (Alert & Research Only)' },
      },
    ],
  };
  const url = new URL(config.discord.webhookUrl);
  url.searchParams.set('wait', 'true');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Discord HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json().catch(() => null);
  if (data?.id) {
    console.log(`[discord] Delivered message ${data.id} to channel ${data.channel_id}`);
  }
}

async function sendSlack(config, subject, text) {
  const res = await fetch(config.slack.webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: `*${subject}*\n${text}` }),
    signal: AbortSignal.timeout(12000),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Slack HTTP ${res.status}: ${errText.slice(0, 200)}`);
  }
}

async function sendEmail(config, subject, text) {
  const transporter = nodemailer.createTransport({
    host: config.email.host,
    port: config.email.port,
    secure: config.email.secure,
    auth: {
      user: config.email.user,
      pass: config.email.pass,
    },
  });
  await transporter.sendMail({
    from: config.email.from,
    to: config.email.to,
    subject,
    text,
  });
}

export async function dispatchNotification(config, { subject, text, severity = 'INFO' }) {
  const channels = getConfiguredChannels(config);
  if (config.dryRun || channels.length === 0) {
    console.log(`\n========== ${config.dryRun ? 'DRY RUN' : 'NO CHANNELS'} | ${subject} ==========\n${text}\n`);
    return { delivered: [], failed: [], dryRun: true };
  }

  const tasks = [];
  if (channels.includes('telegram')) tasks.push(['telegram', sendTelegram(config, subject, text)]);
  if (channels.includes('discord')) tasks.push(['discord', sendDiscord(config, subject, text, severity)]);
  if (channels.includes('slack')) tasks.push(['slack', sendSlack(config, subject, text)]);
  if (channels.includes('email')) tasks.push(['email', sendEmail(config, subject, text)]);

  const results = await Promise.allSettled(tasks.map(([, p]) => p));
  const delivered = [];
  const failed = [];
  results.forEach((r, i) => {
    const ch = tasks[i][0];
    if (r.status === 'fulfilled') delivered.push(ch);
    else failed.push({ channel: ch, error: r.reason?.message || String(r.reason) });
  });
  return { delivered, failed, dryRun: false };
}

export function formatAlertsBatch(alerts) {
  const rank = { CRITICAL: 0, WARNING: 1, OPPORTUNITY: 2, INFO: 3 };
  const sorted = [...alerts].sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));
  const topSeverity = sorted[0]?.severity || 'INFO';
  const subject = `${SEVERITY_EMOJI[topSeverity]} Market Monitor: ${sorted.length} alert${sorted.length === 1 ? '' : 's'}`;
  const text = sorted
    .map((a) => `${SEVERITY_EMOJI[a.severity]} ${a.engine} — ${a.title}\n${a.body}`)
    .join('\n\n');
  return { subject, text, severity: topSeverity };
}
