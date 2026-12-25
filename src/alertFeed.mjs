import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const SEVERITY_RANK = {
  CRITICAL: 0,
  WARNING: 1,
  OPPORTUNITY: 2,
  INFO: 3,
};

const MAX_HISTORY_EVENTS = 500;

export function createEmptyFeed() {
  return {
    version: 1,
    updatedAt: null,
    lastScan: null,
    activeAlerts: [],
    history: [],
    acknowledgements: {},
    snapshot: null,
    latestDigest: null,
  };
}

export function loadAlertFeed(feedPath) {
  if (!fs.existsSync(feedPath)) {
    return createEmptyFeed();
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(feedPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return createEmptyFeed();
    return {
      version: 1,
      updatedAt: parsed.updatedAt || null,
      lastScan: parsed.lastScan || null,
      activeAlerts: Array.isArray(parsed.activeAlerts) ? parsed.activeAlerts : [],
      history: Array.isArray(parsed.history) ? parsed.history : [],
      acknowledgements:
        parsed.acknowledgements && typeof parsed.acknowledgements === 'object'
          ? parsed.acknowledgements
          : {},
      snapshot: parsed.snapshot || null,
      latestDigest: parsed.latestDigest || null,
    };
  } catch {
    return createEmptyFeed();
  }
}

export function saveAlertFeed(feedPath, feed) {
  fs.mkdirSync(path.dirname(feedPath), { recursive: true });
  const tmpPath = `${feedPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(feed, null, 2), 'utf8');
  fs.renameSync(tmpPath, feedPath);
}

function makeHistoryEntry({ event, alert, nowIso, deliveredChannels, by, note }) {
  const entry = {
    id: crypto.randomUUID(),
    timestamp: nowIso,
    event,
    key: alert.key,
    severity: alert.severity,
    engine: alert.engine,
    title: alert.title,
    body: alert.body,
  };
  if (Array.isArray(deliveredChannels) && deliveredChannels.length > 0) {
    entry.deliveredChannels = deliveredChannels;
  }
  if (by) entry.by = by;
  if (note) entry.note = note;
  return entry;
}

function sortActiveAlerts(alerts) {
  return [...alerts].sort((a, b) => {
    const ra = SEVERITY_RANK[a.severity] ?? 9;
    const rb = SEVERITY_RANK[b.severity] ?? 9;
    if (ra !== rb) return ra - rb;
    const ta = Date.parse(a.firstSeenAt || '') || 0;
    const tb = Date.parse(b.firstSeenAt || '') || 0;
    return tb - ta;
  });
}

function pushHistoryEntries(feed, entries) {
  if (!entries.length) return;
  feed.history = [...entries, ...(feed.history || [])].slice(0, MAX_HISTORY_EVENTS);
}

/**
 * Merge a completed scan cycle into the alert feed in place and return summary deltas.
 */
export function recordScanResult(
  feed,
  {
    alerts = [],
    newlyNotified = [],
    deliveredChannels = [],
    alertState = null,
    snapshot = null,
    digest = null,
    lastScan = null,
    nowMs = Date.now(),
  } = {},
) {
  const nowIso = new Date(nowMs).toISOString();
  const prevByKey = new Map((feed.activeAlerts || []).map((a) => [a.key, a]));
  const currentKeys = new Set();
  const newEvents = [];
  const nextActive = [];
  const sentAtMap = alertState?.sentAt && typeof alertState.sentAt === 'object' ? alertState.sentAt : {};

  if (!feed.acknowledgements || typeof feed.acknowledgements !== 'object') {
    feed.acknowledgements = {};
  }

  // Deduplicate incoming alerts by key (last write wins if duplicated)
  const deduped = new Map();
  for (const a of alerts) {
    if (!a || !a.key) continue;
    deduped.set(a.key, a);
  }

  for (const [key, alert] of deduped.entries()) {
    currentKeys.add(key);
    const prev = prevByKey.get(key);
    const ack = feed.acknowledgements[key];
    const lastNotifiedMs = sentAtMap[key];
    const lastNotifiedAt =
      Number.isFinite(lastNotifiedMs) && lastNotifiedMs > 0
        ? new Date(lastNotifiedMs).toISOString()
        : prev?.lastNotifiedAt || null;

    const firstSeenAt = prev?.firstSeenAt || nowIso;
    const occurrences = prev ? (Number(prev.occurrences) || 1) + 1 : 1;

    // An acknowledgement only applies to the same active episode (matching firstSeenAt)
    const isAckValid = Boolean(ack && ack.activeFirstSeenAt === firstSeenAt);
    if (ack && !isAckValid) {
      delete feed.acknowledgements[key];
    }

    const record = {
      key,
      severity: String(alert.severity || 'INFO').toUpperCase(),
      engine: String(alert.engine || 'Monitor'),
      title: String(alert.title || key),
      body: String(alert.body || ''),
      firstSeenAt,
      lastSeenAt: nowIso,
      lastNotifiedAt,
      occurrences,
      acknowledged: isAckValid,
      acknowledgedAt: isAckValid ? ack.acknowledgedAt : null,
      acknowledgedBy: isAckValid ? ack.by : null,
      ackNote: isAckValid ? ack.note || '' : '',
    };

    nextActive.push(record);
    if (!prev) {
      newEvents.push(makeHistoryEntry({ event: 'triggered', alert: record, nowIso }));
    }
  }

  // Resolve alerts that are no longer active and clear their acknowledgements
  const resolvedKeys = [];
  for (const [key, prev] of prevByKey.entries()) {
    if (!currentKeys.has(key)) {
      resolvedKeys.push(key);
      delete feed.acknowledgements[key];
      newEvents.push(makeHistoryEntry({ event: 'resolved', alert: prev, nowIso }));
    }
  }

  // Record notification dispatch events (newest first within batch)
  const notifiedKeys = [];
  if (Array.isArray(newlyNotified) && newlyNotified.length > 0 && deliveredChannels.length > 0) {
    for (const a of newlyNotified) {
      if (!a || !a.key) continue;
      notifiedKeys.push(a.key);
      newEvents.push(
        makeHistoryEntry({
          event: 'notified',
          alert: {
            key: a.key,
            severity: String(a.severity || 'INFO').toUpperCase(),
            engine: String(a.engine || 'Monitor'),
            title: String(a.title || a.key),
            body: String(a.body || ''),
          },
          nowIso,
          deliveredChannels,
        }),
      );
    }
  }

  // Place newest events at the head of history (keep notified/triggered/resolved chronologically reversed)
  pushHistoryEntries(feed, newEvents.reverse());

  feed.activeAlerts = sortActiveAlerts(nextActive);
  feed.updatedAt = nowIso;
  if (lastScan) feed.lastScan = { ...lastScan };
  if (snapshot) feed.snapshot = snapshot;
  if (digest && digest.text) {
    feed.latestDigest = {
      dateStr: digest.dateStr || snapshot?.todayStr || nowIso.slice(0, 10),
      generatedAt: nowIso,
      text: digest.text,
    };
  }

  return {
    triggeredCount: newEvents.filter((e) => e.event === 'triggered').length,
    resolvedCount: resolvedKeys.length,
    notifiedCount: notifiedKeys.length,
  };
}

export function acknowledgeAlerts(
  feed,
  { keys = null, all = false, by = 'agent', note = '', nowMs = Date.now() } = {},
) {
  const nowIso = new Date(nowMs).toISOString();
  const actor = String(by || 'agent').trim().slice(0, 64) || 'agent';
  const cleanNote = String(note || '').trim().slice(0, 500);
  const keySet = Array.isArray(keys) ? new Set(keys.filter(Boolean).map(String)) : null;

  if (!feed.acknowledgements || typeof feed.acknowledgements !== 'object') {
    feed.acknowledgements = {};
  }

  const updatedKeys = [];
  const ackEvents = [];
  for (const alert of feed.activeAlerts || []) {
    const match = all ? !alert.acknowledged : Boolean(keySet && keySet.has(alert.key));
    if (!match) continue;
    alert.acknowledged = true;
    alert.acknowledgedAt = nowIso;
    alert.acknowledgedBy = actor;
    alert.ackNote = cleanNote;
    feed.acknowledgements[alert.key] = {
      acknowledgedAt: nowIso,
      by: actor,
      note: cleanNote,
      activeFirstSeenAt: alert.firstSeenAt,
    };
    updatedKeys.push(alert.key);
    ackEvents.push(
      makeHistoryEntry({
        event: 'acknowledged',
        alert,
        nowIso,
        by: actor,
        note: cleanNote,
      }),
    );
  }

  if (updatedKeys.length > 0) {
    pushHistoryEntries(feed, ackEvents.reverse());
    feed.updatedAt = nowIso;
  }

  return { updatedKeys };
}

export function unacknowledgeAlerts(feed, { keys = null, all = false, nowMs = Date.now() } = {}) {
  const keySet = Array.isArray(keys) ? new Set(keys.filter(Boolean).map(String)) : null;
  if (!feed.acknowledgements || typeof feed.acknowledgements !== 'object') {
    feed.acknowledgements = {};
  }

  const clearedKeys = [];
  for (const alert of feed.activeAlerts || []) {
    const match = all ? alert.acknowledged : Boolean(keySet && keySet.has(alert.key));
    if (!match) continue;
    alert.acknowledged = false;
    alert.acknowledgedAt = null;
    alert.acknowledgedBy = null;
    alert.ackNote = '';
    delete feed.acknowledgements[alert.key];
    clearedKeys.push(alert.key);
  }

  if (clearedKeys.length > 0) {
    feed.updatedAt = new Date(nowMs).toISOString();
  }

  return { clearedKeys };
}

export function filterActiveAlerts(feed, { severities = null, engine = null, unackedOnly = false, sinceMs = null } = {}) {
  const sevSet = severities && severities.length ? new Set(severities.map((s) => s.toUpperCase())) : null;
  const engNeedle = engine ? String(engine).trim().toLowerCase() : null;

  return (feed.activeAlerts || []).filter((a) => {
    if (sevSet && !sevSet.has(String(a.severity).toUpperCase())) return false;
    if (engNeedle && !String(a.engine || '').toLowerCase().includes(engNeedle)) return false;
    if (unackedOnly && a.acknowledged) return false;
    if (sinceMs != null && Number.isFinite(sinceMs)) {
      const t = Date.parse(a.firstSeenAt || a.lastSeenAt || '');
      if (!Number.isFinite(t) || t < sinceMs) return false;
    }
    return true;
  });
}

export function filterHistory(feed, { limit = 50, severities = null, events = null, sinceMs = null } = {}) {
  const cap = Math.max(1, Math.min(MAX_HISTORY_EVENTS, Number(limit) || 50));
  const sevSet = severities && severities.length ? new Set(severities.map((s) => s.toUpperCase())) : null;
  const evSet = events && events.length ? new Set(events.map((e) => e.toLowerCase())) : null;

  const filtered = (feed.history || []).filter((h) => {
    if (sevSet && !sevSet.has(String(h.severity).toUpperCase())) return false;
    if (evSet && !evSet.has(String(h.event).toLowerCase())) return false;
    if (sinceMs != null && Number.isFinite(sinceMs)) {
      const t = Date.parse(h.timestamp || '');
      if (!Number.isFinite(t) || t < sinceMs) return false;
    }
    return true;
  });

  return filtered.slice(0, cap);
}

export function getCounts(alerts = []) {
  const counts = {
    total: alerts.length,
    unacknowledged: 0,
    critical: 0,
    warning: 0,
    opportunity: 0,
    info: 0,
  };
  for (const a of alerts) {
    if (!a.acknowledged) counts.unacknowledged += 1;
    const sev = String(a.severity || '').toUpperCase();
    if (sev === 'CRITICAL') counts.critical += 1;
    else if (sev === 'WARNING') counts.warning += 1;
    else if (sev === 'OPPORTUNITY') counts.opportunity += 1;
    else if (sev === 'INFO') counts.info += 1;
  }
  return counts;
}

export function buildAgentSummary(feed) {
  const activeAlerts = feed.activeAlerts || [];
  const pendingAlerts = activeAlerts.filter((a) => !a.acknowledged);
  const counts = getCounts(activeAlerts);
  const snapshot = feed.snapshot || {};
  const topTrendingEtfs = [...(snapshot.etfSummaries || [])]
    .filter((e) => e.regime !== 'MIXED' && e.adx14 >= 20)
    .sort((a, b) => b.adx14 - a.adx14)
    .slice(0, 8);

  return {
    updatedAt: feed.updatedAt || null,
    lastScan: feed.lastScan || null,
    counts,
    pendingAlerts,
    activeAlerts,
    positions: snapshot.positionSummaries || [],
    options: snapshot.optionSummaries || [],
    topTrendingEtfs,
    recentHistory: (feed.history || []).slice(0, 20),
  };
}

function fmtPriceMd(val, cur = 'USD') {
  if (val == null || !Number.isFinite(val)) return 'n/a';
  if (cur === 'ILA') return `${Math.round(val).toLocaleString('en-US')} ILA`;
  if (cur === 'USD') return `$${val.toFixed(2)}`;
  return `${val.toFixed(2)} ${cur}`;
}

export function formatSummaryMarkdown(feed) {
  const summary = buildAgentSummary(feed);
  const { lastScan, counts, pendingAlerts, activeAlerts, positions, options, topTrendingEtfs, recentHistory } = summary;
  const lines = [];

  lines.push('# Market Monitor — Agent Alert Summary');
  lines.push('');

  if (lastScan) {
    lines.push(`- **Last scan:** ${lastScan.localTime || lastScan.ranAt} (${lastScan.symbolsEvaluated}/${lastScan.symbolsTotal} symbols, portfolio: \`${lastScan.portfolioSource || 'unknown'}\`)`);
    if (lastScan.quoteErrors > 0) lines.push(`- **Quote errors:** ${lastScan.quoteErrors}`);
    if (lastScan.aiTradingBridge?.enabled) {
      const bErr = lastScan.aiTradingBridge.errors?.length || 0;
      lines.push(`- **ai-trading-system bridge:** ${bErr ? `${bErr} error(s)` : 'ok'} (${lastScan.aiTradingBridge.alertsCount || 0} alert(s))`);
    }
    if (lastScan.nextPollAt) lines.push(`- **Next poll:** ${lastScan.nextPollAt}`);
  } else {
    lines.push('- **Last scan:** none recorded yet');
  }

  lines.push(`- **Active alerts:** ${counts.total} total | **${counts.unacknowledged} unacknowledged** (${counts.critical} critical, ${counts.warning} warning, ${counts.opportunity} opportunity, ${counts.info} info)`);
  lines.push('');

  lines.push(`## Pending (Unacknowledged) Alerts (${pendingAlerts.length})`);
  if (pendingAlerts.length === 0) {
    lines.push('_No unacknowledged alerts._');
  } else {
    for (const a of pendingAlerts) {
      lines.push(`- **[${a.severity}] ${a.engine} — ${a.title}** (\`${a.key}\`, seen ${a.occurrences}x since ${a.firstSeenAt})`);
      lines.push(`  ${a.body}`);
    }
  }
  lines.push('');

  const ackedCount = activeAlerts.length - pendingAlerts.length;
  if (ackedCount > 0) {
    lines.push(`## Acknowledged Active Alerts (${ackedCount})`);
    for (const a of activeAlerts.filter((x) => x.acknowledged)) {
      lines.push(`- ~~[${a.severity}] ${a.engine} — ${a.title}~~ (ack by ${a.acknowledgedBy || 'agent'} at ${a.acknowledgedAt}${a.ackNote ? `: ${a.ackNote}` : ''})`);
    }
    lines.push('');
  }

  if (positions.length > 0) {
    lines.push('## Open Positions');
    for (const p of positions) {
      const chg = p.dayChangePct != null && Number.isFinite(p.dayChangePct) ? `${p.dayChangePct >= 0 ? '+' : ''}${p.dayChangePct.toFixed(2)}%` : 'n/a';
      const cush = p.cushionPct != null && Number.isFinite(p.cushionPct) ? `${p.cushionPct.toFixed(1)}% above stop` : 'n/a';
      lines.push(`- **${p.ticker}** [${String(p.broker || '').toUpperCase()}]: ${fmtPriceMd(p.price, p.currency)} (${chg}) | Stop ${fmtPriceMd(p.stop, p.currency)} (${cush}) | RSI ${p.rsi14 != null ? p.rsi14.toFixed(1) : 'n/a'}`);
    }
    lines.push('');
  }

  if (options.length > 0) {
    lines.push('## Options Level 3');
    for (const o of options) {
      lines.push(`- **${o.ticker} ${o.expiry}** (DTE ${o.dte ?? '?'} | Close by ${o.mandatoryEarlyClose ?? '?'}): spot ${fmtPriceMd(o.price, 'USD')} | Invalid ${fmtPriceMd(o.stopSpot, 'USD')} | TP ${o.tpOrder || fmtPriceMd(o.tpSpot, 'USD')}`);
    }
    lines.push('');
  }

  if (topTrendingEtfs.length > 0) {
    lines.push('## Top Trending ETFs (ADX >= 20)');
    for (const e of topTrendingEtfs) {
      lines.push(`- **${e.symbol}**: ${e.regime} | $${e.price.toFixed(2)} | ADX ${e.adx14.toFixed(1)} | RSI ${e.rsi14.toFixed(1)} | HV20 ${e.hv20 != null ? e.hv20.toFixed(1) : 'n/a'}%`);
    }
    lines.push('');
  }

  if (recentHistory.length > 0) {
    lines.push('## Recent History');
    for (const h of recentHistory.slice(0, 10)) {
      const ch = h.deliveredChannels?.length ? ` via ${h.deliveredChannels.join(',')}` : '';
      const extra = h.event === 'acknowledged' ? ` by ${h.by || 'agent'}${h.note ? ` (${h.note})` : ''}` : '';
      lines.push(`- \`${h.timestamp}\` **${h.event.toUpperCase()}** [${h.severity}] ${h.title}${ch}${extra}`);
    }
  }

  return lines.join('\n').trim() + '\n';
}
