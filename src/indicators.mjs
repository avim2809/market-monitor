/**
 * Pure, zero-dependency Wilder-smoothed technical indicators.
 */

export function sma(values, period) {
  if (!Array.isArray(values) || values.length < period || period <= 0) return null;
  let sum = 0;
  for (let i = values.length - period; i < values.length; i++) sum += values[i];
  return sum / period;
}

export function ema(values, period) {
  if (!Array.isArray(values) || values.length < period || period <= 0) return null;
  const k = 2 / (period + 1);
  let val = 0;
  for (let i = 0; i < period; i++) val += values[i];
  val /= period;
  for (let i = period; i < values.length; i++) {
    val = values[i] * k + val * (1 - k);
  }
  return val;
}

/**
 * Wilder's RSI(14).
 */
export function rsiWilder(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length <= period) return null;
  let gains = 0;
  let losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff >= 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }

  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/**
 * Wilder's ATR(14) & ADX(14) with +DI(14) and -DI(14).
 */
export function adxAndAtrWilder(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length < period * 2 + 1) {
    return { atr: null, adx: null, plusDi: null, minusDi: null };
  }

  const trs = [];
  const plusDms = [];
  const minusDms = [];

  for (let i = 1; i < bars.length; i++) {
    const curr = bars[i];
    const prev = bars[i - 1];
    const upMove = curr.high - prev.high;
    const downMove = prev.low - curr.low;
    const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
    const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;
    const tr = Math.max(
      curr.high - curr.low,
      Math.abs(curr.high - prev.close),
      Math.abs(curr.low - prev.close),
    );
    trs.push(tr);
    plusDms.push(plusDm);
    minusDms.push(minusDm);
  }

  let trSmooth = 0;
  let plusSmooth = 0;
  let minusSmooth = 0;
  for (let i = 0; i < period; i++) {
    trSmooth += trs[i];
    plusSmooth += plusDms[i];
    minusSmooth += minusDms[i];
  }

  const dxs = [];
  let plusDi = 0;
  let minusDi = 0;

  for (let i = period; i < trs.length; i++) {
    if (i > period) {
      trSmooth = trSmooth - trSmooth / period + trs[i];
      plusSmooth = plusSmooth - plusSmooth / period + plusDms[i];
      minusSmooth = minusSmooth - minusSmooth / period + minusDms[i];
    }
    plusDi = trSmooth > 0 ? (100 * plusSmooth) / trSmooth : 0;
    minusDi = trSmooth > 0 ? (100 * minusSmooth) / trSmooth : 0;
    const diSum = plusDi + minusDi;
    dxs.push(diSum > 0 ? (100 * Math.abs(plusDi - minusDi)) / diSum : 0);
  }

  const atr = trSmooth / period;
  if (dxs.length < period) {
    return { atr, adx: null, plusDi, minusDi };
  }

  let adx = 0;
  for (let i = 0; i < period; i++) adx += dxs[i];
  adx /= period;
  for (let i = period; i < dxs.length; i++) {
    adx = (adx * (period - 1) + dxs[i]) / period;
  }

  return { atr, adx, plusDi, minusDi };
}

/**
 * Annualized Historical Volatility (log returns, sqrt(252)) in percent.
 */
export function historicalVolatility(closes, period = 20) {
  if (!Array.isArray(closes) || closes.length < period + 1) return null;
  const rets = [];
  for (let i = closes.length - period; i < closes.length; i++) {
    if (closes[i - 1] <= 0 || closes[i] <= 0) return null;
    rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1 || 1);
  return Math.sqrt(variance) * Math.sqrt(252) * 100;
}

export function computeIndicators(series) {
  const bars = series?.bars || [];
  const closes = bars.map((b) => b.close);
  const price = Number.isFinite(series?.price) ? series.price : closes[closes.length - 1] ?? null;

  const sma20 = sma(closes, 20);
  const sma50 = sma(closes, 50);
  const sma200 = sma(closes, 200);
  const ema20 = ema(closes, 20);
  const ema50 = ema(closes, 50);
  const rsi14 = rsiWilder(closes, 14);
  const { atr, adx, plusDi, minusDi } = adxAndAtrWilder(bars, 14);
  const hv20 = historicalVolatility(closes, 20);
  const hv60 = historicalVolatility(closes, 60);

  const high52w = bars.length ? Math.max(...bars.map((b) => b.high)) : null;
  const low52w = bars.length ? Math.min(...bars.map((b) => b.low)) : null;
  const atrPct = atr != null && price > 0 ? (atr / price) * 100 : null;
  const hvRatio = hv20 != null && hv60 != null && hv60 > 0 ? hv20 / hv60 : null;
  const pctAboveSma50 = sma50 != null && sma50 > 0 && price != null ? ((price - sma50) / sma50) * 100 : null;

  return {
    price,
    dayChangePct: series?.dayChangePct ?? 0,
    currency: series?.currency || 'USD',
    sma20,
    sma50,
    sma200,
    ema20,
    ema50,
    rsi14,
    atr14: atr,
    atrPct,
    adx14: adx,
    plusDi,
    minusDi,
    hv20,
    hv60,
    hvRatio,
    pctAboveSma50,
    high52w,
    low52w,
    barCount: bars.length,
  };
}
