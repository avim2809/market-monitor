import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createEmptyFeed,
  loadAlertFeed,
  saveAlertFeed,
  recordScanResult,
  acknowledgeAlerts,
  unacknowledgeAlerts,
  filterActiveAlerts,
  filterHistory,
  buildAgentSummary,
  formatSummaryMarkdown,
} from '../src/alertFeed.mjs';
import { startApiServer } from '../src/apiServer.mjs';

test('alertFeed tracks lifecycle, occurrences, acks, resolution, re-trigger, and atomic persistence', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-feed-'));
  const feedPath = path.join(tmpDir, 'alerts_feed.json');
  try {
    const feed = createEmptyFeed();
    const a1 = { key: 'pos:stop-near:TASE:ARPT', severity: 'WARNING', engine: 'Stops & Risk', title: 'ARPT near stop', body: '1.7% cushion' };
    const a2 = { key: 'pos:stop-hit:NASDAQ:WMG', severity: 'CRITICAL', engine: 'Stops & Risk', title: 'WMG hit stop', body: 'Crossed stop' };

    const t1 = Date.parse('2026-12-25T10:00:00Z');
    const d1 = recordScanResult(feed, {
      alerts: [a1, a2],
      newlyNotified: [a1, a2],
      deliveredChannels: ['discord', 'email'],
      alertState: { sentAt: { [a1.key]: t1, [a2.key]: t1 } },
      snapshot: {
        todayStr: '2026-12-25',
        positionSummaries: [{ ticker: 'TASE:ARPT', broker: 'psagot', currency: 'ILA', price: 6111, dayChangePct: -2.0, stop: 6011, cushionPct: 1.7, rsi14: 53.9 }],
        optionSummaries: [],
        etfSummaries: [{ symbol: 'SPY', regime: 'BULL', price: 740.23, adx14: 24.8, rsi14: 56.8, hv20: 21.0 }],
      },
      digest: { dateStr: '2026-12-25', text: 'Digest body' },
      lastScan: { ranAt: new Date(t1).toISOString(), localTime: '2026-12-25 12:00 Asia/Jerusalem', portfolioSource: 'test', symbolsTotal: 2, symbolsEvaluated: 2, quoteErrors: 0 },
      nowMs: t1,
    });
    assert.equal(d1.triggeredCount, 2);
    assert.equal(d1.notifiedCount, 2);
    assert.equal(feed.activeAlerts[0].severity, 'CRITICAL');

    // Acknowledge a1
    const ackRes = acknowledgeAlerts(feed, { keys: [a1.key], by: 'tester', note: 'Checking broker', nowMs: t1 + 1000 });
    assert.deepEqual(ackRes.updatedKeys, [a1.key]);
    assert.equal(filterActiveAlerts(feed, { unackedOnly: true }).length, 1);

    // Repeat scan keeps firstSeenAt, increments occurrences, preserves ack
    const t2 = t1 + 600_000;
    recordScanResult(feed, { alerts: [a1, a2], nowMs: t2 });
    const arpt2 = feed.activeAlerts.find((a) => a.key === a1.key);
    assert.equal(arpt2.occurrences, 2);
    assert.equal(arpt2.firstSeenAt, new Date(t1).toISOString());
    assert.equal(arpt2.acknowledged, true);
    assert.equal(arpt2.ackNote, 'Checking broker');

    // Persist and reload atomically
    saveAlertFeed(feedPath, feed);
    const reloaded = loadAlertFeed(feedPath);
    assert.equal(reloaded.activeAlerts.length, 2);

    // Unack works
    const unack = unacknowledgeAlerts(reloaded, { keys: [a1.key], nowMs: t2 + 1000 });
    assert.deepEqual(unack.clearedKeys, [a1.key]);
    assert.equal(filterActiveAlerts(reloaded, { unackedOnly: true }).length, 2);

    // Ack again, resolve a1, then re-trigger a1 -> should start unacknowledged
    acknowledgeAlerts(reloaded, { keys: [a1.key], by: 'agent', nowMs: t2 + 2000 });
    const t3 = t2 + 600_000;
    const d3 = recordScanResult(reloaded, { alerts: [a2], nowMs: t3 });
    assert.equal(d3.resolvedCount, 1);
    assert.equal(reloaded.acknowledgements[a1.key], undefined);

    const t4 = t3 + 600_000;
    recordScanResult(reloaded, { alerts: [a1, a2], nowMs: t4 });
    const arpt4 = reloaded.activeAlerts.find((a) => a.key === a1.key);
    assert.equal(arpt4.acknowledged, false);
    assert.equal(arpt4.occurrences, 1);

    const summary = buildAgentSummary(reloaded);
    assert.equal(summary.counts.total, 2);
    assert.equal(summary.counts.unacknowledged, 2);

    const md = formatSummaryMarkdown(reloaded);
    assert.match(md, /# Market Monitor — Agent Alert Summary/);
    assert.match(md, /Pending \(Unacknowledged\) Alerts \(2\)/);
    assert.ok(filterHistory(reloaded, { events: ['resolved'] }).length === 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('apiServer serves dashboard, filters, summary markdown, ack/unack, scan, and busy 409', async () => {
  const feed = createEmptyFeed();
  recordScanResult(feed, {
    alerts: [
      { key: 'k:crit', severity: 'CRITICAL', engine: 'Stops & Risk', title: 'Stop hit', body: 'Critical body' },
      { key: 'k:info', severity: 'INFO', engine: 'Calendar', title: 'Due soon', body: 'Info body' },
    ],
    snapshot: { todayStr: '2026-12-25', positionSummaries: [], optionSummaries: [], etfSummaries: [] },
    digest: { dateStr: '2026-12-25', text: 'Sample digest' },
    lastScan: { ranAt: '2026-12-25T10:00:00.000Z', localTime: '2026-12-25 12:00 Asia/Jerusalem', portfolioSource: 'test', symbolsTotal: 2, symbolsEvaluated: 2, quoteErrors: 0 },
  });

  let savedCount = 0;
  let busyMode = false;
  const api = await startApiServer({
    config: { api: { host: '127.0.0.1', port: 0, apiKey: '' } },
    getFeed: () => feed,
    saveFeed: () => { savedCount += 1; },
    triggerScan: async ({ notify }) => (busyMode ? { busy: true } : { notify, activeAlertsCount: feed.activeAlerts.length }),
    isScanInProgress: () => busyMode,
  });

  try {
    const base = `http://127.0.0.1:${api.port}`;

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /Market Monitor — Alert Review Dashboard/);

    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.activeAlertCount, 2);
    assert.equal(health.unacknowledgedCount, 2);

    const mdRes = await fetch(`${base}/api/summary?format=markdown`);
    assert.match(mdRes.headers.get('content-type') || '', /text\/markdown/);
    assert.match(await mdRes.text(), /Stop hit/);

    const critOnly = await (await fetch(`${base}/api/alerts?severity=CRITICAL`)).json();
    assert.equal(critOnly.total, 1);
    assert.equal(critOnly.alerts[0].key, 'k:crit');

    const byEngine = await (await fetch(`${base}/api/alerts?engine=calendar`)).json();
    assert.equal(byEngine.total, 1);
    assert.equal(byEngine.alerts[0].key, 'k:info');

    const ackRes = await fetch(`${base}/api/alerts/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'k:crit', by: 'agent', note: 'Reviewed' }),
    });
    assert.equal(ackRes.status, 200);
    const ackJson = await ackRes.json();
    assert.deepEqual(ackJson.updatedKeys, ['k:crit']);
    assert.equal(ackJson.unacknowledged, 1);
    assert.equal(savedCount, 1);

    const unacked = await (await fetch(`${base}/api/alerts?unacked=true`)).json();
    assert.equal(unacked.total, 1);
    assert.equal(unacked.alerts[0].key, 'k:info');

    const unackRes = await fetch(`${base}/api/alerts/unack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'k:crit' }),
    });
    assert.equal(unackRes.status, 200);
    assert.equal((await unackRes.json()).unacknowledged, 2);

    const hist = await (await fetch(`${base}/api/alerts/history?limit=10`)).json();
    assert.ok(hist.total >= 3);

    const snap = await (await fetch(`${base}/api/snapshot`)).json();
    assert.equal(snap.latestDigest.text, 'Sample digest');

    const digTxt = await (await fetch(`${base}/api/digest?format=text`)).text();
    assert.equal(digTxt, 'Sample digest');

    const badJson = await fetch(`${base}/api/alerts/ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);

    const scanOk = await fetch(`${base}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notify: false }),
    });
    assert.equal(scanOk.status, 200);
    assert.equal((await scanOk.json()).notify, false);

    busyMode = true;
    const scanBusy = await fetch(`${base}/api/scan`, { method: 'POST' });
    assert.equal(scanBusy.status, 409);
  } finally {
    await api.close();
  }
});

test('apiServer enforces optional API_KEY on /api/* routes', async () => {
  const feed = createEmptyFeed();
  const api = await startApiServer({
    config: { api: { host: '127.0.0.1', port: 0, apiKey: 'test-secret-key-123' } },
    getFeed: () => feed,
    saveFeed: () => {},
    triggerScan: async () => ({ ok: true }),
  });

  try {
    const base = `http://127.0.0.1:${api.port}`;
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await fetch(`${base}/api/health`)).status, 401);
    assert.equal((await fetch(`${base}/api/health`, { headers: { 'X-API-Key': 'wrong' } })).status, 401);
    assert.equal((await fetch(`${base}/api/health`, { headers: { 'X-API-Key': 'test-secret-key-123' } })).status, 200);
    assert.equal((await fetch(`${base}/api/health`, { headers: { Authorization: 'Bearer test-secret-key-123' } })).status, 200);
    assert.equal((await fetch(`${base}/api/health?api_key=test-secret-key-123`)).status, 200);
  } finally {
    await api.close();
  }
});
