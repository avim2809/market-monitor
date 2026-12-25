/**
 * Optional, strictly READ-ONLY loopback bridge to an existing avim2809/ai-trading-system
 * instance on the same VPS (no Danelfin required, zero edits to the live checkout).
 *
 * When AI_TRADING_API_URL is blank, fetchAiTradingBridgeAlerts() is a clean no-op ([]).
 */

function normalizeList(payload, candidateKeys) {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === 'object') {
    for (const k of candidateKeys) {
      if (Array.isArray(payload[k])) return payload[k];
    }
  }
  return [];
}

function parseTimestampMs(raw) {
  if (!raw) return null;
  if (typeof raw === 'number') return raw > 1e12 ? raw : raw * 1000;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Pure mapper converting raw /api/patterns/history & /api/live/alerts payloads
 * into standardized market-monitor alerts (exported for unit testing).
 */
export function mapAiTradingAlerts({
  patternsPayload = null,
  liveAlertsPayload = null,
  minPatternConfidence = 0.70,
  maxAgeHours = 24,
  nowMs = Date.now(),
}) {
  const out = [];
  const cutoffMs = nowMs - maxAgeHours * 3600 * 1000;

  // 1. PatternScanner matches (/api/patterns/history)
  const patterns = normalizeList(patternsPayload, ['items', 'records', 'patterns', 'history', 'results']);
  for (const p of patterns) {
    if (!p || typeof p !== 'object') continue;
    const symbol = String(p.symbol || p.ticker || '').trim().toUpperCase();
    const pattern = String(p.pattern || p.pattern_name || p.name || '').trim();
    if (!symbol || !pattern) continue;

    const rawConf = p.confidence ?? p.score ?? p.probability ?? p.ml_probability;
    const conf = rawConf != null && Number.isFinite(Number(rawConf))
      ? (Number(rawConf) > 1 ? Number(rawConf) / 100 : Number(rawConf))
      : null;
    if (conf != null && conf < minPatternConfidence) continue;

    const tsMs = parseTimestampMs(p.detected_at ?? p.scan_date ?? p.created_at ?? p.date ?? p.timestamp);
    if (tsMs != null && tsMs < cutoffMs) continue;

    const direction = String(p.direction || p.bias || p.signal || 'neutral').toUpperCase();
    const dateKey = String(p.detected_at || p.scan_date || p.date || '').slice(0, 10) || 'recent';
    const confText = conf != null ? ` | Conf ${(conf * 100).toFixed(0)}%` : '';

    out.push({
      key: `aitrading:pattern:${symbol}:${pattern.toLowerCase().replace(/\s+/g, '_')}:${dateKey}`,
      severity: 'OPPORTUNITY',
      engine: 'ai-trading-system Patterns',
      title: `PATTERN (${direction}): ${symbol} — ${pattern}`,
      body: `Detected by PatternScanner${confText}${p.target ? ` | Target ${p.target}` : ''}${p.stop ? ` | Stop ${p.stop}` : ''}. Run Rule #7 Pro Research in Antigravity before staging.`,
    });
  }

  // 2. Operational live alerts (/api/live/alerts)
  const liveAlerts = normalizeList(liveAlertsPayload, ['alerts', 'items', 'records']);
  for (const a of liveAlerts) {
    if (!a || typeof a !== 'object') continue;
    const rawSev = String(a.severity || a.level || 'info').toLowerCase();
    if (rawSev !== 'warning' && rawSev !== 'critical' && rawSev !== 'error') continue;

    const tsMs = parseTimestampMs(a.timestamp ?? a.created_at ?? a.time);
    if (tsMs != null && tsMs < cutoffMs) continue;

    const sev = rawSev === 'critical' || rawSev === 'error' ? 'CRITICAL' : 'WARNING';
    const msg = String(a.message || a.title || a.detail || 'Operational alert').trim();
    const id = String(a.id || a.code || msg.slice(0, 32));

    out.push({
      key: `aitrading:live:${sev}:${id.toLowerCase().replace(/[^a-z0-9_-]+/g, '_')}`,
      severity: sev,
      engine: 'ai-trading-system Live',
      title: String(a.title || a.category || `Live ${sev} alert`),
      body: msg,
    });
  }

  return out;
}

async function fetchJsonSafe(url, headers) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    return { ok: true, data: await res.json() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function fetchAiTradingBridgeAlerts(config, nowMs = Date.now()) {
  const baseUrl = (config?.aiTrading?.apiUrl || '').trim().replace(/\/+$/, '');
  if (!baseUrl) return { alerts: [], enabled: false, errors: [] };

  const headers = { Accept: 'application/json', 'User-Agent': 'market-monitor/1.0' };
  const apiKey = (config.aiTrading.apiKey || '').trim();
  if (apiKey) {
    headers['X-API-Key'] = apiKey;
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const [patternsRes, liveAlertsRes] = await Promise.all([
    fetchJsonSafe(`${baseUrl}/api/patterns/history?limit=15`, headers),
    fetchJsonSafe(`${baseUrl}/api/live/alerts`, headers),
  ]);

  const errors = [];
  if (!patternsRes.ok) errors.push(`patterns/history (${patternsRes.error})`);
  if (!liveAlertsRes.ok) errors.push(`live/alerts (${liveAlertsRes.error})`);

  const alerts = mapAiTradingAlerts({
    patternsPayload: patternsRes.ok ? patternsRes.data : null,
    liveAlertsPayload: liveAlertsRes.ok ? liveAlertsRes.data : null,
    minPatternConfidence: config.aiTrading.minPatternConfidence ?? 0.70,
    maxAgeHours: 24,
    nowMs,
  });

  return { alerts, enabled: true, errors };
}
