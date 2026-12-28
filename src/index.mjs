import { loadConfig, loadWatchlist, getLocalParts, isMarketWindowActive } from './config.mjs';
import { loadPortfolioState } from './portfolioLoader.mjs';
import { fetchManyQuotes, toYahooSymbol } from './marketData.mjs';
import { computeIndicators } from './indicators.mjs';
import { evaluateAllEngines, buildMorningDigest } from './engines.mjs';
import { loadAlertState, saveAlertState, filterAndTrackAlerts, markAlertsSent } from './stateStore.mjs';
import { dispatchNotification, formatAlertsBatch, getConfiguredChannels } from './notifiers.mjs';
import { fetchAiTradingBridgeAlerts } from './aiTradingBridge.mjs';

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

async function runCycle(config, { forceDigest = false, ignoreCooldown = false } = {}) {
  const now = new Date();
  const local = getLocalParts(now, config.tz);
  const watchlist = loadWatchlist(config.watchlistPath);
  const { state: portfolioState, source } = await loadPortfolioState(config);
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

  const alertState = loadAlertState(config.alertStatePath);
  const toSend = ignoreCooldown ? alerts : filterAndTrackAlerts(alerts, alertState, config.cooldownHours, now.getTime());

  console.log(`[scan] Evaluated ${Object.keys(indicatorsBySymbol).length}/${symbols.length} symbols | ${alerts.length} active triggers | ${toSend.length} new to send`);

  if (toSend.length > 0) {
    const batch = formatAlertsBatch(toSend);
    const res = await dispatchNotification(config, batch);
    if (res.dryRun || res.delivered.length > 0) {
      if (!config.dryRun) markAlertsSent(toSend, alertState, now.getTime());
    }
    if (res.failed.length) {
      console.error('[notify] Failed channels:', res.failed);
    } else if (res.delivered.length) {
      console.log('[notify] Delivered alerts via:', res.delivered.join(', '));
    }
  }

  // Morning Digest trigger (Mon-Fri once per day at MORNING_DIGEST_TIME)
  const [dh, dm] = config.morningDigestTime.split(':').map(Number);
  const digestMinutes = (dh || 9) * 60 + (dm || 30);
  const isWeekday = local.weekday !== 'Sat' && local.weekday !== 'Sun';
  const shouldDigest = forceDigest || (isWeekday && alertState.lastDigestDate !== local.dateStr && local.minutesOfDay >= digestMinutes);

  if (shouldDigest) {
    const digestText = buildMorningDigest({ snapshot, portfolioState, alerts });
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

  if (!config.dryRun) {
    saveAlertState(config.alertStatePath, alertState);
  }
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

  if (args.has('--digest') && !args.has('--once')) {
    await runCycle(config, { forceDigest: true });
    return;
  }

  if (args.has('--once')) {
    await runCycle(config, { forceDigest: args.has('--digest'), ignoreCooldown: true });
    return;
  }

  // Continuous 24/5 Daemon Mode
  console.log(`[daemon] Market Monitor started | TZ=${config.tz} | Poll=${config.pollIntervalMinutes}m | ActiveOnly=${config.activeHoursOnly} | Digest=${config.morningDigestTime} | Channels=${channels.join(', ') || 'stdout-only'}`);
  let running = false;

  async function tick() {
    if (running) return;
    running = true;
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
      await runCycle(config);
    } catch (err) {
      console.error('[daemon] Cycle error:', err.message);
    } finally {
      running = false;
    }
  }

  await tick();
  const timer = setInterval(tick, config.pollIntervalMinutes * 60 * 1000);

  const shutdown = (sig) => {
    console.log(`[daemon] Received ${sig}, shutting down cleanly.`);
    clearInterval(timer);
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[fatal]', err);
  process.exit(1);
});
