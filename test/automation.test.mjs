import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIbkrFlexXml, mergeIbkrFlexIntoPortfolio } from '../src/ibkrFlexSync.mjs';
import {
  detectLlmProvider,
  detectLlmProviders,
  generateDecisionBrief,
  isActionRequiredBrief,
  shouldRunBriefSlot,
  markBriefSlotSent,
  buildDeterministicFallbackBrief,
} from '../src/aiBriefing.mjs';
import { startApiServer } from '../src/apiServer.mjs';
import { scoreSpreadCandidate, enrichOpportunityAlerts } from '../src/optionsAutoScorer.mjs';
import { loadAlertState, saveAlertState, filterAndTrackAlerts, markAlertsSent } from '../src/stateStore.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('parseIbkrFlexXml & mergeIbkrFlexIntoPortfolio update IBKR stops/cash and preserve Psagot', () => {
  const xml = `
    <FlexQueryResponse queryName="Monitor" type="AF">
      <FlexStatements count="1">
        <FlexStatement>
          <CashReport>
            <CashReportCurrency currency="BASE_SUMMARY" endingCash="1805.50" endingSettledCash="1805.50" />
          </CashReport>
          <EquitySummaryInBase>
            <EquitySummaryByReportDateInBase reportDate="20261228" total="3410.25" />
          </EquitySummaryInBase>
          <OpenPositions>
            <OpenPosition symbol="WMG" assetCategory="STK" levelOfDetail="SUMMARY" position="14" markPrice="34.50" positionValue="483.00" fifoPnlUnrealized="17.10" currency="USD" />
          </OpenPositions>
          <OpenOrders>
            <OpenOrder symbol="WMG" buySell="SELL" orderType="TRAIL" orderID="853598838" trailingStopPrice="31.91" quantity="14" tif="GTC" orderStatus="PreSubmitted" />
          </OpenOrders>
        </FlexStatement>
      </FlexStatements>
    </FlexQueryResponse>
  `;

  const flex = parseIbkrFlexXml(xml);
  assert.equal(flex.cash, 1805.5);
  assert.equal(flex.netLiquidity, 3410.25);
  assert.equal(flex.positions.length, 1);
  assert.equal(flex.stopOrders[0].stopPrice, 31.91);

  const portfolio = {
    active_positions: [
      { broker: 'ibkr', ticker: 'NASDAQ:WMG', shares: 14, last_price: 33.91, protection: { current_stop: 31.59, order_id: '853598838' } },
      { broker: 'psagot', ticker: 'TASE:KMDA', shares: 141, last_rate: 3017, protection: { current_trigger_ila: 2814.18 } },
    ],
    cash_snapshots: { ibkr_usd_excess_liquidity: { cash_net: 1792.19, net_liquidity: 3375.85 } },
  };

  const merged = mergeIbkrFlexIntoPortfolio(portfolio, flex, '2026-12-28T12:00:00Z');
  assert.equal(merged.cash_snapshots.ibkr_usd_excess_liquidity.cash_net, 1805.5);
  assert.equal(merged.cash_snapshots.ibkr_usd_excess_liquidity.net_liquidity, 3410.25);
  assert.equal(merged.active_positions[0].last_price, 34.5);
  assert.equal(merged.active_positions[0].protection.current_stop, 31.91);
  // Psagot untouched
  assert.equal(merged.active_positions[1].last_rate, 3017);
  assert.equal(merged.active_positions[1].protection.current_trigger_ila, 2814.18);
  // Original not mutated
  assert.equal(portfolio.active_positions[0].protection.current_stop, 31.59);
});

test('detectLlmProvider, shouldRunBriefSlot, and fallback brief behave cleanly', () => {
  assert.equal(detectLlmProvider({ aiBrief: {} }).provider, null);
  assert.deepEqual(
    detectLlmProvider({ aiBrief: { geminiApiKey: 'g-test', openaiApiKey: 'o-test' } }),
    { provider: 'gemini', apiKey: 'g-test', model: 'gemini-flash-latest' },
  );
  assert.deepEqual(
    detectLlmProvider({ aiBrief: { provider: 'openai', geminiApiKey: 'g-test', openaiApiKey: 'o-test', model: 'gpt-4.1-mini' } }),
    { provider: 'openai', apiKey: 'o-test', model: 'gpt-4.1-mini' },
  );

  assert.equal(isActionRequiredBrief('ACTION READY — REVIEW & SUBMIT\n- Check SLV'), true);
  assert.equal(isActionRequiredBrief('NO ACTION NEEDED\nAll quiet.'), false);

  const cfg = { tz: 'Asia/Jerusalem', aiBrief: { enabled: true, times: ['10:30', '16:50'] } };
  const state = { sentBriefSlots: {} };
  // Mon 2026-12-28 16:55 IST = 14:55Z
  const mon1655 = new Date('2026-12-28T14:55:00Z');
  const due = shouldRunBriefSlot(cfg, state, mon1655);
  assert.deepEqual(due, { dateStr: '2026-12-28', slotKey: '16:50' });
  markBriefSlotSent(state, due.dateStr, due.slotKey);
  assert.equal(shouldRunBriefSlot(cfg, state, mon1655), null);
  // Saturday skipped
  assert.equal(shouldRunBriefSlot(cfg, state, new Date('2026-12-26T14:55:00Z')), null);

  const fallback = buildDeterministicFallbackBrief({
    snapshot: { todayStr: '2026-12-28', positionSummaries: [{}], optionSummaries: [] },
    alerts: [{ severity: 'WARNING', title: 'SLV near invalidation', body: 'Spot $38.30 vs $38.90' }],
    portfolioState: { cash_snapshots: { ibkr_usd_excess_liquidity: { cash_net: 1792.19 } } },
  });
  assert.match(fallback, /^ACTION READY/);
  assert.match(fallback, /SLV near invalidation/);
});

test('detectLlmProviders orders failover chain cleanly and scopes custom model to primary only', () => {
  const providers = detectLlmProviders({
    aiBrief: {
      model: 'custom-primary-model',
      geminiApiKey: 'g-key',
      groqApiKey: 'gr-key',
      openrouterApiKey: 'or-key',
      openaiApiKey: 'oa-key',
      anthropicApiKey: 'an-key',
    },
  });
  assert.deepEqual(
    providers.map((p) => [p.provider, p.model]),
    [
      ['gemini', 'custom-primary-model'],
      ['groq', 'llama-3.3-70b-versatile'],
      ['openrouter', 'openrouter/auto'],
      ['openai', 'gpt-4o-mini'],
      ['anthropic', 'claude-3-5-haiku-latest'],
    ],
  );

  const forced = detectLlmProviders({
    aiBrief: {
      provider: 'openrouter',
      model: 'google/gemini-flash-1.5',
      geminiApiKey: 'g-key',
      openrouterApiKey: 'or-key',
    },
  });
  assert.deepEqual(
    forced.map((p) => [p.provider, p.model]),
    [
      ['openrouter', 'google/gemini-flash-1.5'],
      ['gemini', 'gemini-flash-latest'],
    ],
  );
});

test('generateDecisionBrief fails over from Gemini HTTP 404 to Groq and records fallbackNotes', async () => {
  const calls = [];
  const brief = await generateDecisionBrief({
    config: {
      tz: 'Asia/Jerusalem',
      aiBrief: {
        geminiApiKey: 'g-key',
        groqApiKey: 'gr-key',
        openrouterApiKey: 'or-key',
      },
    },
    snapshot: { todayStr: '2026-12-28', positionSummaries: [], optionSummaries: [] },
    alerts: [{ severity: 'WARNING', engine: 'Options', title: 'SLV near invalidation', body: '$38.30 vs $38.90' }],
    portfolioState: { cash_snapshots: { ibkr_usd_excess_liquidity: { cash_net: 1792.19 } } },
    callLlmFn: async (candidate) => {
      calls.push(candidate.provider);
      if (candidate.provider === 'gemini') throw new Error('Gemini HTTP 404');
      return { text: 'ACTION READY — REVIEW & SUBMIT\n- Check SLV at $38.90.', model: candidate.model };
    },
  });

  assert.deepEqual(calls, ['gemini', 'groq']);
  assert.equal(brief.provider, 'groq');
  assert.equal(brief.model, 'llama-3.3-70b-versatile');
  assert.equal(brief.error, null);
  assert.match(brief.fallbackNotes, /Gemini HTTP 404/);
  assert.equal(brief.actionRequired, true);
});

test('apiServer serves auth-protected GET /api/brief and POST /api/brief', async () => {
  let savedBrief = { generatedAt: '2026-12-28T12:00:00Z', actionRequired: false, provider: 'deterministic', text: 'NO ACTION NEEDED\nAll calm.' };
  const feed = { updatedAt: '2026-12-28T12:00:00Z', activeAlerts: [], history: [], lastScan: null, snapshot: null, latestDigest: null };
  const server = await startApiServer({
    config: {
      api: { host: '127.0.0.1', port: 0, apiKey: 'test-secret' },
      ibkrFlex: { token: '', queryId: '' },
      aiBrief: { enabled: true },
      suppressAckedNotifications: true,
    },
    getFeed: () => feed,
    saveFeed: () => {},
    getLatestBrief: () => savedBrief,
    triggerBrief: async ({ notify }) => {
      savedBrief = { generatedAt: '2026-12-28T12:05:00Z', actionRequired: true, provider: 'test', text: `ACTION READY — notify=${notify}` };
      return { brief: savedBrief, delivered: notify ? ['discord'] : [], failed: [] };
    },
  });

  try {
    const base = `http://127.0.0.1:${server.port}`;
    const unauth = await fetch(`${base}/api/brief`);
    assert.equal(unauth.status, 401);

    const getText = await fetch(`${base}/api/brief?format=text`, { headers: { 'X-API-Key': 'test-secret' } });
    assert.equal(getText.status, 200);
    assert.match(await getText.text(), /NO ACTION NEEDED/);

    const postRes = await fetch(`${base}/api/brief`, {
      method: 'POST',
      headers: { 'X-API-Key': 'test-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ notify: true }),
    });
    assert.equal(postRes.status, 200);
    const body = await postRes.json();
    assert.equal(body.ok, true);
    assert.equal(body.brief.actionRequired, true);
    assert.deepEqual(body.delivered, ['discord']);

    const health = await (await fetch(`${base}/api/health`, { headers: { 'X-API-Key': 'test-secret' } })).json();
    assert.equal(health.aiBriefEnabled, true);
    assert.equal(health.ibkrFlexEnabled, false);
    assert.equal(health.suppressAckedNotifications, true);
  } finally {
    await server.close();
  }
});

test('scoreSpreadCandidate & enrichOpportunityAlerts support live chain, BSM fallback, and credit fee floor', async () => {
  const now = new Date('2026-12-28T13:00:00Z');
  const mockChain = {
    source: 'live',
    expiryStr: '2027-02-19',
    dte: 53,
    calls: [],
    puts: [
      { strike: 54, bid: 0.90, ask: 0.96, mid: 0.93, openInterest: 1200 },
      { strike: 55, bid: 1.24, ask: 1.30, mid: 1.27, openInterest: 2100 },
      { strike: 57, bid: 2.02, ask: 2.08, mid: 2.05, openInterest: 3400 },
    ],
  };

  const liveScored = scoreSpreadCandidate({
    symbol: 'EEM',
    strategy: 'bear_put',
    spot: 57.11,
    atr14: 1.4,
    hv20: 30.4,
    adx14: 21.6,
    rsi14: 46.1,
    cash: 1792.66,
    netLiq: 3375.85,
    existingSpreadRisk: 126,
    chain: mockChain,
    now,
  });
  assert.equal(liveScored.source, 'LIVE CHAIN');
  assert.equal(liveScored.verdict, 'PASS');
  assert.equal(liveScored.details.rtFeeUsd, 8);
  assert.equal(liveScored.details.earlyCloseDate, '2027-01-29');
  assert.match(liveScored.summaryLine, /\[8-Gate Quant: PASS \(LIVE CHAIN\)/);

  const cheapCredit = scoreSpreadCandidate({
    symbol: 'SLV',
    strategy: 'bear_call_credit',
    spot: 38.30,
    atr14: 1.5,
    hv20: 49.4,
    adx14: 26,
    rsi14: 41.9,
    cash: 1792.66,
    netLiq: 3375.85,
    existingSpreadRisk: 126,
    chain: {
      source: 'live',
      expiryStr: '2027-02-05',
      dte: 39,
      calls: [
        { strike: 40, bid: 1.00, ask: 1.06, mid: 1.03, openInterest: 1500 },
        { strike: 42, bid: 0.48, ask: 0.54, mid: 0.51, openInterest: 1400 },
      ],
      puts: [],
    },
    now,
  });
  assert.equal(cheapCredit.verdict, 'FAIL');
  assert.match(cheapCredit.summaryLine, /Credit \$0\.52<\$0\.75/);

  const alerts = [
    { key: 'radar:etf-bear:EEM', severity: 'OPPORTUNITY', engine: 'ETF Options Radar', title: 'BEAR PUT EEM', body: 'Base alert body' },
    { key: 'radar:etf-bull:SPY', severity: 'OPPORTUNITY', engine: 'ETF Options Radar', title: 'BULL CALL SPY', body: 'SPY base' },
  ];
  await enrichOpportunityAlerts({
    alerts,
    indicatorsBySymbol: {
      EEM: { price: 57.11, atr14: 1.4, hv20: 30.4, adx14: 21.6, rsi14: 46.1 },
      SPY: { price: 740.23, atr14: 7.5, hv20: 21.0, adx14: 24.8, rsi14: 56.8 },
    },
    portfolioState: {
      cash_snapshots: { ibkr_usd_excess_liquidity: { cash_net: 1792.66, net_liquidity: 3375.85 } },
      active_positions: [{ instrument_type: 'vertical_debit_spread', total_cost_basis_usd: 126 }],
    },
    now,
    fetchChainFn: async (sym) => (sym === 'EEM' ? mockChain : null),
  });
  assert.match(alerts[0].body, /\[8-Gate Quant: PASS \(LIVE CHAIN\)/);
  assert.match(alerts[1].body, /\[8-Gate Quant: (?:PASS|WARN|FAIL) \(BSM ESTIMATE\)/);
});

test('filterAndTrackAlerts keeps radar anti-flap cooldown, clears urgent keys, and loadAlertState keeps lastUrgentBriefAtMs', () => {
  const t0 = Date.parse('2026-12-28T18:00:00Z');
  const state = { sentAt: {}, lastDigestDate: null, sentBriefSlots: {}, lastUrgentBriefAtMs: 0 };
  const spy = { key: 'radar:etf-bull:SPY', severity: 'OPPORTUNITY' };
  const slv = { key: 'opt:invalid-near:SLV:2027-02-19', severity: 'WARNING' };

  markAlertsSent([spy, slv], state, t0);
  // 10m later both briefly resolve (SPY flaps off 50-DMA; SLV retreats safely)
  assert.deepEqual(filterAndTrackAlerts([], state, 6, t0 + 10 * 60 * 1000), []);
  assert.equal(state.sentAt[spy.key], t0, 'radar key should stay on cooldown during 6h window');
  assert.equal(state.sentAt[slv.key], undefined, 'urgent opt key should clear immediately on resolve');

  // 20m later both reappear: SPY suppressed, SLV re-triggers immediately!
  const retriggered = filterAndTrackAlerts([spy, slv], state, 6, t0 + 20 * 60 * 1000);
  assert.deepEqual(retriggered.map((a) => a.key), [slv.key]);

  // After 6h cooldown expires, SPY is allowed again if it triggers
  const afterCooldown = filterAndTrackAlerts([spy], state, 6, t0 + 6 * 3600 * 1000 + 1000);
  assert.deepEqual(afterCooldown.map((a) => a.key), [spy.key]);

  // loadAlertState preserves lastUrgentBriefAtMs
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-state-'));
  const stateFile = path.join(tmpDir, 'alert_state.json');
  try {
    state.lastUrgentBriefAtMs = 123456789;
    saveAlertState(stateFile, state);
    const loaded = loadAlertState(stateFile);
    assert.equal(loaded.lastUrgentBriefAtMs, 123456789);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
