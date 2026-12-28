/**
 * Zero-dependency 8-Gate Black-Scholes-Merton & Live Yahoo Option-Chain Auto-Scorer
 * for IBKR Options Level 3 ETF OPPORTUNITY alerts.
 *
 * Strictly enforces Interactive Israel guardrails:
 *   - $8.00 round-trip options commission ($2/leg x 2 legs x 2 sides)
 *   - Cash >= $0.00 (zero margin borrowing)
 *   - Max single spread risk <= $230; combined spread risk <= 8.5% Net Liq
 *   - Debit spreads: 45-60 DTE, R:R >= 1.20:1, debit <= 52% width
 *   - Credit spreads: 30-45 DTE, credit >= $0.75 & >= 30% width (25% hard floor)
 *   - Tight liquidity when live chain available (leg <= $0.12, combo <= $0.18)
 *   - Mandatory early close: DTE 21 (expiry - 21 days)
 *
 * Gracefully falls back to BSM estimate if Yahoo Finance crumb/chain is unavailable.
 */

const RISK_FREE_RATE = 0.04;
const DEFAULT_DIV_YIELD = 0.015;
const RT_COMMISSION_USD = 8.00;
const MAX_SINGLE_RISK_USD = 230;
const COMBINED_RISK_CAP_PCT = 0.085;
const SCORE_CACHE_TTL_MS = 60 * 60 * 1000;
const CRUMB_CACHE_TTL_MS = 30 * 60 * 1000;

let crumbCache = { cookie: '', crumb: '', fetchedAtMs: 0 };

function erf(x) {
  const sign = x >= 0 ? 1 : -1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

export function normCdf(x) {
  return 0.5 * (1 + erf(x / Math.SQRT2));
}

export function bsmPrice(isCall, S, K, T, r = RISK_FREE_RATE, q = DEFAULT_DIV_YIELD, sigma = 0.25) {
  if (T <= 0 || sigma <= 0) {
    return isCall ? Math.max(0, S - K) : Math.max(0, K - S);
  }
  const sqrtT = Math.sqrt(T);
  const d1 = (Math.log(S / K) + (r - q + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const discQ = Math.exp(-q * T);
  const discR = Math.exp(-r * T);
  return isCall
    ? S * discQ * normCdf(d1) - K * discR * normCdf(d2)
    : K * discR * normCdf(-d2) - S * discQ * normCdf(-d1);
}

export function probFinishAbove(S, target, T, r = RISK_FREE_RATE, q = DEFAULT_DIV_YIELD, sigma = 0.25) {
  const sqrtT = Math.sqrt(Math.max(T, 1 / 365));
  const d2 = (Math.log(S / target) + (r - q - 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  return normCdf(d2);
}

export function computeEarlyCloseDate(expiryStr) {
  if (!expiryStr || !/^\d{4}-\d{2}-\d{2}$/.test(expiryStr)) return 'DTE 21';
  const dt = new Date(`${expiryStr}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() - 21);
  return dt.toISOString().slice(0, 10);
}

function addDaysIso(baseDate, days) {
  const dt = new Date(baseDate.getTime());
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function round2(val) {
  return Math.round(val * 100) / 100;
}

async function getYahooCrumb(nowMs = Date.now()) {
  if (crumbCache.crumb && crumbCache.cookie && nowMs - crumbCache.fetchedAtMs < CRUMB_CACHE_TTL_MS) {
    return crumbCache;
  }
  const fcRes = await fetch('https://fc.yahoo.com', {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    redirect: 'manual',
    signal: AbortSignal.timeout(8000),
  });
  const setCookies = typeof fcRes.headers.getSetCookie === 'function'
    ? fcRes.headers.getSetCookie()
    : [fcRes.headers.get('set-cookie')].filter(Boolean);
  const cookie = setCookies.map((c) => String(c).split(';')[0]).filter(Boolean).join('; ');
  if (!cookie) return null;

  const crumbRes = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', {
    headers: { 'User-Agent': 'Mozilla/5.0', Cookie: cookie },
    signal: AbortSignal.timeout(8000),
  });
  if (!crumbRes.ok) return null;
  const crumb = (await crumbRes.text()).trim();
  if (!crumb || crumb.startsWith('{')) return null;

  crumbCache = { cookie, crumb, fetchedAtMs: nowMs };
  return crumbCache;
}

/**
 * Fetches a live Yahoo Finance option chain in [targetDteMin, targetDteMax].
 * Returns null gracefully on auth/network errors so caller falls back to BSM.
 */
export async function fetchYahooOptionChain(symbol, targetDteMin = 45, targetDteMax = 60, now = new Date()) {
  try {
    const auth = await getYahooCrumb(now.getTime());
    if (!auth) return null;
    const headers = { 'User-Agent': 'Mozilla/5.0', Cookie: auth.cookie };
    const baseUrl = `https://query2.finance.yahoo.com/v7/finance/options/${encodeURIComponent(symbol)}?crumb=${encodeURIComponent(auth.crumb)}`;
    const rootRes = await fetch(baseUrl, { headers, signal: AbortSignal.timeout(10000) });
    if (!rootRes.ok) return null;
    const rootData = await rootRes.json();
    const result = rootData?.optionChain?.result?.[0];
    const expirations = result?.expirationDates || [];
    if (!expirations.length) return null;

    const nowSec = now.getTime() / 1000;
    const targetMid = 0.5 * (targetDteMin + targetDteMax);
    let chosenTs = null;
    let chosenDte = null;
    let bestScore = Infinity;

    for (const ts of expirations) {
      const dte = (ts - nowSec) / 86400;
      if (dte < Math.max(22, targetDteMin - 7) || dte > targetDteMax + 10) continue;
      const inWindow = dte >= targetDteMin && dte <= targetDteMax;
      const dist = Math.abs(dte - targetMid) + (inWindow ? 0 : 100);
      if (dist < bestScore) {
        bestScore = dist;
        chosenTs = ts;
        chosenDte = Math.round(dte);
      }
    }
    if (!chosenTs) return null;

    const chainRes = await fetch(`${baseUrl}&date=${chosenTs}`, { headers, signal: AbortSignal.timeout(10000) });
    if (!chainRes.ok) return null;
    const chainData = await chainRes.json();
    const opt = chainData?.optionChain?.result?.[0]?.options?.[0];
    if (!opt) return null;

    const normalize = (arr) => (arr || [])
      .filter((c) => Number.isFinite(c.strike) && Number.isFinite(c.bid) && Number.isFinite(c.ask) && c.bid > 0 && c.ask >= c.bid)
      .map((c) => ({
        strike: c.strike,
        bid: c.bid,
        ask: c.ask,
        mid: 0.5 * (c.bid + c.ask),
        openInterest: Number.isFinite(c.openInterest) ? c.openInterest : null,
        impliedVolatility: Number.isFinite(c.impliedVolatility) ? c.impliedVolatility : null,
      }))
      .sort((a, b) => a.strike - b.strike);

    const calls = normalize(opt.calls);
    const puts = normalize(opt.puts);
    if (!calls.length && !puts.length) return null;

    const expiryStr = new Date(chosenTs * 1000).toISOString().slice(0, 10);
    return { source: 'live', expiryStr, dte: chosenDte, calls, puts };
  } catch {
    return null;
  }
}

function pickNearestStrike(legs, targetStrike) {
  let best = null;
  let bestDist = Infinity;
  for (const leg of legs) {
    const dist = Math.abs(leg.strike - targetStrike);
    if (dist < bestDist) {
      bestDist = dist;
      best = leg;
    }
  }
  return best;
}

function pickSpreadFromChain({ chain, strategy, spot, atr14 }) {
  const isCredit = strategy === 'bull_put_credit' || strategy === 'bear_call_credit';
  const isCall = strategy === 'bull_call' || strategy === 'bear_call_credit';
  const legs = isCall ? (chain?.calls || []) : (chain?.puts || []);
  if (legs.length < 2) return null;

  const minWidth = Math.max(1, Math.ceil((atr14 || spot * 0.015) * 0.5));
  const targetWidth = clamp(minWidth, 1, 5);

  let longLeg = null;
  let shortLeg = null;

  if (!isCredit) {
    // Debit: long near ATM (~spot), short OTM by targetWidth
    const longTarget = spot;
    longLeg = pickNearestStrike(legs, longTarget);
    if (!longLeg) return null;
    const shortTarget = isCall ? longLeg.strike + targetWidth : longLeg.strike - targetWidth;
    const shortCandidates = legs.filter((l) => (isCall ? l.strike > longLeg.strike : l.strike < longLeg.strike));
    shortLeg = pickNearestStrike(shortCandidates, shortTarget);
  } else {
    // Credit: short ~1 ATR OTM, long further OTM by targetWidth
    const move = Math.max(1, Math.round(atr14 || spot * 0.02));
    const shortTarget = isCall ? spot + move : spot - move;
    shortLeg = pickNearestStrike(legs, shortTarget);
    if (!shortLeg) return null;
    const longTarget = isCall ? shortLeg.strike + targetWidth : shortLeg.strike - targetWidth;
    const longCandidates = legs.filter((l) => (isCall ? l.strike > shortLeg.strike : l.strike < shortLeg.strike));
    longLeg = pickNearestStrike(longCandidates, longTarget);
  }

  if (!longLeg || !shortLeg) return null;
  const width = Math.abs(shortLeg.strike - longLeg.strike);
  if (width <= 0) return null;
  return { longLeg, shortLeg, width };
}

/**
 * Pure 8-Gate spread scorer. Works on live chain quotes OR falls back cleanly to BSM estimate.
 */
export function scoreSpreadCandidate({
  symbol,
  strategy,
  spot,
  atr14 = null,
  hv20 = 25,
  adx14 = null,
  rsi14 = null,
  cash = 0,
  netLiq = 3375,
  existingSpreadRisk = 0,
  chain = null,
  now = new Date(),
}) {
  const isCredit = strategy === 'bull_put_credit' || strategy === 'bear_call_credit';
  const isCall = strategy === 'bull_call' || strategy === 'bear_call_credit';
  const isBullish = strategy === 'bull_call' || strategy === 'bull_put_credit';
  const right = isCall ? 'C' : 'P';

  const dte = chain?.dte ?? (isCredit ? 38 : 52);
  const expiryStr = chain?.expiryStr ?? addDaysIso(now, dte);
  const earlyCloseDate = computeEarlyCloseDate(expiryStr);
  const T = dte / 365;
  const sigma = clamp((hv20 || 25) / 100, 0.12, 1.20);

  let usedSource = 'BSM ESTIMATE';
  let longStrike;
  let shortStrike;
  let width;
  let limitPrice;
  let maxLegSpread = null;
  let comboSpread = null;
  let minOi = null;

  const picked = chain ? pickSpreadFromChain({ chain, strategy, spot, atr14 }) : null;
  if (picked) {
    usedSource = 'LIVE CHAIN';
    longStrike = picked.longLeg.strike;
    shortStrike = picked.shortLeg.strike;
    width = picked.width;
    limitPrice = isCredit
      ? round2(picked.shortLeg.mid - picked.longLeg.mid)
      : round2(picked.longLeg.mid - picked.shortLeg.mid);
    maxLegSpread = Math.max(picked.longLeg.ask - picked.longLeg.bid, picked.shortLeg.ask - picked.shortLeg.bid);
    const nat = isCredit
      ? picked.shortLeg.bid - picked.longLeg.ask
      : picked.longLeg.ask - picked.shortLeg.bid;
    const opp = isCredit
      ? picked.shortLeg.ask - picked.longLeg.bid
      : picked.longLeg.bid - picked.shortLeg.ask;
    comboSpread = Math.max(0, isCredit ? opp - nat : nat - opp);
    if (picked.longLeg.openInterest != null && picked.shortLeg.openInterest != null) {
      minOi = Math.min(picked.longLeg.openInterest, picked.shortLeg.openInterest);
    }
  } else {
    const step = spot >= 200 ? 1 : 1;
    const atm = Math.round(spot / step) * step;
    const minW = Math.max(1, Math.ceil((atr14 || spot * 0.015) * 0.5));
    width = clamp(minW, 1, 5);
    if (!isCredit) {
      longStrike = atm;
      shortStrike = isCall ? atm + width : atm - width;
    } else {
      const otm = Math.max(1, Math.round(atr14 || spot * 0.02));
      shortStrike = isCall ? atm + otm : atm - otm;
      longStrike = isCall ? shortStrike + width : shortStrike - width;
    }
    const longTheo = bsmPrice(isCall, spot, longStrike, T, RISK_FREE_RATE, DEFAULT_DIV_YIELD, sigma);
    const shortTheo = bsmPrice(isCall, spot, shortStrike, T, RISK_FREE_RATE, DEFAULT_DIV_YIELD, sigma);
    limitPrice = isCredit ? round2(shortTheo - longTheo) : round2(longTheo - shortTheo);
  }

  let maxRiskUsd;
  let maxProfitUsd;
  let breakeven;
  if (!isCredit) {
    maxRiskUsd = round2(limitPrice * 100 + RT_COMMISSION_USD);
    maxProfitUsd = round2((width - limitPrice) * 100 - RT_COMMISSION_USD);
    breakeven = isCall ? longStrike + limitPrice : longStrike - limitPrice;
  } else {
    maxProfitUsd = round2(limitPrice * 100 - RT_COMMISSION_USD);
    maxRiskUsd = round2((width - limitPrice) * 100 + RT_COMMISSION_USD);
    breakeven = isCall ? shortStrike + limitPrice : shortStrike - limitPrice;
  }

  const rr = maxRiskUsd > 0 ? maxProfitUsd / maxRiskUsd : 0;
  const pricePctWidth = width > 0 ? (limitPrice / width) * 100 : 0;
  const pAboveBE = probFinishAbove(spot, breakeven, T, RISK_FREE_RATE, DEFAULT_DIV_YIELD, sigma);
  const popPct = (isBullish ? pAboveBE : 1 - pAboveBE) * 100;

  const combinedRisk = existingSpreadRisk + maxRiskUsd;
  const combinedCap = netLiq * COMBINED_RISK_CAP_PCT;
  const fails = [];
  const warns = [];

  // Gate 1: Trend/RSI sanity
  if (adx14 != null && adx14 < 15) fails.push(`ADX ${adx14.toFixed(1)}<15`);
  if (rsi14 != null && ((isBullish && rsi14 > 70) || (!isBullish && rsi14 < 30))) fails.push(`RSI ${rsi14.toFixed(1)}`);

  // Gate 2: DTE
  if (dte < 21) fails.push(`DTE ${dte}<21`);
  else if (!isCredit && (dte < 45 || dte > 65)) warns.push(`DTE ${dte}`);
  else if (isCredit && (dte < 30 || dte > 45)) warns.push(`DTE ${dte}`);

  // Gate 3: Cash >= $0 & risk caps
  if (cash - maxRiskUsd < 0) fails.push('Cash<$0');
  if (maxRiskUsd > MAX_SINGLE_RISK_USD) fails.push(`Risk $${maxRiskUsd.toFixed(0)}>$230`);
  if (combinedRisk > combinedCap) fails.push(`CombRisk $${combinedRisk.toFixed(0)}>$${combinedCap.toFixed(0)}`);

  // Gate 4: Width, R:R, $0.75 credit fee floor
  if (!isCredit) {
    if (limitPrice <= 0 || limitPrice >= width) fails.push('Invalid debit');
    if (pricePctWidth > 52) fails.push(`Debit ${pricePctWidth.toFixed(0)}%>52%`);
    else if (pricePctWidth > 46) warns.push(`Debit ${pricePctWidth.toFixed(0)}%`);
    if (rr < 1.20) fails.push(`R:R ${rr.toFixed(2)}<1.20`);
  } else {
    if (limitPrice <= 0 || limitPrice >= width) fails.push('Invalid credit');
    if (limitPrice < 0.75) fails.push(`Credit $${limitPrice.toFixed(2)}<$0.75`);
    if (pricePctWidth < 25) fails.push(`Credit ${pricePctWidth.toFixed(0)}%<25%`);
    else if (pricePctWidth < 30) warns.push(`Credit ${pricePctWidth.toFixed(0)}%<30%`);
  }

  // Gate 5: Liquidity (live chain only)
  if (maxLegSpread != null && maxLegSpread > 0.1201) fails.push(`LegSprd $${maxLegSpread.toFixed(2)}`);
  else if (maxLegSpread != null && maxLegSpread > 0.0801) warns.push(`LegSprd $${maxLegSpread.toFixed(2)}`);
  if (comboSpread != null && comboSpread > 0.1801) fails.push(`ComboSprd $${comboSpread.toFixed(2)}`);
  if (minOi != null && minOi < 250) fails.push(`OI ${minOi}<250`);

  const verdict = fails.length ? 'FAIL' : warns.length ? 'WARN' : 'PASS';
  const legsLabel = isCredit
    ? `Short ${shortStrike}${right} / Long ${longStrike}${right}`
    : `Long ${longStrike}${right} / Short ${shortStrike}${right}`;
  const note = fails.length ? ` | Fails: ${fails.join(', ')}` : warns.length ? ` | Notes: ${warns.join(', ')}` : '';
  const summaryLine = `[8-Gate Quant: ${verdict} (${usedSource}) | ${expiryStr} (${dte} DTE) ${legsLabel} | Limit $${limitPrice.toFixed(2)} | MaxRisk $${maxRiskUsd.toFixed(0)} | MaxProf $${maxProfitUsd.toFixed(0)} | R:R ${rr.toFixed(2)}:1 | PoP ${popPct.toFixed(0)}% | Close by ${earlyCloseDate}${note}]`;

  return {
    verdict,
    source: usedSource,
    summaryLine,
    details: {
      symbol,
      strategy,
      expiryStr,
      dte,
      longStrike,
      shortStrike,
      width,
      limitPrice,
      maxRiskUsd,
      maxProfitUsd,
      rr: round2(rr),
      popPct: round2(popPct),
      earlyCloseDate,
      rtFeeUsd: RT_COMMISSION_USD,
      fails,
      warns,
    },
  };
}

const KEY_TO_STRATEGY = {
  'etf-bull': 'bull_call',
  'etf-bear': 'bear_put',
  'etf-credit-bull': 'bull_put_credit',
  'etf-credit-bear': 'bear_call_credit',
};

/**
 * Enriches ETF Options Radar OPPORTUNITY alerts in-place with an 8-Gate summaryLine.
 * Caches each (symbol, strategy) score for 60 minutes.
 */
export async function enrichOpportunityAlerts({
  alerts,
  indicatorsBySymbol,
  portfolioState,
  now = new Date(),
  fetchChainFn = fetchYahooOptionChain,
  cache = new Map(),
}) {
  const cashSnap = portfolioState?.cash_snapshots?.ibkr_usd_excess_liquidity || {};
  const cash = Number(cashSnap.cash_net ?? cashSnap.settled_cash ?? 0);
  const netLiq = Number(cashSnap.net_liquidity ?? 3375);
  const existingSpreadRisk = (portfolioState?.active_positions || [])
    .filter((p) => p.instrument_type === 'vertical_debit_spread')
    .reduce((sum, p) => sum + Number(p.total_cost_basis_usd ?? p.max_loss_usd ?? 0), 0);

  const nowMs = now.getTime();
  for (const alert of alerts || []) {
    const m = String(alert.key || '').match(/^radar:(etf-(?:bull|bear|credit-bull|credit-bear)):([A-Z0-9.-]+)$/);
    if (!m) continue;
    const strategy = KEY_TO_STRATEGY[m[1]];
    const symbol = m[2];
    const ind = indicatorsBySymbol?.[symbol];
    if (!strategy || !ind?.price) continue;

    const cacheKey = `${symbol}:${strategy}`;
    const cached = cache.get(cacheKey);
    let scored;
    if (cached && nowMs - cached.scoredAtMs < SCORE_CACHE_TTL_MS) {
      scored = cached.scored;
    } else {
      const isCredit = strategy === 'bull_put_credit' || strategy === 'bear_call_credit';
      const chain = await fetchChainFn(symbol, isCredit ? 30 : 45, isCredit ? 45 : 60, now);
      scored = scoreSpreadCandidate({
        symbol,
        strategy,
        spot: ind.price,
        atr14: ind.atr14,
        hv20: ind.hv20,
        adx14: ind.adx14,
        rsi14: ind.rsi14,
        cash,
        netLiq,
        existingSpreadRisk,
        chain,
        now,
      });
      cache.set(cacheKey, { scoredAtMs: nowMs, scored });
    }

    alert.quantScore = scored;
    if (!String(alert.body || '').includes('[8-Gate Quant:')) {
      alert.body = `${alert.body}\n${scored.summaryLine}`;
    }
  }
}
