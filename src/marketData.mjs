const YAHOO_HOSTS = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
const USER_AGENT = 'Mozilla/5.0';

/**
 * Map portfolio tickers (e.g., NASDAQ:WMG, TASE:KMDA) to Yahoo Finance symbols.
 */
export function toYahooSymbol(ticker) {
  if (!ticker) return null;
  const clean = String(ticker).trim();
  if (clean.includes(':')) {
    const [exchange, sym] = clean.split(':', 2);
    const ex = exchange.toUpperCase();
    if (ex === 'TASE') return sym.toUpperCase().endsWith('.TA') ? sym.toUpperCase() : `${sym.toUpperCase()}.TA`;
    return sym.toUpperCase();
  }
  return clean;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fetch 1Y daily OHLCV bars from Yahoo Finance v8 chart API with host failover & retry.
 */
export async function fetchQuoteSeries(symbol) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const host of YAHOO_HOSTS) {
      const url = `${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=1y&interval=1d&includePrePost=false`;
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          signal: AbortSignal.timeout(12000),
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const json = await res.json();
        const result = json?.chart?.result?.[0];
        if (!result) {
          throw new Error(json?.chart?.error?.description || 'Empty chart result');
        }
        const meta = result.meta || {};
        const timestamps = result.timestamp || [];
        const q = result.indicators?.quote?.[0] || {};
        const isTaSymbol = symbol.toUpperCase().endsWith('.TA');
        const rawCurrency = (meta.currency || '').toUpperCase();
        // Yahoo sometimes reports Israeli stocks in ILS instead of ILA (agorot). Normalize .TA to ILA.
        const scaleToIla = isTaSymbol && rawCurrency === 'ILS' ? 100 : 1;
        const currency = isTaSymbol && rawCurrency === 'ILS' ? 'ILA' : (rawCurrency || 'USD');

        const bars = [];
        for (let i = 0; i < timestamps.length; i++) {
          const o = q.open?.[i];
          const h = q.high?.[i];
          const l = q.low?.[i];
          const c = q.close?.[i];
          const v = q.volume?.[i] ?? 0;
          if (h == null || l == null || c == null) continue;
          bars.push({
            timestamp: timestamps[i],
            open: (o ?? c) * scaleToIla,
            high: h * scaleToIla,
            low: l * scaleToIla,
            close: c * scaleToIla,
            volume: v,
          });
        }

        const price = (meta.regularMarketPrice ?? bars[bars.length - 1]?.close) * scaleToIla;
        const prevClose = (meta.chartPreviousClose ?? meta.previousClose ?? bars[bars.length - 2]?.close ?? price) * scaleToIla;
        const dayChangePct = bars.length >= 2 && bars[bars.length - 2].close > 0
          ? ((price - bars[bars.length - 2].close) / bars[bars.length - 2].close) * 100
          : prevClose > 0 ? ((price - prevClose) / prevClose) * 100 : 0;

        return {
          symbol,
          currency,
          price,
          prevClose,
          dayChangePct,
          marketTime: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
          bars,
        };
      } catch (err) {
        lastErr = err;
      }
    }
    if (attempt === 0) await sleep(600);
  }
  throw new Error(`Failed to fetch ${symbol}: ${lastErr?.message || 'unknown error'}`);
}

/**
 * Fetch a deduplicated list of symbols with bounded concurrency.
 */
export async function fetchManyQuotes(symbols, concurrency = 2) {
  const unique = [...new Set(symbols.filter(Boolean))];
  const quotes = {};
  const errors = [];
  let idx = 0;

  async function worker() {
    while (idx < unique.length) {
      const symbol = unique[idx++];
      try {
        quotes[symbol] = await fetchQuoteSeries(symbol);
      } catch (err) {
        errors.push({ symbol, error: err.message });
      }
      if (idx < unique.length) await sleep(150);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, unique.length) }, worker));
  return { quotes, errors };
}
