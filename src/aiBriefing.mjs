import fs from 'node:fs';
import path from 'node:path';
import { getLocalParts } from './config.mjs';

const DEFAULT_MODELS = {
  gemini: 'gemini-flash-latest',
  groq: 'llama-3.3-70b-versatile',
  openrouter: 'openrouter/auto',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-haiku-latest',
};

const PROVIDER_ORDER = ['gemini', 'groq', 'openrouter', 'openai', 'anthropic'];

const SYSTEM_PROMPT = [
  'You are an institutional multi-broker trading triage assistant (strictly READ-ONLY — never auto-execute orders).',
  'Start your VERY FIRST LINE with EXACTLY one of:',
  '- NO ACTION NEEDED',
  '- ACTION READY — REVIEW & SUBMIT',
  'Use "ACTION READY — REVIEW & SUBMIT" if any CRITICAL alert is active OR an immediate manual broker exit/cancel/order is required now; otherwise use "NO ACTION NEEDED".',
  '',
  'Hard Rules:',
  '1. Zero margin borrowing (IBKR Cash >= $0.00 always). Ignore Margin Buying Power.',
  '2. Verified IBKR options fee is $8.00 round-trip ($2/leg x 2 legs x 2 sides). Credit spreads require >= $0.75 credit & >= 30% width.',
  '3. Mandatory options early close at DTE 21 OR immediately if any ITM short leg drops below $0.10 extrinsic value. Never leg out.',
  '4. BEFORE closing an option spread manually, ALWAYS explicitly warn to cancel any resting GTC Take-Profit order (e.g. ID 709593161) FIRST!',
  '5. Never recommend blindly buying a single stock or ETF from alerts alone — explicitly note Rule #7 (10-page Pro Research / analyze_spread.mjs) is required before staging.',
  '6. Keep output ultra-concise (5-8 bullets max) with clear prioritized sections: URGENT EXITS / RISK -> ACTIONABLE WATCH -> HOLD/CASH STATUS.',
  '7. Never mention broker account IDs or API keys.',
].join('\n');

export function detectLlmProviders(config) {
  const ai = config?.aiBrief || {};
  const forced = String(ai.provider || '').trim().toLowerCase();
  const customModel = (ai.model || '').trim();
  const keys = {
    gemini: (ai.geminiApiKey || '').trim(),
    groq: (ai.groqApiKey || '').trim(),
    openrouter: (ai.openrouterApiKey || '').trim(),
    openai: (ai.openaiApiKey || '').trim(),
    anthropic: (ai.anthropicApiKey || '').trim(),
  };

  const order = forced && keys[forced]
    ? [forced, ...PROVIDER_ORDER.filter((name) => name !== forced)]
    : PROVIDER_ORDER;

  const configured = [];
  for (const name of order) {
    if (!keys[name]) continue;
    configured.push({
      provider: name,
      apiKey: keys[name],
      model: configured.length === 0 && customModel ? customModel : DEFAULT_MODELS[name],
    });
  }
  return configured;
}

export function detectLlmProvider(config) {
  return detectLlmProviders(config)[0] || { provider: null, apiKey: '', model: null };
}

export function isActionRequiredBrief(text) {
  const firstLine = String(text || '').trim().split(/\r?\n/)[0] || '';
  return firstLine.toUpperCase().includes('ACTION READY');
}

/**
 * Returns the due HH:MM slot string (e.g. "10:30" or "16:50") if a Mon-Fri scheduled brief
 * is due now and hasn't been sent yet today; otherwise null.
 */
export function shouldRunBriefSlot(config, alertState, now = new Date()) {
  if (!config?.aiBrief?.enabled) return null;
  const local = getLocalParts(now, config.tz);
  if (local.weekday === 'Sat' || local.weekday === 'Sun') return null;
  const sentToday = new Set(alertState?.sentBriefSlots?.[local.dateStr] || []);
  const times = Array.isArray(config.aiBrief.times) ? config.aiBrief.times : [];

  for (const t of times) {
    const [hh, mm] = String(t).split(':').map(Number);
    if (!Number.isFinite(hh) || !Number.isFinite(mm)) continue;
    const slotMinutes = hh * 60 + mm;
    const slotKey = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    if (!sentToday.has(slotKey) && local.minutesOfDay >= slotMinutes && local.minutesOfDay <= slotMinutes + 60) {
      return { dateStr: local.dateStr, slotKey };
    }
  }
  return null;
}

export function markBriefSlotSent(alertState, dateStr, slotKey) {
  alertState.sentBriefSlots = alertState.sentBriefSlots && typeof alertState.sentBriefSlots === 'object'
    ? alertState.sentBriefSlots
    : {};
  const list = new Set(alertState.sentBriefSlots[dateStr] || []);
  list.add(slotKey);
  alertState.sentBriefSlots[dateStr] = [...list];

  // Prune entries older than ~14 days to keep alert_state.json tidy
  const dates = Object.keys(alertState.sentBriefSlots).sort();
  while (dates.length > 14) {
    delete alertState.sentBriefSlots[dates.shift()];
  }
}

export function buildBriefingPrompt({ snapshot, alerts, portfolioState, ibkrFlex }) {
  const cash = portfolioState?.cash_snapshots || {};
  const ibkrCash = cash.ibkr_usd_excess_liquidity?.cash_net ?? cash.ibkr_usd_excess_liquidity?.settled_cash ?? null;
  const psagotCash = cash.psagot_ils_cash?.amount ?? null;
  const psagotParked = cash.psagot_ils_cash?.parked_money_market_5139324_ils ?? null;

  const lines = [
    `Date: ${snapshot?.todayStr || 'today'} | IBKR Flex Sync: ${ibkrFlex?.syncedAt ? `OK (${ibkrFlex.fromCache ? 'cache' : 'live'})` : 'off'}`,
    `Cash Summary: IBKR $${ibkrCash ?? '?'} | Psagot ILS ${psagotCash ?? '?'} (+ parked 5139324: ${psagotParked ?? 0} ILS) | Colmex Pro $${cash.colmex_pro_usd_eq?.balance_usd ?? '?'} | Colmex Israel $${cash.colmex_usd_cfd?.balance_usd ?? '?'}`,
    '',
    'OPEN POSITIONS:',
    ...(snapshot?.positionSummaries || []).map((p) => `- ${p.ticker} [${p.broker.toUpperCase()}]: ${p.price} ${p.currency} (${p.dayChangePct?.toFixed(2)}%) | Stop ${p.stop ?? '?'} (${p.cushionPct?.toFixed(1) ?? '?'}% cushion) | RSI ${p.rsi14?.toFixed(1) ?? '?'}`),
    '',
    'ACTIVE OPTIONS SPREADS:',
    ...(snapshot?.optionSummaries || []).map((o) => `- ${o.ticker} ${o.expiry} (DTE ${o.dte} | Close by ${o.mandatoryEarlyClose}): spot $${o.price ?? '?'} | Invalid $${o.stopSpot ?? '?'} | TP ${o.tpOrder ?? o.tpSpot ?? '?'}`),
    '',
    `ACTIVE ALERTS (${(alerts || []).length}):`,
    ...(alerts || []).map((a) => `- [${a.severity}] ${a.engine} — ${a.title}: ${a.body}`),
    '',
    'Write the prioritized Decision Brief now.',
  ];
  return lines.join('\n');
}

export function buildDeterministicFallbackBrief({ snapshot, alerts, portfolioState, now = new Date() }) {
  const crit = (alerts || []).filter((a) => a.severity === 'CRITICAL');
  const warn = (alerts || []).filter((a) => a.severity === 'WARNING');
  const opps = (alerts || []).filter((a) => a.severity === 'OPPORTUNITY');
  const actionRequired = crit.length > 0 || warn.length > 0;

  const lines = [
    actionRequired ? 'ACTION READY — REVIEW & SUBMIT' : 'NO ACTION NEEDED',
    `Mode: Deterministic Summary (${snapshot?.todayStr || now.toISOString().slice(0, 10)}) — set GEMINI_API_KEY/OPENAI_API_KEY for full AI synthesis.`,
    '',
  ];

  if (crit.length || warn.length) {
    lines.push('URGENT / RISK:');
    for (const a of [...crit, ...warn]) {
      lines.push(`- [${a.severity}] ${a.title} — ${a.body}`);
    }
  }
  if (opps.length) {
    lines.push('', 'OPPORTUNITIES (verify Rule #7 Pro Research / analyze_spread.mjs before staging):');
    for (const a of opps.slice(0, 5)) {
      lines.push(`- ${a.title}`);
    }
  }
  if (!crit.length && !warn.length && !opps.length) {
    lines.push('All stops, options spreads, and calendar checks are quiet. Stay patient in cash.');
  }

  const ibkrCash = portfolioState?.cash_snapshots?.ibkr_usd_excess_liquidity?.cash_net
    ?? portfolioState?.cash_snapshots?.ibkr_usd_excess_liquidity?.settled_cash;
  lines.push('', `Positions tracked: ${(snapshot?.positionSummaries || []).length} equities, ${(snapshot?.optionSummaries || []).length} option spreads | IBKR Cash: $${ibkrCash ?? '?'}`);
  return lines.join('\n');
}

function parseModelVersion(name) {
  const m = String(name).match(/gemini-(\d+(?:\.\d+)?)/i);
  return m ? Number(m[1]) : 0;
}

async function discoverGeminiFlashModel(apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) return null;
  const data = await res.json();
  const candidates = (data?.models || [])
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, ''))
    .filter((id) => /gemini.*flash/i.test(id) && !/(image|audio|tts|vision|embedding|live|exp)/i.test(id));

  if (!candidates.length) return null;

  const stable = candidates.filter((id) => !/(lite|preview)/i.test(id));
  const pool = stable.length ? stable : candidates;
  pool.sort((a, b) => {
    const vDiff = parseModelVersion(b) - parseModelVersion(a);
    if (vDiff !== 0) return vDiff;
    const aLatest = /latest/i.test(a) ? 1 : 0;
    const bLatest = /latest/i.test(b) ? 1 : 0;
    if (bLatest !== aLatest) return bLatest - aLatest;
    return a.localeCompare(b);
  });
  return pool[0] || null;
}

async function callGeminiOnce(apiKey, model, userPrompt) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
      generationConfig: { temperature: 0.2, maxOutputTokens: 8192 },
    }),
    signal: AbortSignal.timeout(25000),
  });
}

async function callLlm(providerCfg, userPrompt) {
  const { provider, apiKey, model } = providerCfg;

  if (provider === 'gemini') {
    let activeModel = model;
    let res = await callGeminiOnce(apiKey, activeModel, userPrompt);
    if (res.status === 404) {
      const discovered = await discoverGeminiFlashModel(apiKey);
      if (discovered && discovered !== activeModel) {
        activeModel = discovered;
        res = await callGeminiOnce(apiKey, activeModel, userPrompt);
      }
    }
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`);
    const data = await res.json();
    const candidate = data?.candidates?.[0];
    if (candidate?.finishReason === 'MAX_TOKENS') {
      throw new Error('Gemini output truncated (MAX_TOKENS)');
    }
    const text = (candidate?.content?.parts || [])
      .filter((p) => !p.thought)
      .map((p) => p.text || '')
      .join('')
      .trim();
    if (!text) throw new Error('Gemini returned empty text');
    return { text, model: activeModel };
  }

  if (provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1200,
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: userPrompt }],
      }),
      signal: AbortSignal.timeout(25000),
    });
    if (!res.ok) throw new Error(`Anthropic HTTP ${res.status}`);
    const data = await res.json();
    const text = (data?.content || []).map((c) => c.text || '').join('').trim();
    if (!text) throw new Error('Anthropic returned empty text');
    return { text, model };
  }

  // OpenAI, Groq & OpenRouter (OpenAI-compatible chat completions)
  let endpoint = 'https://api.openai.com/v1/chat/completions';
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  };
  if (provider === 'groq') {
    endpoint = 'https://api.groq.com/openai/v1/chat/completions';
  } else if (provider === 'openrouter') {
    endpoint = 'https://openrouter.ai/api/v1/chat/completions';
    headers['HTTP-Referer'] = 'https://github.com/avim2809/market-monitor';
    headers['X-Title'] = 'Market Monitor Decision Brief';
  }
  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: 1200,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error(`${provider} HTTP ${res.status}`);
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error(`${provider} returned empty text`);
  return { text, model };
}

export function loadLatestBrief(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function saveLatestBrief(filePath, brief) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(brief, null, 2), 'utf8');
}

export async function generateDecisionBrief({ config, snapshot, alerts, portfolioState, ibkrFlex = null, slot = 'manual', now = new Date(), callLlmFn = callLlm }) {
  const candidates = detectLlmProviders(config);
  const prompt = buildBriefingPrompt({ snapshot, alerts, portfolioState, ibkrFlex });

  let text = null;
  let usedProvider = 'deterministic';
  let usedModel = 'fallback';
  let error = null;
  let fallbackNotes = null;
  const errors = [];

  for (const candidate of candidates) {
    try {
      const result = await callLlmFn(candidate, prompt);
      if (typeof result === 'string') {
        text = result;
        usedModel = candidate.model;
      } else {
        text = result?.text || '';
        usedModel = result?.model || candidate.model;
      }
      if (!text) throw new Error(`${candidate.provider} returned empty text`);
      usedProvider = candidate.provider;
      error = null;
      fallbackNotes = errors.length ? errors.join(' | ') : null;
      break;
    } catch (err) {
      errors.push(`${candidate.provider}(${candidate.model}): ${err.message}`);
    }
  }

  if (!text) {
    error = errors.join(' | ') || null;
    text = buildDeterministicFallbackBrief({ snapshot, alerts, portfolioState, now });
  }

  return {
    generatedAt: now.toISOString(),
    dateStr: snapshot?.todayStr || getLocalParts(now, config?.tz || 'Asia/Jerusalem').dateStr,
    slot,
    provider: usedProvider,
    model: usedModel,
    actionRequired: isActionRequiredBrief(text),
    error,
    fallbackNotes,
    text,
  };
}
