import fs from 'node:fs';
import path from 'node:path';

const IBKR_FLEX_SEND_URL = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/SendRequest';
const IBKR_FLEX_GET_URL = 'https://ndcdyn.interactivebrokers.com/AccountManagement/FlexWebService/GetStatement';

function parseXmlAttrs(attrString) {
  const out = {};
  const re = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  let m;
  while ((m = re.exec(attrString)) !== null) {
    out[m[1]] = m[2];
  }
  return out;
}

function extractTags(xml, tagName) {
  const results = [];
  const re = new RegExp(`<${tagName}\\b([^>]*?)\\/?>`, 'gi');
  let m;
  while ((m = re.exec(xml)) !== null) {
    results.push(parseXmlAttrs(m[1]));
  }
  return results;
}

function extractTagText(xml, tagName) {
  const re = new RegExp(`<${tagName}[^>]*>([^<]*)<\\/${tagName}>`, 'i');
  const m = re.exec(xml);
  return m ? m[1].trim() : '';
}

function toFinite(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function normalizeSymbol(raw) {
  return String(raw || '').trim().toUpperCase();
}

/**
 * Pure XML parser for official IBKR Flex Statement responses.
 * Extracts base cash, Net Liq, open stock/option positions, and live working stop orders.
 * Never reads or returns broker account IDs.
 */
export function parseIbkrFlexXml(xml) {
  const cashRows = extractTags(xml, 'CashReportCurrency');
  const baseCash = cashRows.find((r) => String(r.currency || '').toUpperCase() === 'BASE_SUMMARY')
    || cashRows.find((r) => String(r.currency || '').toUpperCase() === 'USD')
    || null;

  const equityRows = extractTags(xml, 'EquitySummaryByReportDateInBase');
  const latestEquity = equityRows.length ? equityRows[equityRows.length - 1] : null;

  const positions = extractTags(xml, 'OpenPosition')
    .filter((r) => !r.levelOfDetail || String(r.levelOfDetail).toUpperCase() === 'SUMMARY')
    .map((r) => ({
      symbol: normalizeSymbol(r.symbol),
      assetCategory: String(r.assetCategory || r.assetClass || 'STK').toUpperCase(),
      quantity: toFinite(r.position ?? r.quantity),
      markPrice: toFinite(r.markPrice),
      positionValue: toFinite(r.positionValue),
      costBasisPrice: toFinite(r.costBasisPrice),
      fifoPnlUnrealized: toFinite(r.fifoPnlUnrealized ?? r.fifoUnrealizedPNL),
      currency: String(r.currency || 'USD').toUpperCase(),
      strike: toFinite(r.strike),
      expiry: r.expiry || null,
      putCall: r.putCall || null,
    }))
    .filter((p) => p.symbol && p.quantity !== null && p.quantity !== 0);

  const rawOrders = [...extractTags(xml, 'OpenOrder'), ...extractTags(xml, 'Order')];
  const stopOrders = rawOrders
    .filter((r) => {
      const side = String(r.buySell || r.action || '').toUpperCase();
      const oType = String(r.orderType || '').toUpperCase();
      return (side === 'SELL' || side === 'SLD') && (oType.includes('TRAIL') || oType.includes('STP') || oType.includes('STOP'));
    })
    .map((r) => ({
      symbol: normalizeSymbol(r.symbol),
      orderId: r.orderID || r.orderId || null,
      orderType: String(r.orderType || '').toUpperCase(),
      stopPrice: toFinite(r.trailingStopPrice) ?? toFinite(r.stopPrice) ?? toFinite(r.auxPrice),
      quantity: toFinite(r.quantity ?? r.remainingQuantity ?? r.totalQuantity),
      tif: r.tif || null,
      status: r.orderStatus || r.status || 'PreSubmitted',
    }))
    .filter((o) => o.symbol && o.stopPrice !== null);

  return {
    cash: baseCash ? toFinite(baseCash.endingCash ?? baseCash.totalCashValue) : null,
    settledCash: baseCash ? toFinite(baseCash.endingSettledCash ?? baseCash.endingCash) : null,
    netLiquidity: latestEquity ? toFinite(latestEquity.total ?? latestEquity.netLiquidationValue) : null,
    positions,
    stopOrders,
  };
}

/**
 * Non-destructively merges live IBKR Flex cash, marks, and ratcheted trailing stops
 * into a cloned portfolioState object. Preserves Psagot, Colmex, targets, earnings, and rules.
 */
export function mergeIbkrFlexIntoPortfolio(portfolioState, flexData, syncedAtIso = new Date().toISOString()) {
  if (!portfolioState || !flexData) return portfolioState;
  const cloned = JSON.parse(JSON.stringify(portfolioState));

  cloned.cash_snapshots = cloned.cash_snapshots || {};
  cloned.cash_snapshots.ibkr_usd_excess_liquidity = cloned.cash_snapshots.ibkr_usd_excess_liquidity || {};
  const cashSnap = cloned.cash_snapshots.ibkr_usd_excess_liquidity;
  if (flexData.cash !== null) {
    cashSnap.cash_net = flexData.cash;
    cashSnap.projected_cash_reserve_usd = flexData.cash;
  }
  if (flexData.settledCash !== null) cashSnap.settled_cash = flexData.settledCash;
  if (flexData.netLiquidity !== null) cashSnap.net_liquidity = flexData.netLiquidity;
  cashSnap.flex_synced_at = syncedAtIso;

  const stkBySym = new Map();
  for (const p of flexData.positions || []) {
    if (p.assetCategory === 'STK') stkBySym.set(p.symbol, p);
  }
  const stopBySym = new Map();
  for (const o of flexData.stopOrders || []) {
    stopBySym.set(o.symbol, o);
  }

  for (const pos of cloned.active_positions || []) {
    if (String(pos.broker || '').toLowerCase() !== 'ibkr') continue;
    if (pos.instrument_type === 'vertical_debit_spread') continue;
    const rawSym = String(pos.ticker || '').includes(':') ? pos.ticker.split(':')[1] : pos.ticker;
    const sym = normalizeSymbol(rawSym);

    const livePos = stkBySym.get(sym);
    if (livePos) {
      if (livePos.quantity !== null) pos.shares = livePos.quantity;
      if (livePos.markPrice !== null) pos.last_price = livePos.markPrice;
      if (livePos.positionValue !== null) pos.market_value_usd = livePos.positionValue;
      if (livePos.fifoPnlUnrealized !== null) pos.unrealized_pnl_usd = livePos.fifoPnlUnrealized;
    }

    const liveStop = stopBySym.get(sym);
    if (liveStop && liveStop.stopPrice !== null) {
      pos.protection = pos.protection || {};
      pos.protection.current_stop = liveStop.stopPrice;
      if (liveStop.orderId) pos.protection.order_id = String(liveStop.orderId);
      if (liveStop.status) pos.protection.status = liveStop.status;
      pos.protection.flex_synced_at = syncedAtIso;
    }
  }

  return cloned;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchIbkrFlexStatement(token, queryId) {
  const sendUrl = `${IBKR_FLEX_SEND_URL}?t=${encodeURIComponent(token)}&q=${encodeURIComponent(queryId)}&v=3`;
  const sendRes = await fetch(sendUrl, {
    headers: { 'User-Agent': 'market-monitor/1.0' },
    signal: AbortSignal.timeout(15000),
  });
  if (!sendRes.ok) throw new Error(`Flex SendRequest HTTP ${sendRes.status}`);
  const sendXml = await sendRes.text();
  const status = extractTagText(sendXml, 'Status');
  if (status.toLowerCase() !== 'success') {
    const code = extractTagText(sendXml, 'ErrorCode');
    const msg = extractTagText(sendXml, 'ErrorMessage');
    throw new Error(`Flex SendRequest failed (${code}): ${msg}`);
  }
  const refCode = extractTagText(sendXml, 'ReferenceCode');
  if (!refCode) throw new Error('Flex SendRequest missing ReferenceCode');
  const getBaseUrl = extractTagText(sendXml, 'Url') || IBKR_FLEX_GET_URL;

  // Official IBKR Flex API requires brief wait while statement generates (code 1019 = still generating)
  for (let attempt = 0; attempt < 6; attempt++) {
    await sleep(attempt === 0 ? 2000 : 3000);
    const getUrl = `${getBaseUrl}?q=${encodeURIComponent(refCode)}&t=${encodeURIComponent(token)}&v=3`;
    const getRes = await fetch(getUrl, {
      headers: { 'User-Agent': 'market-monitor/1.0' },
      signal: AbortSignal.timeout(20000),
    });
    if (!getRes.ok) throw new Error(`Flex GetStatement HTTP ${getRes.status}`);
    const stmtXml = await getRes.text();
    if (extractTagText(stmtXml, 'ErrorCode') === '1019') continue;
    if (extractTagText(stmtXml, 'Status').toLowerCase() === 'fail') {
      throw new Error(`Flex GetStatement failed (${extractTagText(stmtXml, 'ErrorCode')}): ${extractTagText(stmtXml, 'ErrorMessage')}`);
    }
    return stmtXml;
  }
  throw new Error('Flex statement generation timed out (1019)');
}

function loadFlexCache(cachePath) {
  if (!cachePath || !fs.existsSync(cachePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    return null;
  }
}

function saveFlexCache(cachePath, payload) {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify(payload, null, 2), 'utf8');
}

/**
 * Syncs IBKR Flex Web Service data into portfolioState with caching & safe error fallback.
 * Clean no-op when IBKR_FLEX_TOKEN or IBKR_FLEX_QUERY_ID is unset.
 */
export async function syncIbkrFlexPortfolio(config, portfolioState, nowMs = Date.now()) {
  const token = (config?.ibkrFlex?.token || '').trim();
  const queryId = (config?.ibkrFlex?.queryId || '').trim();
  if (!token || !queryId) {
    return { portfolioState, enabled: false, fromCache: false, syncedAt: null, error: null, flexData: null };
  }

  const cachePath = config.ibkrFlex.cachePath;
  const refreshMs = Math.max(5, config.ibkrFlex.refreshMinutes || 60) * 60 * 1000;
  const cached = loadFlexCache(cachePath);

  if (cached?.syncedAtMs && nowMs - cached.syncedAtMs < refreshMs && cached.flexData) {
    return {
      portfolioState: mergeIbkrFlexIntoPortfolio(portfolioState, cached.flexData, cached.syncedAt),
      enabled: true,
      fromCache: true,
      syncedAt: cached.syncedAt,
      error: null,
      flexData: cached.flexData,
    };
  }

  try {
    const xml = await fetchIbkrFlexStatement(token, queryId);
    const flexData = parseIbkrFlexXml(xml);
    const syncedAt = new Date(nowMs).toISOString();
    saveFlexCache(cachePath, { syncedAt, syncedAtMs: nowMs, flexData });
    return {
      portfolioState: mergeIbkrFlexIntoPortfolio(portfolioState, flexData, syncedAt),
      enabled: true,
      fromCache: false,
      syncedAt,
      error: null,
      flexData,
    };
  } catch (err) {
    if (cached?.flexData) {
      return {
        portfolioState: mergeIbkrFlexIntoPortfolio(portfolioState, cached.flexData, cached.syncedAt),
        enabled: true,
        fromCache: true,
        syncedAt: cached.syncedAt,
        error: err.message,
        flexData: cached.flexData,
      };
    }
    return { portfolioState, enabled: true, fromCache: false, syncedAt: null, error: err.message, flexData: null };
  }
}
