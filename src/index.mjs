import { loadConfig, loadWatchlist, getLocalParts, isMarketWindowActive } from './config.mjs';
import { loadPortfolioState } from './portfolioLoader.mjs';
import { fetchManyQuotes, toYahooSymbol } from './marketData.mjs';
import { computeIndicators } from './indicators.mjs';
import { evaluateAllEngines, buildMorningDigest } from './engines.mjs';
import { loadAlertState, saveAlertState, filterAndTrackAlerts, markAlertsSent } from './stateStore.mjs';
import { dispatchNotification, formatAlertsBatch, getConfiguredChannels } from './notifiers.mjs';
import { fetchAiTradingBridgeAlerts } from './aiTradingBridge.mjs';
import { loadAlertFeed, saveAlertFeed, recordScanResult } from './alertFeed.mjs';
import { startApiServer } from './apiServer.mjs';
import { syncIbkrFlexPortfolio } from './ibkrFlexSync.mjs';
import { enrichOpportunityAlerts } from './optionsAutoScorer.mjs';
import {
  generateDecisionBrief,
  shouldRunBriefSlot,
  markBriefSlotSent,
  loadLatestBrief,
  saveLatestBrief,
} from './aiBriefing.mjs';

const optionsScoreCache = new Map();

function collectSymbols(portfolioState, watchlist) {
  const syms = new Set();
  for (const pos of portfolioState?.active_positions || []) {
    const s = toYahooSymbol(pos.ticker);
    if (s) syms.add(s);
  }
  for (const s of watchlist?.etf_options_universe || []) syms.add(s);
  for (const s of watchlist?.engine3_macro_etfs || []) syms.add(s);
  for (const item of watchlist?.stock_watchlist || []) syms.add(item.symbol);
  for (const fx of watchlist?.fx_gold_universe || []) syms.add(fx.symbol);
  return [...syms];
}

async function runCycle(
  config,
  {
    forceDigest = false,
    forceBrief = false,
    ignoreCooldown = false,
    notify = true,
    alertFeed = null,
    persistFeed = true,
    nextPollAt = null,
    onScanComplete = null,
    onBriefGenerated = null,
  } = {},
) {
  const now = new Date();
  const local = getLocalParts(now, config.tz);
  const watchlist = loadWatchlist(config.watchlistPath);
  const { state: rawPortfolioState, source } = await loadPortfolioState(config);
  const ibkrFlex = await syncIbkrFlexPortfolio(config, rawPortfolioState, now.getTime());
  const portfolioState = ibkrFlex.portfolioState;
  if (ibkrFlex.enabled) {
    if (ibkrFlex.error) console.warn(`[ibkr-flex] warning: ${ibkrFlex.error}`);
    else console.log(`[ibkr-flex] synced (${ibkrFlex.fromCache ? 'cache' : 'live'}) at ${ibkrFlex.syncedAt}`);
  }
  const symbols = collectSymbols(portfolioState, watchlist);

  console.log(`[${local.dateStr} ${local.timeStr} ${config.tz}] Scanning ${symbols.length} symbols (portfolio: ${source})...`);
  const { quotes, errors } = await fetchManyQuotes(symbols, 2);
  if (errors.length) {
    console.warn(`[quotes] ${errors.length} errors:`, errors.map((e) => `${e.symbol}(${e.error})`).join(', '));
  }

  const indicatorsBySymbol = {};
  for (const [sym, series] of Object.entries(quotes)) {
    indicatorsBySymbol[sym] = computeIndicators(series);
  }

  const { alerts, snapshot } = evaluateAllEngines({
    portfolioState,
    watchlist,
    indicatorsBySymbol,
    now,
    tz: config.tz,
  });

  // Optional read-only loopback bridge to avim2809/ai-trading-system (no-op if unset)
  const bridge = await fetchAiTradingBridgeAlerts(config, now.getTime());
  if (bridge.enabled) {
    if (bridge.errors.length) {
      console.warn(`[ai-trading-bridge] unreachable/errors: ${bridge.errors.join(', ')}`);
    }
    if (bridge.alerts.length) {
      alerts.push(...bridge.alerts);
      console.log(`[ai-trading-bridge] Added ${bridge.alerts.length} alert(s) from PatternScanner/Live API.`);
    }
  }

  // Automated 8-Gate option-chain scoring on ETF OPPORTUNITY alerts (live Yahoo chain w/ BSM fallback)
  if (config.aiBrief?.autoScoreOptions) {
    try {
      await enrichOpportunityAlerts({
        alerts,
        indicatorsBySymbol,
        portfolioState,
        now,
        cache: optionsScoreCache,
      });
    } catch (err) {
      console.warn('[options-scorer] warning:', err.message);
    }
  }

  const feed = alertFeed || loadAlertFeed(config.alertFeedPath);
  const ackedKeys = new Set(
    (feed.activeAlerts || []).filter((a) => a.acknowledged).map((a) => a.key),
  );
  const alertState = loadAlertState(config.alertStatePath);
  let toSend = ignoreCooldown ? alerts : filterAndTrackAlerts(alerts, alertState, config.cooldownHours, now.getTime());
  if (config.suppressAckedNotifications && !ignoreCooldown && ackedKeys.size > 0) {
    toSend = toSend.filter((a) => !ackedKeys.has(a.key));
  }
  if (config.suppressFailedQuantNotifications && !ignoreCooldown) {
    toSend = toSend.filter((a) => !(a.severity === 'OPPORTUNITY' && a.quantScore?.verdict === 'FAIL'));
  }
  const suppressSend = !config.dryRun && !notify;

  console.log(`[scan] Evaluated ${Object.keys(indicatorsBySymbol).length}/${symbols.length} symbols | ${alerts.length} active triggers | ${suppressSend ? '0 (notify disabled)' : `${toSend.length} new to send`}`);

  let newlyNotified = [];
  let deliveredChannels = [];

  if (toSend.length > 0 && !suppressSend) {
    const batch = formatAlertsBatch(toSend);
    const res = await dispatchNotification(config, batch);
    if (res.dryRun || res.delivered.length > 0) {
      if (!config.dryRun) {
        markAlertsSent(toSend, alertState, now.getTime());
        newlyNotified = toSend;
        deliveredChannels = res.delivered;
      }
    }
    if (res.failed.length) {
      console.error('[notify] Failed channels:', res.failed);
    } else if (res.delivered.length) {
      console.log('[notify] Delivered alerts via:', res.delivered.join(', '));
    }
  }

  // Morning Digest text (always computed for dashboard/API; sent once per weekday)
  const digestText = buildMorningDigest({ snapshot, portfolioState, alerts });
  const [dh, dm] = config.morningDigestTime.split(':').map(Number);
  const digestMinutes = (dh || 9) * 60 + (dm || 30);
  const isWeekday = local.weekday !== 'Sat' && local.weekday !== 'Sun';
  const shouldDigest = forceDigest || (isWeekday && alertState.lastDigestDate !== local.dateStr && local.minutesOfDay >= digestMinutes);

  if (shouldDigest && !suppressSend) {
    const res = await dispatchNotification(config, {
      subject: `Morning Market Digest (${local.dateStr})`,
      text: digestText,
      severity: 'INFO',
    });
    if (!config.dryRun && res.delivered.length > 0) {
      alertState.lastDigestDate = local.dateStr;
    }
    if (res.failed.length) {
      console.error('[digest] Failed channels:', res.failed);
    } else if (res.delivered.length) {
      console.log('[digest] Delivered via:', res.delivered.join(', '));
    }
  }

  // Scheduled / On-Demand Cloud AI Decision Brief (Mon-Fri AI_BRIEF_TIMES, e.g. 10:30, 16:50)
  const dueBriefSlot = forceBrief
    ? { dateStr: local.dateStr, slotKey: 'manual' }
    : shouldRunBriefSlot(config, alertState, now);

  if (dueBriefSlot && (forceBrief || !suppressSend)) {
    const brief = await generateDecisionBrief({
      config,
      snapshot,
      alerts,
      portfolioState,
      ibkrFlex,
      slot: dueBriefSlot.slotKey,
      now,
    });
    if (!config.dryRun) {
      saveLatestBrief(config.aiBrief.latestBriefPath, brief);
    }
    if (typeof onBriefGenerated === 'function') {
      onBriefGenerated(brief);
    }
    const skipForQuiet = !forceBrief && config.aiBrief.onlyOnAction && !brief.actionRequired;
    if (!skipForQuiet && !suppressSend) {
      const subject = brief.actionRequired
        ? `[ACTION] AI Decision Brief (${brief.dateStr} ${brief.slot})`
        : `[QUIET] AI Decision Brief (${brief.dateStr} ${brief.slot})`;
      const res = await dispatchNotification(config, {
        subject,
        text: brief.text,
        severity: brief.actionRequired ? 'WARNING' : 'INFO',
      });
      if (!config.dryRun && res.delivered.length > 0 && dueBriefSlot.slotKey !== 'manual') {
        markBriefSlotSent(alertState, dueBriefSlot.dateStr, dueBriefSlot.slotKey);
      }
      if (res.failed.length) {
        console.error('[brief] Failed channels:', res.failed);
      } else if (res.delivered.length) {
        console.log(`[brief] Delivered (${brief.provider}/${brief.model}) via:`, res.delivered.join(', '));
      }
    } else if (skipForQuiet && !config.dryRun && dueBriefSlot.slotKey !== 'manual') {
      markBriefSlotSent(alertState, dueBriefSlot.dateStr, dueBriefSlot.slotKey);
      console.log(`[brief] ${dueBriefSlot.slotKey} quiet (onlyOnAction=true) — saved locally, notification suppressed.`);
    }
  }

  // Event-driven instant AI reaction brief when a new CRITICAL or WARNING alert notifies
  const urgentTriggered = newlyNotified.filter((a) => a.severity === 'CRITICAL' || a.severity === 'WARNING');
  const urgentCooldownMs = (config.aiBrief?.urgentCooldownMinutes || 30) * 60 * 1000;
  const lastUrgentMs = Number(alertState.lastUrgentBriefAtMs || 0);
  if (
    !dueBriefSlot &&
    config.aiBrief?.enabled &&
    config.aiBrief?.onUrgent &&
    urgentTriggered.length > 0 &&
    !suppressSend &&
    (now.getTime() - lastUrgentMs >= urgentCooldownMs)
  ) {
    try {
      const brief = await generateDecisionBrief({
        config,
        snapshot,
        alerts,
        portfolioState,
        ibkrFlex,
        slot: 'urgent-trigger',
        now,
      });
      if (!config.dryRun) {
        saveLatestBrief(config.aiBrief.latestBriefPath, brief);
      }
      if (typeof onBriefGenerated === 'function') {
        onBriefGenerated(brief);
      }
      const sev = urgentTriggered.some((a) => a.severity === 'CRITICAL') ? 'CRITICAL' : 'WARNING';
      const res = await dispatchNotification(config, {
        subject: `[URGENT AI REACTION] ${urgentTriggered[0].title}`,
        text: brief.text,
        severity: sev,
      });
      if (!config.dryRun) {
        alertState.lastUrgentBriefAtMs = now.getTime();
      }
      if (res.failed.length) {
        console.error('[brief:urgent] Failed channels:', res.failed);
      } else if (res.delivered.length) {
        console.log(`[brief:urgent] Delivered (${brief.provider}/${brief.model}) via:`, res.delivered.join(', '));
      }
    } catch (err) {
      console.error('[brief:urgent] Error:', err.message);
    }
  }

  if (!config.dryRun && notify) {
    saveAlertState(config.alertStatePath, alertState);
  }

  const lastScan = {
    ranAt: now.toISOString(),
    localTime: `${local.dateStr} ${local.timeStr} ${config.tz}`,
    portfolioSource: source,
    symbolsTotal: symbols.length,
    symbolsEvaluated: Object.keys(indicatorsBySymbol).length,
    quoteErrors: errors.length,
    ibkrFlex: {
      enabled: ibkrFlex.enabled,
      fromCache: ibkrFlex.fromCache,
      syncedAt: ibkrFlex.syncedAt,
      error: ibkrFlex.error,
    },
    aiTradingBridge: {
      enabled: bridge.enabled,
      errors: bridge.errors,
      alertsCount: bridge.alerts.length,
    },
    channelsConfigured: getConfiguredChannels(config),
    activeMarketWindow: isMarketWindowActive(now, config.tz),
    nextPollAt,
  };

  const delta = recordScanResult(feed, {
    alerts,
    newlyNotified,
    deliveredChannels,
    alertState,
    snapshot,
    digest: { dateStr: local.dateStr, text: digestText },
    lastScan,
    nowMs: now.getTime(),
  });

  if (!config.dryRun && persistFeed) {
    saveAlertFeed(config.alertFeedPath, feed);
  }

  if (typeof onScanComplete === 'function') {
    onScanComplete({ feed, delta, newlyNotified, deliveredChannels, lastScan });
  }

  return {
    lastScan,
    delta,
    activeAlertsCount: feed.activeAlerts.length,
    newlyNotifiedCount: newlyNotified.length,
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const config = loadConfig();
  const channels = getConfiguredChannels(config);

  if (args.has('--test-notify')) {
    console.log(`[test-notify] Configured channels: ${channels.length ? channels.join(', ') : '(none — dry run)'}`);
    const res = await dispatchNotification(config, {
      subject: '[INFO] Market Monitor Test Alert',
      text: `All configured notification channels are working cleanly!\nTime: ${new Date().toISOString()}\nTimezone: ${config.tz}\nChannels: ${channels.join(', ') || 'none'}`,
      severity: 'OPPORTUNITY',
    });
    console.log('[test-notify] Result:', JSON.stringify(res));
    if (res.failed.length) process.exitCode = 1;
    return;
  }

  if (args.has('--brief') && !args.has('--once')) {
    await runCycle(config, { forceBrief: true, notify: true });
    return;
  }

  if (args.has('--digest') && !args.has('--once')) {
    await runCycle(config, { forceDigest: true });
    return;
  }

  if (args.has('--once')) {
    await runCycle(config, {
      forceDigest: args.has('--digest'),
      forceBrief: args.has('--brief'),
      ignoreCooldown: true,
    });
    return;
  }

  // Continuous 24/5 Daemon Mode
  const startedAtMs = Date.now();
  const alertFeed = loadAlertFeed(config.alertFeedPath);
  let latestBrief = loadLatestBrief(config.aiBrief.latestBriefPath);
  let apiServer = null;
  let running = false;

  console.log(`[daemon] Market Monitor started | TZ=${config.tz} | Poll=${config.pollIntervalMinutes}m | ActiveOnly=${config.activeHoursOnly} | Digest=${config.morningDigestTime} | Briefs=${config.aiBrief.enabled ? config.aiBrief.times.join(',') : 'off'} | Channels=${channels.join(', ') || 'stdout-only'}`);

  async function executeScan({ notify = true, forceBrief = false } = {}) {
    if (running) return { busy: true };
    running = true;
    try {
      const nextPollAt = new Date(Date.now() + config.pollIntervalMinutes * 60 * 1000).toISOString();
      return await runCycle(config, {
        notify,
        forceBrief,
        alertFeed,
        persistFeed: true,
        nextPollAt,
        onBriefGenerated: (brief) => {
          latestBrief = brief;
          apiServer?.broadcast('brief', { generatedAt: brief.generatedAt, actionRequired: brief.actionRequired, provider: brief.provider });
        },
        onScanComplete: ({ delta, newlyNotified, deliveredChannels, lastScan }) => {
          apiServer?.broadcast('scan', { lastScan, delta });
          if (delta.triggeredCount > 0 || delta.resolvedCount > 0 || newlyNotified.length > 0) {
            apiServer?.broadcast('alerts', {
              triggeredCount: delta.triggeredCount,
              resolvedCount: delta.resolvedCount,
              notifiedCount: newlyNotified.length,
              deliveredChannels,
            });
          }
        },
      });
    } finally {
      running = false;
    }
  }

  async function executeBriefOnly({ notify = false } = {}) {
    const now = new Date();
    const { state: rawPortfolioState } = await loadPortfolioState(config);
    const ibkrFlex = await syncIbkrFlexPortfolio(config, rawPortfolioState, now.getTime());
    const brief = await generateDecisionBrief({
      config,
      snapshot: alertFeed.snapshot || { todayStr: getLocalParts(now, config.tz).dateStr, positionSummaries: [], optionSummaries: [] },
      alerts: alertFeed.activeAlerts || [],
      portfolioState: ibkrFlex.portfolioState,
      ibkrFlex,
      slot: 'on-demand',
      now,
    });
    if (!config.dryRun) {
      saveLatestBrief(config.aiBrief.latestBriefPath, brief);
    }
    latestBrief = brief;
    apiServer?.broadcast('brief', { generatedAt: brief.generatedAt, actionRequired: brief.actionRequired, provider: brief.provider });

    let delivered = [];
    let failed = [];
    if (notify) {
      const subject = brief.actionRequired
        ? `[ACTION] AI Decision Brief (${brief.dateStr})`
        : `[QUIET] AI Decision Brief (${brief.dateStr})`;
      const res = await dispatchNotification(config, {
        subject,
        text: brief.text,
        severity: brief.actionRequired ? 'WARNING' : 'INFO',
      });
      delivered = res.delivered;
      failed = res.failed;
    }
    return { brief, delivered, failed };
  }

  if (config.api.enabled) {
    apiServer = await startApiServer({
      config,
      startedAtMs,
      getFeed: () => alertFeed,
      saveFeed: (feed) => saveAlertFeed(config.alertFeedPath, feed),
      triggerScan: ({ notify = true } = {}) => executeScan({ notify }),
      getLatestBrief: () => latestBrief,
      triggerBrief: ({ notify = false } = {}) => executeBriefOnly({ notify }),
      isScanInProgress: () => running,
    });
    console.log(`[api] Dashboard & Alert API listening on http://${apiServer.host}:${apiServer.port} (auth: ${config.api.apiKey ? 'api-key' : 'loopback-open'})`);
  }

  async function tick() {
    if (running) return;
    try {
      const now = new Date();
      const local = getLocalParts(now, config.tz);
      const isWeekday = local.weekday !== 'Sat' && local.weekday !== 'Sun';
      const [dh, dm] = config.morningDigestTime.split(':').map(Number);
      const digestWindow = isWeekday && local.minutesOfDay >= (dh || 9) * 60 + (dm || 30);

      if (config.activeHoursOnly && !isMarketWindowActive(now, config.tz) && !digestWindow) {
        console.log(`[${local.dateStr} ${local.timeStr}] Outside active market window — skipping quote poll.`);
        return;
      }
      await executeScan({ notify: true });
    } catch (err) {
      console.error('[daemon] Cycle error:', err.message);
    }
  }

  await tick();
  const timer = setInterval(tick, config.pollIntervalMinutes * 60 * 1000);

  let shuttingDown = false;
  const shutdown = async (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[daemon] Received ${sig}, shutting down cleanly.`);
    clearInterval(timer);
    try {
      await apiServer?.close();
    } catch {}
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
