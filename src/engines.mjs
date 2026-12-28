import { toYahooSymbol } from './marketData.mjs';
import { getLocalParts } from './config.mjs';

function fmtPrice(val, currency = 'USD', decimals = null) {
  if (val == null || !Number.isFinite(val)) return 'n/a';
  if (currency === 'ILA') return `${Math.round(val).toLocaleString('en-US')} ILA`;
  const d = decimals ?? 2;
  if (currency === 'USD') return `$${val.toFixed(d)}`;
  return `${val.toFixed(d)} ${currency}`;
}

function fmtNum(val, d = 1) {
  return val == null || !Number.isFinite(val) ? 'n/a' : val.toFixed(d);
}

function daysBetweenIso(fromDateStr, toDateStr) {
  const [fy, fm, fd] = fromDateStr.split('-').map(Number);
  const [ty, tm, td] = toDateStr.split('-').map(Number);
  const a = Date.UTC(fy, fm - 1, fd);
  const b = Date.UTC(ty, tm - 1, td);
  return Math.round((b - a) / 86400000);
}

/**
 * Evaluate all 5 engines deterministically against portfolio_state.json, watchlist, and live indicators.
 * Returns { alerts: Array<{ key, severity, engine, title, body }>, snapshot: Object }.
 */
export function evaluateAllEngines({ portfolioState, watchlist, indicatorsBySymbol, now = new Date(), tz = 'Asia/Jerusalem' }) {
  const alerts = [];
  const todayStr = getLocalParts(now, tz).dateStr;
  const activePositions = portfolioState?.active_positions || [];
  const heldOptionUnderlyings = new Set();

  const positionSummaries = [];
  const optionSummaries = [];
  const etfSummaries = [];

  // ---------------------------------------------------------------------------
  // 1. Active Equity Positions & Stops (IBKR + Psagot)
  // ---------------------------------------------------------------------------
  for (const pos of activePositions) {
    if (pos.instrument_type === 'vertical_debit_spread') continue;
    const ySym = toYahooSymbol(pos.ticker);
    const ind = indicatorsBySymbol[ySym];
    if (!ind || ind.price == null) continue;

    const cur = pos.currency || ind.currency || 'USD';
    const price = ind.price;
    const stop = pos.protection?.current_stop ?? pos.protection?.current_trigger_ila ?? null;
    const cushionPct = stop != null && stop > 0 ? ((price - stop) / stop) * 100 : null;
    const trailPct = pos.protection?.trail_pct ?? null;
    const avgCost = pos.avg_cost_incl_fee ?? pos.avg_cost ?? null;

    positionSummaries.push({
      ticker: pos.ticker,
      broker: pos.broker,
      currency: cur,
      price,
      dayChangePct: ind.dayChangePct,
      stop,
      cushionPct,
      rsi14: ind.rsi14,
      adx14: ind.adx14,
    });

    // Stop breached
    if (stop != null && price <= stop) {
      alerts.push({
        key: `pos:stop-hit:${pos.ticker}`,
        severity: 'CRITICAL',
        engine: 'Stops & Risk',
        title: `${pos.ticker} AT/BELOW STOP (${fmtPrice(price, cur)})`,
        body: `Live ${fmtPrice(price, cur)} crossed stop ${fmtPrice(stop, cur)} (${pos.broker.toUpperCase()}). Check broker immediately to confirm fill or exit plan.`,
      });
    } else if (cushionPct != null && cushionPct <= 2.0) {
      alerts.push({
        key: `pos:stop-near:${pos.ticker}`,
        severity: 'WARNING',
        engine: 'Stops & Risk',
        title: `${pos.ticker} within ${cushionPct.toFixed(2)}% of stop`,
        body: `Live ${fmtPrice(price, cur)} (${ind.dayChangePct >= 0 ? '+' : ''}${ind.dayChangePct.toFixed(2)}%) vs stop ${fmtPrice(stop, cur)} (${pos.broker.toUpperCase()}).`,
      });
    }

    // Automatic breakeven trail lock check (e.g., KMDA >= ~3,091 ILA)
    if (avgCost != null && trailPct != null && stop != null && stop < avgCost) {
      const impliedTrail = price * (1 - trailPct / 100);
      if (impliedTrail >= avgCost) {
        alerts.push({
          key: `pos:be-lock:${pos.ticker}`,
          severity: 'INFO',
          engine: 'Stops & Risk',
          title: `${pos.ticker} crossed auto-breakeven trail level!`,
          body: `Live ${fmtPrice(price, cur)} implies a ${trailPct}% trail around ${fmtPrice(impliedTrail, cur)} — above avg cost ${fmtPrice(avgCost, cur)}. Verify broker stop ratcheted.`,
        });
      }
    }

    // TP1 / TP2 crosses
    if (pos.targets?.tp2 != null && price >= pos.targets.tp2) {
      alerts.push({
        key: `pos:tp2:${pos.ticker}`,
        severity: 'OPPORTUNITY',
        engine: 'Positions & Targets',
        title: `${pos.ticker} hit TP2 (${fmtPrice(price, cur)})`,
        body: `Target TP2 ${fmtPrice(pos.targets.tp2, cur)} reached (${pos.broker.toUpperCase()}). Consider taking profits or tightening trailing stop.`,
      });
    } else if (pos.targets?.tp1 != null && price >= pos.targets.tp1) {
      alerts.push({
        key: `pos:tp1:${pos.ticker}`,
        severity: 'OPPORTUNITY',
        engine: 'Positions & Targets',
        title: `${pos.ticker} hit TP1 (${fmtPrice(price, cur)})`,
        body: `Target TP1 ${fmtPrice(pos.targets.tp1, cur)} reached (${pos.broker.toUpperCase()}). Review tightening trail or partial/full profit lock.`,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 2. Active Options Level 3 Vertical Debit Spreads (IBKR Engine 5)
  // ---------------------------------------------------------------------------
  for (const pos of activePositions) {
    if (pos.instrument_type !== 'vertical_debit_spread') continue;
    const sym = toYahooSymbol(pos.ticker);
    heldOptionUnderlyings.add(sym);
    const ind = indicatorsBySymbol[sym];
    const dte = pos.expiry ? daysBetweenIso(todayStr, pos.expiry) : null;
    const daysToEarlyClose = pos.mandatory_early_close_date ? daysBetweenIso(todayStr, pos.mandatory_early_close_date) : null;
    const shortLeg = (pos.legs || []).find((l) => l.action === 'SELL');
    const isBearPut = pos.strategy === 'bear_put_debit_spread';

    optionSummaries.push({
      ticker: pos.ticker,
      strategy: pos.strategy,
      expiry: pos.expiry,
      dte,
      mandatoryEarlyClose: pos.mandatory_early_close_date,
      daysToEarlyClose,
      price: ind?.price ?? null,
      stopSpot: pos.stop_invalidation_spot ?? null,
      tpSpot: pos.profit_zone_alert_spot ?? null,
      tpOrder: pos.tp_order ? `${pos.tp_order.limit_price} GTC (${pos.tp_order.status})` : null,
    });

    if (ind?.price != null) {
      const price = ind.price;
      const stopSpot = pos.stop_invalidation_spot;
      const profitSpot = pos.profit_zone_alert_spot;

      // Invalidation alert (Bear Put: price rises to/above stopSpot)
      if (stopSpot != null) {
        const hitInvalid = isBearPut ? price >= stopSpot : price <= stopSpot;
        const nearInvalid = isBearPut
          ? price < stopSpot && ((stopSpot - price) / price) * 100 <= 2.0
          : price > stopSpot && ((price - stopSpot) / price) * 100 <= 2.0;

        if (hitInvalid) {
          alerts.push({
            key: `opt:invalid-hit:${pos.ticker}:${pos.expiry}`,
            severity: 'CRITICAL',
            engine: 'Options Level 3',
            title: `${pos.ticker} SPREAD INVALIDATION HIT (${fmtPrice(price, 'USD')})`,
            body: `Spot ${fmtPrice(price, 'USD')} crossed invalidation ${fmtPrice(stopSpot, 'USD')} for ${pos.ticker} ${pos.expiry} spread. Cancel resting GTC TP order (${pos.tp_order?.order_id || 'check'}) FIRST, then close both legs together as ONE Combo Limit!`,
          });
        } else if (nearInvalid) {
          const dist = Math.abs(stopSpot - price);
          alerts.push({
            key: `opt:invalid-near:${pos.ticker}:${pos.expiry}`,
            severity: 'WARNING',
            engine: 'Options Level 3',
            title: `${pos.ticker} only $${dist.toFixed(2)} from spread invalidation`,
            body: `Live ${fmtPrice(price, 'USD')} (${ind.dayChangePct >= 0 ? '+' : ''}${ind.dayChangePct.toFixed(2)}%) vs invalidation ${fmtPrice(stopSpot, 'USD')}. RSI ${fmtNum(ind.rsi14)} | ADX ${fmtNum(ind.adx14)}. Prepare manual combo review if breached.`,
          });
        }
      }

      // Profit zone alert
      if (profitSpot != null) {
        const hitProfit = isBearPut ? price <= profitSpot : price >= profitSpot;
        if (hitProfit) {
          alerts.push({
            key: `opt:profit-zone:${pos.ticker}:${pos.expiry}`,
            severity: 'OPPORTUNITY',
            engine: 'Options Level 3',
            title: `${pos.ticker} in spread profit zone (${fmtPrice(price, 'USD')})`,
            body: `Spot ${fmtPrice(price, 'USD')} reached ${fmtPrice(profitSpot, 'USD')} target zone. Check if resting GTC TP (${pos.tp_order?.limit_price ?? 'n/a'}) filled and inspect short leg extrinsic value (< $0.10 rule).`,
          });
        }
      }

      // Early-assignment danger zone (short leg deeply ITM)
      if (shortLeg?.strike != null) {
        const dangerSpot = isBearPut ? shortLeg.strike - 0.50 : shortLeg.strike + 0.50;
        const inDanger = isBearPut ? price <= dangerSpot : price >= dangerSpot;
        if (inDanger) {
          alerts.push({
            key: `opt:assignment-danger:${pos.ticker}:${pos.expiry}`,
            severity: 'CRITICAL',
            engine: 'Options Level 3',
            title: `${pos.ticker} SHORT LEG ASSIGNMENT ZONE (${fmtPrice(price, 'USD')})`,
            body: `Spot ${fmtPrice(price, 'USD')} is past short ${shortLeg.strike}${shortLeg.right} buffer (${fmtPrice(dangerSpot, 'USD')}). Immediately check extrinsic value — close BOTH legs as ONE combo if < $0.10!`,
          });
        }
      }
    }

    // DTE / Mandatory early close countdown
    if (dte != null && dte <= 21) {
      alerts.push({
        key: `opt:dte21:${pos.ticker}:${pos.expiry}`,
        severity: 'CRITICAL',
        engine: 'Options Level 3',
        title: `${pos.ticker} ${pos.expiry} hit DTE <= 21 (${dte}d left)`,
        body: `Mandatory early-close rule triggered! Cancel resting GTC TP (${pos.tp_order?.order_id || 'check'}) FIRST and close both legs together as ONE Combo Limit.`,
      });
    } else if (daysToEarlyClose != null && daysToEarlyClose <= 3) {
      alerts.push({
        key: `opt:early-close:${pos.ticker}:${pos.expiry}:d${daysToEarlyClose}`,
        severity: daysToEarlyClose <= 1 ? 'CRITICAL' : 'WARNING',
        engine: 'Options Level 3',
        title: `${pos.ticker} mandatory early close in ${daysToEarlyClose}d (${pos.mandatory_early_close_date})`,
        body: `Pre-event / DTE 21 close window approaching for ${pos.ticker} ${pos.expiry} spread. Plan to cancel GTC TP (${pos.tp_order?.order_id || 'check'}) and close as one combo.`,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 3. Macro / ETF Options Opportunity Radar (ibkr-options-spreads Gate 1)
  // ---------------------------------------------------------------------------
  for (const sym of watchlist?.etf_options_universe || []) {
    const ind = indicatorsBySymbol[sym];
    if (!ind || ind.price == null || ind.sma50 == null || ind.sma200 == null || ind.adx14 == null || ind.rsi14 == null) continue;

    const isBull = ind.price > ind.sma50 && ind.price > ind.sma200 && ind.plusDi > ind.minusDi;
    const isBear = ind.price < ind.sma50 && ind.price < ind.sma200 && ind.minusDi > ind.plusDi;
    const regime = isBull ? 'BULL' : isBear ? 'BEAR' : 'MIXED';
    const hvOk = ind.hvRatio == null || ind.hvRatio <= 1.15;
    const stretchOk = ind.pctAboveSma50 == null || ind.pctAboveSma50 <= 12.0;

    etfSummaries.push({
      symbol: sym,
      price: ind.price,
      dayChangePct: ind.dayChangePct,
      regime,
      rsi14: ind.rsi14,
      adx14: ind.adx14,
      hv20: ind.hv20,
      hvRatio: ind.hvRatio,
      atr14: ind.atr14,
    });

    if (heldOptionUnderlyings.has(sym)) continue;

    const minWidth = ind.atr14 != null ? Math.max(1, Math.ceil(ind.atr14 * 0.5)) : null;

    // Debit Spreads (low/normal vol ratio <= 1.15)
    if (isBull && ind.adx14 >= 20 && ind.rsi14 >= 45 && ind.rsi14 <= 66 && hvOk && stretchOk) {
      alerts.push({
        key: `radar:etf-bull:${sym}`,
        severity: 'OPPORTUNITY',
        engine: 'ETF Options Radar',
        title: `BULL CALL candidate: ${sym} ($${ind.price.toFixed(2)})`,
        body: `Trend > SMA50 ($${ind.sma50.toFixed(2)}) & SMA200 ($${ind.sma200.toFixed(2)}), ADX ${ind.adx14.toFixed(1)}, +DI ${ind.plusDi.toFixed(1)} > -DI ${ind.minusDi.toFixed(1)}, RSI ${ind.rsi14.toFixed(1)}, HV20 ${fmtNum(ind.hv20)}% (ratio ${fmtNum(ind.hvRatio, 2)}). Min width >= $${minWidth ?? '?'}. Run analyze_spread.mjs + WarrenAI Senior Analyst 2.1.`,
      });
    } else if (isBear && ind.adx14 >= 20 && ind.rsi14 >= 32 && ind.rsi14 <= 55 && hvOk) {
      alerts.push({
        key: `radar:etf-bear:${sym}`,
        severity: 'OPPORTUNITY',
        engine: 'ETF Options Radar',
        title: `BEAR PUT candidate: ${sym} ($${ind.price.toFixed(2)})`,
        body: `Trend < SMA50 ($${ind.sma50.toFixed(2)}) & SMA200 ($${ind.sma200.toFixed(2)}), ADX ${ind.adx14.toFixed(1)}, -DI ${ind.minusDi.toFixed(1)} > +DI ${ind.plusDi.toFixed(1)}, RSI ${ind.rsi14.toFixed(1)}, HV20 ${fmtNum(ind.hv20)}% (ratio ${fmtNum(ind.hvRatio, 2)}). Min width >= $${minWidth ?? '?'}. Run analyze_spread.mjs + WarrenAI Senior Analyst 2.1.`,
      });
    }

    // Defined-Risk Credit Spreads (elevated vol: HV20 >= 25% & hvRatio >= 1.05)
    const creditVolOk = ind.hv20 != null && ind.hv20 >= 25 && ind.hvRatio != null && ind.hvRatio >= 1.05;
    if (creditVolOk && isBull && ind.adx14 >= 18 && ind.rsi14 >= 40 && ind.rsi14 <= 68) {
      alerts.push({
        key: `radar:etf-credit-bull:${sym}`,
        severity: 'OPPORTUNITY',
        engine: 'ETF Options Radar',
        title: `BULL PUT CREDIT candidate: ${sym} ($${ind.price.toFixed(2)})`,
        body: `Elevated vol HV20 ${ind.hv20.toFixed(1)}% (ratio ${ind.hvRatio.toFixed(2)}), > SMA50/200, ADX ${ind.adx14.toFixed(1)}, RSI ${ind.rsi14.toFixed(1)}. Target 30-45 DTE, >= 30% width & >= $0.75 credit (Cash >= max loss).`,
      });
    } else if (creditVolOk && isBear && ind.adx14 >= 18 && ind.rsi14 >= 32 && ind.rsi14 <= 60) {
      alerts.push({
        key: `radar:etf-credit-bear:${sym}`,
        severity: 'OPPORTUNITY',
        engine: 'ETF Options Radar',
        title: `BEAR CALL CREDIT candidate: ${sym} ($${ind.price.toFixed(2)})`,
        body: `Elevated vol HV20 ${ind.hv20.toFixed(1)}% (ratio ${ind.hvRatio.toFixed(2)}), < SMA50/200, ADX ${ind.adx14.toFixed(1)}, RSI ${ind.rsi14.toFixed(1)}. Target 30-45 DTE, >= 30% width & >= $0.75 credit (Cash >= max loss).`,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 3b. Engine 3 — 1x Unleveraged Macro / Sector ETF Radar (IBKR Cash, 0% swap)
  // ---------------------------------------------------------------------------
  for (const sym of watchlist?.engine3_macro_etfs || []) {
    const ind = indicatorsBySymbol[sym];
    if (!ind || ind.price == null || ind.sma50 == null || ind.sma200 == null || ind.adx14 == null || ind.rsi14 == null) continue;
    const pct50 = ind.pctAboveSma50;
    if (
      ind.price > ind.sma50 &&
      ind.price > ind.sma200 &&
      ind.adx14 >= 15 &&
      ind.rsi14 >= 42 &&
      ind.rsi14 <= 66 &&
      pct50 != null &&
      pct50 >= -1.0 &&
      pct50 <= 6.0
    ) {
      alerts.push({
        key: `radar:engine3:${sym}`,
        severity: 'OPPORTUNITY',
        engine: 'Engine 3 Macro ETF',
        title: `MACRO ETF (1x Cash) setup: ${sym} ($${ind.price.toFixed(2)})`,
        body: `> SMA50 ($${ind.sma50.toFixed(2)}, +${pct50.toFixed(1)}%) & > SMA200 ($${ind.sma200.toFixed(2)}), ADX ${ind.adx14.toFixed(1)}, RSI ${ind.rsi14.toFixed(1)}, HV20 ${fmtNum(ind.hv20)}%. Fit: $450-$600 IBKR Cash slot (0% swap, 1.8-2.2x ATR trail).`,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 4. Stock Watchlist & FX / Gold Tactical Radar
  // ---------------------------------------------------------------------------
  for (const item of watchlist?.stock_watchlist || []) {
    const ind = indicatorsBySymbol[item.symbol];
    if (!ind || ind.price == null) continue;
    const cur = item.currency || ind.currency || 'USD';
    const stretchNote = ind.pctAboveSma50 != null ? ` | vs50D ${ind.pctAboveSma50 >= 0 ? '+' : ''}${ind.pctAboveSma50.toFixed(1)}%` : '';

    if (item.direction === 'below' && item.trigger != null && ind.price <= item.trigger) {
      const stretched = ind.pctAboveSma50 != null && ind.pctAboveSma50 > 12;
      alerts.push({
        key: `watch:below:${item.symbol}`,
        severity: 'OPPORTUNITY',
        engine: 'Watchlist Radar',
        title: `WATCHLIST DIP: ${item.symbol} @ ${fmtPrice(ind.price, cur)} (<= ${fmtPrice(item.trigger, cur)})`,
        body: `${item.note} RSI ${fmtNum(ind.rsi14)} | ADX ${fmtNum(ind.adx14)}${stretchNote}${stretched ? ' [CAUTION: >12% above 50-DMA]' : ''}. Verify Rule #7 Pro Research before staging.`,
      });
    } else if (item.direction === 'above' && item.trigger != null && ind.price >= item.trigger) {
      alerts.push({
        key: `watch:above:${item.symbol}`,
        severity: 'OPPORTUNITY',
        engine: 'Watchlist Radar',
        title: `WATCHLIST BREAKOUT: ${item.symbol} @ ${fmtPrice(ind.price, cur)} (>= ${fmtPrice(item.trigger, cur)})`,
        body: `${item.note} RSI ${fmtNum(ind.rsi14)} | ADX ${fmtNum(ind.adx14)}${stretchNote}.`,
      });
    } else if (item.direction === 'trend_watch' && ind.sma50 != null && ind.sma200 != null) {
      // Trigger only when pulling back cleanly within 2.5% above SMA50 while above SMA200 and RSI 38-55
      const near50 = ind.price >= ind.sma50 * 0.99 && ind.price <= ind.sma50 * 1.025 && ind.price > ind.sma200;
      if (near50 && ind.rsi14 != null && ind.rsi14 >= 38 && ind.rsi14 <= 55) {
        alerts.push({
          key: `watch:pullback:${item.symbol}`,
          severity: 'OPPORTUNITY',
          engine: 'Watchlist Radar',
          title: `PULLBACK TO 50-DMA: ${item.symbol} (${fmtPrice(ind.price, cur)})`,
          body: `${item.note} Near SMA50 (${fmtPrice(ind.sma50, cur)}), > SMA200 (${fmtPrice(ind.sma200, cur)}), RSI ${fmtNum(ind.rsi14)}, ADX ${fmtNum(ind.adx14)}.`,
        });
      }
    }
  }

  for (const fx of watchlist?.fx_gold_universe || []) {
    const ind = indicatorsBySymbol[fx.symbol];
    if (!ind || ind.price == null || ind.adx14 == null || ind.rsi14 == null || ind.sma50 == null) continue;
    const dec = fx.decimals ?? 2;
    const bull = ind.price > ind.sma50 && ind.plusDi > ind.minusDi;
    const bear = ind.price < ind.sma50 && ind.minusDi > ind.plusDi;
    if ((bull || bear) && ind.adx14 >= 22 && ind.rsi14 >= 35 && ind.rsi14 <= 65) {
      alerts.push({
        key: `fx:${bull ? 'bull' : 'bear'}:${fx.symbol}`,
        severity: 'INFO',
        engine: 'FX/Gold CFD Radar',
        title: `${fx.label} ${bull ? 'BULL' : 'BEAR'} trend (${ind.price.toFixed(dec)})`,
        body: `ADX ${ind.adx14.toFixed(1)} | RSI ${ind.rsi14.toFixed(1)} | vs SMA50 (${ind.sma50.toFixed(dec)}). Colmex Israel tactical watch — verify macro calendar & spreads before staging.`,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // 5. Calendar, Stop Expiry & Earnings Watchdog
  // ---------------------------------------------------------------------------
  const notifyDays = new Set([7, 3, 2, 1, 0]);
  for (const ev of portfolioState?.upcoming_actions || []) {
    if (!ev?.date) continue;
    const diff = daysBetweenIso(todayStr, ev.date);
    if (notifyDays.has(diff)) {
      alerts.push({
        key: `cal:${ev.date}:${ev.task.slice(0, 24)}`,
        severity: diff <= 1 ? 'WARNING' : 'INFO',
        engine: 'Calendar',
        title: diff === 0 ? `TODAY (${ev.date}): Calendar action due` : `In ${diff}d (${ev.date}): Calendar action`,
        body: ev.task,
      });
    }
  }

  for (const pos of activePositions) {
    const exp = pos.protection?.expiry_date;
    if (exp) {
      const diff = daysBetweenIso(todayStr, exp);
      if (diff >= 0 && notifyDays.has(diff)) {
        alerts.push({
          key: `expiry:${pos.ticker}:${exp}:d${diff}`,
          severity: diff <= 3 ? 'CRITICAL' : 'WARNING',
          engine: 'Stop Expiry',
          title: `${pos.ticker} stop expires in ${diff}d (${exp})`,
          body: `Roll ${pos.broker.toUpperCase()} trailing stop (${pos.protection?.trail_pct ?? '?'}%) before ${exp} expiry!`,
        });
      }
    }
    if (pos.next_earnings) {
      const diff = daysBetweenIso(todayStr, pos.next_earnings);
      if (diff === 7 || diff === 3 || diff === 1) {
        alerts.push({
          key: `earn:${pos.ticker}:${pos.next_earnings}:d${diff}`,
          severity: diff <= 3 ? 'WARNING' : 'INFO',
          engine: 'Earnings',
          title: `${pos.ticker} earnings in ${diff}d (${pos.next_earnings})`,
          body: `Run pre-earnings review on ${pos.ticker} (${pos.broker.toUpperCase()}).`,
        });
      }
    }
  }

  return {
    alerts,
    snapshot: {
      todayStr,
      positionSummaries,
      optionSummaries,
      etfSummaries,
    },
  };
}

export function buildMorningDigest({ snapshot, portfolioState, alerts }) {
  const lines = [];
  lines.push(`Daily 5-Engine Market Digest — ${snapshot.todayStr}`);
  lines.push('');

  lines.push('OPEN POSITIONS:');
  for (const p of snapshot.positionSummaries) {
    const cush = p.cushionPct != null ? ` (${p.cushionPct.toFixed(1)}% above stop)` : '';
    lines.push(`- ${p.ticker} [${p.broker.toUpperCase()}]: ${fmtPrice(p.price, p.currency)} (${p.dayChangePct >= 0 ? '+' : ''}${p.dayChangePct.toFixed(2)}%) | Stop ${fmtPrice(p.stop, p.currency)}${cush} | RSI ${fmtNum(p.rsi14)}`);
  }

  if (snapshot.optionSummaries.length) {
    lines.push('');
    lines.push('OPTIONS LEVEL 3:');
    for (const o of snapshot.optionSummaries) {
      lines.push(`- ${o.ticker} ${o.expiry} (DTE ${o.dte ?? '?'} | Close by ${o.mandatoryEarlyClose ?? '?'}): spot ${fmtPrice(o.price, 'USD')} | Invalid ${fmtPrice(o.stopSpot, 'USD')} | TP ${o.tpOrder ?? fmtPrice(o.tpSpot, 'USD')}`);
    }
  }

  const trendingEtfs = snapshot.etfSummaries
    .filter((e) => e.regime !== 'MIXED' && e.adx14 >= 20)
    .sort((a, b) => b.adx14 - a.adx14)
    .slice(0, 5);
  if (trendingEtfs.length) {
    lines.push('');
    lines.push('TOP TRENDING ETFS (ADX >= 20):');
    for (const e of trendingEtfs) {
      lines.push(`- ${e.symbol}: ${e.regime} | $${e.price.toFixed(2)} | ADX ${e.adx14.toFixed(1)} | RSI ${e.rsi14.toFixed(1)} | HV20 ${fmtNum(e.hv20)}%`);
    }
  }

  const upcoming7 = (portfolioState?.upcoming_actions || [])
    .filter((ev) => {
      const d = daysBetweenIso(snapshot.todayStr, ev.date);
      return d >= 0 && d <= 7;
    });
  if (upcoming7.length) {
    lines.push('');
    lines.push('NEXT 7 DAYS:');
    for (const ev of upcoming7) {
      lines.push(`- ${ev.date}: ${ev.task}`);
    }
  }

  const activeCrit = alerts.filter((a) => a.severity === 'CRITICAL' || a.severity === 'WARNING' || a.severity === 'OPPORTUNITY');
  lines.push('');
  lines.push(`Active Trigger Count: ${activeCrit.length} (${alerts.filter((a) => a.severity === 'CRITICAL').length} critical, ${alerts.filter((a) => a.severity === 'WARNING').length} warning, ${alerts.filter((a) => a.severity === 'OPPORTUNITY').length} opportunity)`);

  return lines.join('\n');
}
