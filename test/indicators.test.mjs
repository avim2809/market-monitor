import test from 'node:test';
import assert from 'node:assert/strict';
import { sma, ema, rsiWilder, adxAndAtrWilder, historicalVolatility, computeIndicators } from '../src/indicators.mjs';
import { toYahooSymbol } from '../src/marketData.mjs';

test('toYahooSymbol maps IBKR and TASE tickers cleanly', () => {
  assert.equal(toYahooSymbol('NASDAQ:WMG'), 'WMG');
  assert.equal(toYahooSymbol('NYSE:EPAM'), 'EPAM');
  assert.equal(toYahooSymbol('TASE:KMDA'), 'KMDA.TA');
  assert.equal(toYahooSymbol('TASE:ARPT'), 'ARPT.TA');
  assert.equal(toYahooSymbol('SLV'), 'SLV');
  assert.equal(toYahooSymbol('EURUSD=X'), 'EURUSD=X');
});

test('sma and ema compute expected values on constant, linear & jump series', () => {
  assert.equal(sma([1, 2, 3, 4, 5], 5), 3);
  assert.equal(sma([1, 2], 5), null);
  assert.equal(ema([10, 10, 10, 10, 10], 5), 10);
  const ramp = Array.from({ length: 30 }, (_, i) => i + 1);
  assert.ok(Math.abs(ema(ramp, 10) - sma(ramp, 10)) < 0.05);
  const jump = [...Array(20).fill(10), 20];
  assert.ok(ema(jump, 10) > sma(jump, 10));
});

test('rsiWilder bounds cleanly on monotonic up/down series', () => {
  const up = Array.from({ length: 40 }, (_, i) => 100 + i * 2);
  const down = Array.from({ length: 40 }, (_, i) => 200 - i * 2);
  assert.equal(rsiWilder(up, 14), 100);
  assert.equal(rsiWilder(down, 14), 0);
});

test('adxAndAtrWilder detects strong uptrend vs flat market', () => {
  const trendBars = Array.from({ length: 80 }, (_, i) => ({
    open: 100 + i,
    high: 102 + i,
    low: 99.5 + i,
    close: 101 + i,
    volume: 1000,
  }));
  const res = adxAndAtrWilder(trendBars, 14);
  assert.ok(res.atr > 2 && res.atr < 3.5);
  assert.ok(res.adx > 40, `Expected high ADX in pure uptrend, got ${res.adx}`);
  assert.ok(res.plusDi > res.minusDi);
});

test('historicalVolatility and computeIndicators produce finite metrics', () => {
  const bars = Array.from({ length: 220 }, (_, i) => {
    const base = 100 + i * 0.25 + Math.sin(i / 5) * 2;
    return { timestamp: i, open: base, high: base + 1.2, low: base - 1.2, close: base + 0.1, volume: 10000 };
  });
  const hv = historicalVolatility(bars.map((b) => b.close), 20);
  assert.ok(hv > 0 && hv < 80);

  const ind = computeIndicators({ symbol: 'TEST', currency: 'USD', price: bars[bars.length - 1].close, dayChangePct: 0.5, bars });
  assert.ok(ind.sma200 != null && ind.sma50 > ind.sma200);
  assert.ok(ind.rsi14 > 0 && ind.rsi14 < 100);
  assert.ok(ind.hvRatio != null && ind.atrPct > 0);
});
