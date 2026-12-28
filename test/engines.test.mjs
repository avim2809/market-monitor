import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAllEngines, buildMorningDigest } from '../src/engines.mjs';
import { filterAndTrackAlerts, markAlertsSent } from '../src/stateStore.mjs';
import { mapAiTradingAlerts } from '../src/aiTradingBridge.mjs';

test('evaluateAllEngines flags stop breach, KMDA breakeven lock, SLV danger, and DTE 21', () => {
  const portfolioState = {
    active_positions: [
      {
        broker: 'ibkr',
        ticker: 'NASDAQ:WMG',
        currency: 'USD',
        avg_cost_incl_fee: 33.28,
        protection: { current_stop: 31.59, trail_pct: 7.5 },
        targets: { tp1: 39.45, tp2: 40.50 },
        next_earnings: '2027-02-11',
      },
      {
        broker: 'psagot',
        ticker: 'TASE:KMDA',
        currency: 'ILA',
        avg_cost_incl_fee: 2872.81,
        protection: { current_trigger_ila: 2812.32, trail_pct: 7.0, expiry_date: '2027-01-31' },
        targets: { tp1: 3400, tp2: 3940 },
        next_earnings: '2027-03-17',
      },
      {
        broker: 'ibkr',
        instrument_type: 'vertical_debit_spread',
        strategy: 'bear_put_debit_spread',
        ticker: 'SLV',
        expiry: '2027-02-19',
        legs: [{ action: 'BUY', strike: 37, right: 'P' }, { action: 'SELL', strike: 34, right: 'P' }],
        stop_invalidation_spot: 38.90,
        profit_zone_alert_spot: 34.50,
        mandatory_early_close_date: '2027-01-26',
        tp_order: { order_id: '709593161', limit_price: 1.95, status: 'Submitted' },
      },
    ],
    upcoming_actions: [{ date: '2027-01-29', task: 'Hard close SLV' }],
  };

  const watchlist = {
    etf_options_universe: ['XLE', 'SLV'],
    fx_gold_universe: [],
    stock_watchlist: [{ symbol: 'PGNY', currency: 'USD', direction: 'below', trigger: 35.60, note: 'Pullback' }],
  };

  const indicatorsBySymbol = {
    WMG: { price: 31.40, dayChangePct: -2.0, rsi14: 38, adx14: 24, currency: 'USD' },
    'KMDA.TA': { price: 3100, dayChangePct: 2.5, rsi14: 62, adx14: 28, currency: 'ILA' },
    SLV: { price: 38.95, dayChangePct: 1.8, rsi14: 48, adx14: 22, currency: 'USD' },
    XLE: { price: 62.0, dayChangePct: 1.1, sma50: 59.0, sma200: 56.0, rsi14: 58, adx14: 26, plusDi: 28, minusDi: 14, atr14: 1.8, hv20: 22, hvRatio: 0.95, pctAboveSma50: 5.1, currency: 'USD' },
    PGNY: { price: 35.20, dayChangePct: -1.5, rsi14: 41, adx14: 19, pctAboveSma50: -3.2, currency: 'USD' },
  };

  const { alerts, snapshot } = evaluateAllEngines({
    portfolioState,
    watchlist,
    indicatorsBySymbol,
    now: new Date('2027-01-29T10:00:00Z'),
    tz: 'Asia/Jerusalem',
  });

  const keys = new Set(alerts.map((a) => a.key));
  assert.ok(keys.has('pos:stop-hit:NASDAQ:WMG'));
  assert.ok(keys.has('pos:be-lock:TASE:KMDA'));
  assert.ok(keys.has('opt:invalid-hit:SLV:2027-02-19'));
  assert.ok(keys.has('opt:dte21:SLV:2027-02-19'));
  assert.ok(keys.has('radar:etf-bull:XLE'));
  assert.ok(!keys.has('radar:etf-bull:SLV'), 'Must skip already-held option underlying SLV');
  assert.ok(keys.has('watch:below:PGNY'));
  assert.ok(keys.has('expiry:TASE:KMDA:2027-01-31:d2'));

  const digest = buildMorningDigest({ snapshot, portfolioState, alerts });
  assert.match(digest, /SLV 2027-02-19/);
  assert.match(digest, /NASDAQ:WMG/);
});

test('filterAndTrackAlerts enforces cooldown and clears resolved keys', () => {
  const state = { sentAt: {}, lastDigestDate: null };
  const a1 = [{ key: 'k1', severity: 'WARNING', title: 't', body: 'b', engine: 'e' }];

  const first = filterAndTrackAlerts(a1, state, 6, 1000);
  assert.equal(first.length, 1);
  markAlertsSent(first, state, 1000);

  // Within cooldown
  assert.equal(filterAndTrackAlerts(a1, state, 6, 1000 + 3600 * 1000).length, 0);
  // Resolved clears key
  assert.equal(filterAndTrackAlerts([], state, 6, 1000 + 3600 * 1000).length, 0);
  assert.equal(state.sentAt.k1, undefined);
  // Re-triggered fires immediately
  assert.equal(filterAndTrackAlerts(a1, state, 6, 1000 + 3600 * 1000 + 10).length, 1);
});

test('mapAiTradingAlerts normalizes PatternScanner matches and critical/warning live alerts', () => {
  const nowMs = Date.parse('2026-12-25T12:00:00Z');
  const alerts = mapAiTradingAlerts({
    patternsPayload: {
      items: [
        { symbol: 'MSFT', pattern: 'Cup and Handle', direction: 'bullish', confidence: 0.82, detected_at: '2026-12-25T08:00:00Z' },
        { symbol: 'LOW', pattern: 'Flag', direction: 'bullish', confidence: 0.50, detected_at: '2026-12-25T08:00:00Z' }, // below 0.70
        { symbol: 'OLD', pattern: 'Wedge', direction: 'bearish', confidence: 0.90, detected_at: '2026-12-20T08:00:00Z' }, // >24h old
      ],
    },
    liveAlertsPayload: {
      alerts: [
        { id: 'ks-1', severity: 'critical', title: 'Kill Switch Tripped', message: 'Drawdown limit reached', timestamp: '2026-12-25T11:30:00Z' },
        { id: 'ok-1', severity: 'info', message: 'Heartbeat ok', timestamp: '2026-12-25T11:55:00Z' },
      ],
    },
    minPatternConfidence: 0.70,
    maxAgeHours: 24,
    nowMs,
  });

  assert.equal(alerts.length, 2);
  assert.equal(alerts[0].severity, 'OPPORTUNITY');
  assert.match(alerts[0].title, /MSFT/);
  assert.equal(alerts[1].severity, 'CRITICAL');
  assert.match(alerts[1].title, /Kill Switch/);
});

test('evaluateAllEngines flags Bear Call Credit (high vol) and Engine 3 Macro ETF (UUP)', () => {
  const { alerts } = evaluateAllEngines({
    portfolioState: { active_positions: [], upcoming_actions: [] },
    watchlist: {
      etf_options_universe: ['XLK'],
      engine3_macro_etfs: ['UUP'],
      fx_gold_universe: [],
      stock_watchlist: [],
    },
    indicatorsBySymbol: {
      XLK: { price: 167.5, dayChangePct: -1.0, sma50: 170.0, sma200: 175.0, rsi14: 50, adx14: 22, plusDi: 16, minusDi: 28, atr14: 3.5, hv20: 38.0, hvRatio: 1.15, pctAboveSma50: -1.5, currency: 'USD' },
      UUP: { price: 29.68, dayChangePct: 0.2, sma50: 29.50, sma200: 28.90, rsi14: 46, adx14: 19, plusDi: 22, minusDi: 18, atr14: 0.35, hv20: 11.8, hvRatio: 0.95, pctAboveSma50: 0.6, currency: 'USD' },
    },
    now: new Date('2026-12-28T12:00:00Z'),
    tz: 'Asia/Jerusalem',
  });
  const keys = new Set(alerts.map((a) => a.key));
  assert.ok(keys.has('radar:etf-credit-bear:XLK'));
  assert.ok(keys.has('radar:engine3:UUP'));
});
