export function renderDashboardHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Market Monitor — Alert Review Dashboard</title>
  <style>
    :root {
      --bg: #0b1020;
      --panel: #121a2e;
      --panel-2: #17213a;
      --border: #253252;
      --text: #e6ecf8;
      --muted: #93a3c7;
      --crit: #ef4444;
      --warn: #f59e0b;
      --opp: #22c55e;
      --info: #3b82f6;
      --accent: #6366f1;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.45;
    }
    header {
      position: sticky;
      top: 0;
      z-index: 20;
      background: rgba(11, 16, 32, 0.94);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--border);
      padding: 14px 20px;
    }
    .header-inner {
      max-width: 1280px;
      margin: 0 auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    .brand { display: flex; flex-direction: column; gap: 2px; }
    .brand h1 { margin: 0; font-size: 18px; letter-spacing: 0.2px; }
    .meta { font-size: 12px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      margin-right: 5px;
      background: var(--warn);
    }
    .dot.live { background: var(--opp); box-shadow: 0 0 8px rgba(34, 197, 94, 0.7); }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; }
    button {
      background: var(--panel-2);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 7px 12px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.15s, border-color 0.15s;
    }
    button:hover { background: #1e2c4d; border-color: #394d7a; }
    button.primary { background: var(--accent); border-color: var(--accent); }
    button.primary:hover { background: #5255e8; }
    button.danger { border-color: rgba(239, 68, 68, 0.5); color: #fca5a5; }
    button.active { background: #26365c; border-color: var(--accent); }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    main { max-width: 1280px; margin: 0 auto; padding: 18px 20px 40px; }
    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 12px;
      margin-bottom: 18px;
    }
    .kpi {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
    }
    .kpi .label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.6px; color: var(--muted); }
    .kpi .val { font-size: 26px; font-weight: 700; margin-top: 4px; }
    .kpi.crit .val { color: var(--crit); }
    .kpi.warn .val { color: var(--warn); }
    .kpi.opp .val { color: var(--opp); }
    .kpi.info .val { color: var(--info); }
    .kpi.unacked .val { color: #c4b5fd; }
    .tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 10px;
      margin-bottom: 16px;
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-bottom: 14px;
    }
    .toolbar input[type="search"] {
      background: var(--panel);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 7px 11px;
      font-size: 13px;
      min-width: 220px;
      flex: 1;
      max-width: 340px;
    }
    .check {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 13px;
      color: var(--muted);
      cursor: pointer;
      padding: 0 6px;
    }
    .alert-card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-left: 4px solid var(--info);
      border-radius: 10px;
      padding: 13px 16px;
      margin-bottom: 10px;
    }
    .alert-card.CRITICAL { border-left-color: var(--crit); }
    .alert-card.WARNING { border-left-color: var(--warn); }
    .alert-card.OPPORTUNITY { border-left-color: var(--opp); }
    .alert-card.INFO { border-left-color: var(--info); }
    .alert-card.acked { opacity: 0.62; }
    .alert-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 6px;
    }
    .badges { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
    .badge {
      font-size: 11px;
      font-weight: 700;
      padding: 2px 7px;
      border-radius: 999px;
      letter-spacing: 0.4px;
      text-transform: uppercase;
    }
    .badge.CRITICAL { background: rgba(239, 68, 68, 0.2); color: #fca5a5; }
    .badge.WARNING { background: rgba(245, 158, 11, 0.2); color: #fcd34d; }
    .badge.OPPORTUNITY { background: rgba(34, 197, 94, 0.2); color: #86efac; }
    .badge.INFO { background: rgba(59, 130, 246, 0.2); color: #93c5fd; }
    .badge.engine { background: var(--panel-2); color: var(--muted); font-weight: 500; text-transform: none; }
    .badge.ack { background: rgba(148, 163, 184, 0.2); color: #cbd5e1; }
    .alert-title { font-size: 15px; font-weight: 600; margin: 2px 0 4px; }
    .alert-body { font-size: 13px; color: #cbd5e1; margin: 0 0 8px; white-space: pre-wrap; }
    .alert-foot { font-size: 11px; color: var(--muted); display: flex; flex-wrap: wrap; gap: 12px; }
    .panel {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
      margin-bottom: 14px;
      overflow-x: auto;
    }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-size: 11px; text-transform: uppercase; letter-spacing: 0.5px; }
    tr:last-child td { border-bottom: none; }
    pre {
      margin: 0;
      white-space: pre-wrap;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12.5px;
      color: #dbeafe;
    }
    .empty { color: var(--muted); font-size: 13px; padding: 18px; text-align: center; background: var(--panel); border: 1px dashed var(--border); border-radius: 10px; }
    .toast {
      position: fixed;
      right: 18px;
      bottom: 18px;
      background: #1e293b;
      border: 1px solid var(--border);
      color: var(--text);
      padding: 9px 14px;
      border-radius: 8px;
      font-size: 13px;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s;
      z-index: 40;
    }
    .toast.show { opacity: 1; }
    .hidden { display: none; }
  </style>
</head>
<body>
  <header>
    <div class="header-inner">
      <div class="brand">
        <h1>Market Monitor — Alert Review Dashboard</h1>
        <div class="meta">
          <span><span id="sse-dot" class="dot"></span><span id="sse-label">Connecting...</span></span>
          <span id="scan-meta">Loading status...</span>
        </div>
      </div>
      <div class="actions">
        <button id="btn-scan" class="primary">Scan Now</button>
        <button id="btn-ack-all">Ack All</button>
        <button id="btn-copy-md">Copy Agent Markdown</button>
      </div>
    </div>
  </header>

  <main>
    <section class="kpis">
      <div class="kpi unacked"><div class="label">Unacknowledged</div><div class="val" id="kpi-unacked">0</div></div>
      <div class="kpi crit"><div class="label">Critical</div><div class="val" id="kpi-critical">0</div></div>
      <div class="kpi warn"><div class="label">Warning</div><div class="val" id="kpi-warning">0</div></div>
      <div class="kpi opp"><div class="label">Opportunity</div><div class="val" id="kpi-opportunity">0</div></div>
      <div class="kpi info"><div class="label">Info</div><div class="val" id="kpi-info">0</div></div>
    </section>

    <div class="tabs">
      <button class="tab active" data-tab="alerts">Active Alerts</button>
      <button class="tab" data-tab="positions">Positions &amp; Options</button>
      <button class="tab" data-tab="etfs">Trending ETFs</button>
      <button class="tab" data-tab="digest">Morning Digest</button>
      <button class="tab" data-tab="history">Alert History</button>
    </div>

    <section id="tab-alerts">
      <div class="toolbar">
        <button class="sev-btn active" data-sev="ALL">All</button>
        <button class="sev-btn" data-sev="CRITICAL">Critical</button>
        <button class="sev-btn" data-sev="WARNING">Warning</button>
        <button class="sev-btn" data-sev="OPPORTUNITY">Opportunity</button>
        <button class="sev-btn" data-sev="INFO">Info</button>
        <label class="check"><input type="checkbox" id="chk-unacked" /> Unacked only</label>
        <input type="search" id="search-input" placeholder="Search symbol, engine, title..." />
      </div>
      <div id="alerts-list"></div>
    </section>

    <section id="tab-positions" class="hidden">
      <div class="panel"><h3>Open Positions</h3><div id="positions-table"></div></div>
      <div class="panel"><h3>Options Level 3</h3><div id="options-table"></div></div>
    </section>

    <section id="tab-etfs" class="hidden">
      <div class="panel"><h3>ETF Universe Snapshot</h3><div id="etfs-table"></div></div>
    </section>

    <section id="tab-digest" class="hidden">
      <div class="panel"><pre id="digest-text">No digest recorded yet.</pre></div>
    </section>

    <section id="tab-history" class="hidden">
      <div class="panel"><div id="history-table"></div></div>
    </section>
  </main>

  <div id="toast" class="toast"></div>

  <script>
    const params = new URLSearchParams(window.location.search);
    const apiKey = params.get('api_key') || '';
    const state = { summary: null, history: [], digest: null, sev: 'ALL', unackedOnly: false, q: '', tab: 'alerts' };

    function esc(s) {
      return String(s ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function fmtTime(iso) {
      if (!iso) return 'n/a';
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return String(iso);
      return d.toLocaleString();
    }

    function fmtPrice(val, cur) {
      if (val == null || !Number.isFinite(Number(val))) return 'n/a';
      const n = Number(val);
      if (cur === 'ILA') return Math.round(n).toLocaleString('en-US') + ' ILA';
      if (cur === 'USD') return '$' + n.toFixed(2);
      return n.toFixed(2) + (cur ? ' ' + cur : '');
    }

    function toast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.add('show');
      setTimeout(() => el.classList.remove('show'), 2400);
    }

    function apiUrl(path) {
      if (!apiKey) return path;
      const sep = path.includes('?') ? '&' : '?';
      return path + sep + 'api_key=' + encodeURIComponent(apiKey);
    }

    async function apiFetch(path, opts = {}) {
      const headers = Object.assign({}, opts.headers || {});
      if (apiKey) headers['X-API-Key'] = apiKey;
      const res = await fetch(path, Object.assign({}, opts, { headers }));
      if (!res.ok) {
        let msg = 'HTTP ' + res.status;
        try { const j = await res.json(); if (j.error) msg = j.error; } catch {}
        throw new Error(msg);
      }
      return res;
    }

    async function refreshAll() {
      try {
        const [sumRes, histRes, digRes] = await Promise.all([
          apiFetch('/api/summary'),
          apiFetch('/api/alerts/history?limit=100'),
          apiFetch('/api/digest'),
        ]);
        state.summary = await sumRes.json();
        const hist = await histRes.json();
        state.history = hist.events || [];
        state.digest = await digRes.json();
        render();
      } catch (err) {
        document.getElementById('scan-meta').textContent = 'Error loading API: ' + err.message;
      }
    }

    function render() {
      const s = state.summary;
      if (!s) return;
      const c = s.counts || {};
      document.getElementById('kpi-unacked').textContent = c.unacknowledged ?? 0;
      document.getElementById('kpi-critical').textContent = c.critical ?? 0;
      document.getElementById('kpi-warning').textContent = c.warning ?? 0;
      document.getElementById('kpi-opportunity').textContent = c.opportunity ?? 0;
      document.getElementById('kpi-info').textContent = c.info ?? 0;

      const ls = s.lastScan;
      if (ls) {
        document.getElementById('scan-meta').textContent =
          'Last scan: ' + (ls.localTime || fmtTime(ls.ranAt)) +
          ' | ' + ls.symbolsEvaluated + '/' + ls.symbolsTotal + ' symbols' +
          (ls.quoteErrors ? ' | ' + ls.quoteErrors + ' quote err' : '') +
          ' | Next poll: ' + (ls.nextPollAt ? fmtTime(ls.nextPollAt) : 'n/a');
      } else {
        document.getElementById('scan-meta').textContent = 'No completed scan yet';
      }

      renderAlerts();
      renderPositionsAndOptions();
      renderEtfs();
      renderDigest();
      renderHistory();
    }

    function renderAlerts() {
      const el = document.getElementById('alerts-list');
      const q = state.q.trim().toLowerCase();
      const alerts = (state.summary?.activeAlerts || []).filter((a) => {
        if (state.sev !== 'ALL' && a.severity !== state.sev) return false;
        if (state.unackedOnly && a.acknowledged) return false;
        if (q) {
          const hay = (a.key + ' ' + a.engine + ' ' + a.title + ' ' + a.body).toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (!alerts.length) {
        el.innerHTML = '<div class="empty">No alerts match the current filter.</div>';
        return;
      }
      el.innerHTML = alerts.map((a) => {
        const ackBtn = a.acknowledged
          ? '<button data-action="unack" data-key="' + esc(a.key) + '">Unack</button>'
          : '<button data-action="ack" data-key="' + esc(a.key) + '">Acknowledge</button>';
        const ackBadge = a.acknowledged
          ? '<span class="badge ack">Acked by ' + esc(a.acknowledgedBy || 'agent') + '</span>'
          : '';
        return '<div class="alert-card ' + esc(a.severity) + (a.acknowledged ? ' acked' : '') + '">' +
          '<div class="alert-head">' +
            '<div class="badges">' +
              '<span class="badge ' + esc(a.severity) + '">' + esc(a.severity) + '</span>' +
              '<span class="badge engine">' + esc(a.engine) + '</span>' +
              ackBadge +
            '</div>' +
            '<div>' + ackBtn + '</div>' +
          '</div>' +
          '<div class="alert-title">' + esc(a.title) + '</div>' +
          '<div class="alert-body">' + esc(a.body) + '</div>' +
          '<div class="alert-foot">' +
            '<span>Key: ' + esc(a.key) + '</span>' +
            '<span>First seen: ' + esc(fmtTime(a.firstSeenAt)) + '</span>' +
            '<span>Last seen: ' + esc(fmtTime(a.lastSeenAt)) + '</span>' +
            '<span>Occurrences: ' + esc(a.occurrences) + '</span>' +
            (a.ackNote ? '<span>Note: ' + esc(a.ackNote) + '</span>' : '') +
          '</div>' +
        '</div>';
      }).join('');
    }

    function renderPositionsAndOptions() {
      const pos = state.summary?.positions || [];
      const pEl = document.getElementById('positions-table');
      if (!pos.length) {
        pEl.innerHTML = '<div class="empty">No position snapshot yet.</div>';
      } else {
        pEl.innerHTML = '<table><thead><tr><th>Ticker</th><th>Broker</th><th>Price</th><th>Day %</th><th>Stop</th><th>Cushion</th><th>RSI14</th><th>ADX14</th></tr></thead><tbody>' +
          pos.map((p) => '<tr>' +
            '<td><strong>' + esc(p.ticker) + '</strong></td>' +
            '<td>' + esc(String(p.broker || '').toUpperCase()) + '</td>' +
            '<td>' + esc(fmtPrice(p.price, p.currency)) + '</td>' +
            '<td>' + esc(p.dayChangePct != null ? (p.dayChangePct >= 0 ? '+' : '') + p.dayChangePct.toFixed(2) + '%' : 'n/a') + '</td>' +
            '<td>' + esc(fmtPrice(p.stop, p.currency)) + '</td>' +
            '<td>' + esc(p.cushionPct != null ? p.cushionPct.toFixed(1) + '%' : 'n/a') + '</td>' +
            '<td>' + esc(p.rsi14 != null ? p.rsi14.toFixed(1) : 'n/a') + '</td>' +
            '<td>' + esc(p.adx14 != null ? p.adx14.toFixed(1) : 'n/a') + '</td>' +
          '</tr>').join('') + '</tbody></table>';
      }

      const opts = state.summary?.options || [];
      const oEl = document.getElementById('options-table');
      if (!opts.length) {
        oEl.innerHTML = '<div class="empty">No active options spreads.</div>';
      } else {
        oEl.innerHTML = '<table><thead><tr><th>Ticker</th><th>Strategy</th><th>Expiry</th><th>DTE</th><th>Close By</th><th>Spot</th><th>Invalid</th><th>TP</th></tr></thead><tbody>' +
          opts.map((o) => '<tr>' +
            '<td><strong>' + esc(o.ticker) + '</strong></td>' +
            '<td>' + esc(o.strategy || '') + '</td>' +
            '<td>' + esc(o.expiry || '') + '</td>' +
            '<td>' + esc(o.dte ?? '?') + '</td>' +
            '<td>' + esc(o.mandatoryEarlyClose || '?') + '</td>' +
            '<td>' + esc(fmtPrice(o.price, 'USD')) + '</td>' +
            '<td>' + esc(fmtPrice(o.stopSpot, 'USD')) + '</td>' +
            '<td>' + esc(o.tpOrder || fmtPrice(o.tpSpot, 'USD')) + '</td>' +
          '</tr>').join('') + '</tbody></table>';
      }
    }

    function renderEtfs() {
      const etfs = state.summary?.topTrendingEtfs || [];
      const el = document.getElementById('etfs-table');
      if (!etfs.length) {
        el.innerHTML = '<div class="empty">No trending ETFs (ADX >= 20).</div>';
        return;
      }
      el.innerHTML = '<table><thead><tr><th>Symbol</th><th>Regime</th><th>Price</th><th>Day %</th><th>ADX14</th><th>RSI14</th><th>HV20</th></tr></thead><tbody>' +
        etfs.map((e) => '<tr>' +
          '<td><strong>' + esc(e.symbol) + '</strong></td>' +
          '<td><span class="badge ' + (e.regime === 'BULL' ? 'OPPORTUNITY' : 'WARNING') + '">' + esc(e.regime) + '</span></td>' +
          '<td>' + esc(fmtPrice(e.price, 'USD')) + '</td>' +
          '<td>' + esc(e.dayChangePct != null ? (e.dayChangePct >= 0 ? '+' : '') + e.dayChangePct.toFixed(2) + '%' : 'n/a') + '</td>' +
          '<td>' + esc(e.adx14 != null ? e.adx14.toFixed(1) : 'n/a') + '</td>' +
          '<td>' + esc(e.rsi14 != null ? e.rsi14.toFixed(1) : 'n/a') + '</td>' +
          '<td>' + esc(e.hv20 != null ? e.hv20.toFixed(1) + '%' : 'n/a') + '</td>' +
        '</tr>').join('') + '</tbody></table>';
    }

    function renderDigest() {
      const text = state.digest?.text;
      document.getElementById('digest-text').textContent = text || 'No digest recorded yet.';
    }

    function renderHistory() {
      const el = document.getElementById('history-table');
      if (!state.history.length) {
        el.innerHTML = '<div class="empty">No history events recorded yet.</div>';
        return;
      }
      el.innerHTML = '<table><thead><tr><th>Time</th><th>Event</th><th>Severity</th><th>Engine</th><th>Title</th><th>Details</th></tr></thead><tbody>' +
        state.history.map((h) => {
          const details = [];
          if (h.deliveredChannels?.length) details.push('via ' + h.deliveredChannels.join(', '));
          if (h.by) details.push('by ' + h.by);
          if (h.note) details.push(h.note);
          return '<tr>' +
            '<td>' + esc(fmtTime(h.timestamp)) + '</td>' +
            '<td><strong>' + esc(String(h.event || '').toUpperCase()) + '</strong></td>' +
            '<td><span class="badge ' + esc(h.severity) + '">' + esc(h.severity) + '</span></td>' +
            '<td>' + esc(h.engine) + '</td>' +
            '<td>' + esc(h.title) + '</td>' +
            '<td>' + esc(details.join(' | ')) + '</td>' +
          '</tr>';
        }).join('') + '</tbody></table>';
    }

    document.getElementById('alerts-list').addEventListener('click', async (ev) => {
      const btn = ev.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const key = btn.dataset.key;
      btn.disabled = true;
      try {
        const endpoint = action === 'ack' ? '/api/alerts/ack' : '/api/alerts/unack';
        await apiFetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key, by: 'dashboard' }),
        });
        toast(action === 'ack' ? 'Acknowledged alert' : 'Cleared acknowledgement');
        await refreshAll();
      } catch (err) {
        toast('Failed: ' + err.message);
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('btn-scan').addEventListener('click', async () => {
      const btn = document.getElementById('btn-scan');
      btn.disabled = true;
      btn.textContent = 'Scanning...';
      try {
        await apiFetch('/api/scan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ notify: true }),
        });
        toast('Scan completed');
        await refreshAll();
      } catch (err) {
        toast('Scan error: ' + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Scan Now';
      }
    });

    document.getElementById('btn-ack-all').addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/alerts/ack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ all: true, by: 'dashboard' }),
        });
        const data = await res.json();
        toast('Acknowledged ' + (data.updatedKeys?.length || 0) + ' alert(s)');
        await refreshAll();
      } catch (err) {
        toast('Ack failed: ' + err.message);
      }
    });

    document.getElementById('btn-copy-md').addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/summary?format=markdown');
        const md = await res.text();
        await navigator.clipboard.writeText(md);
        toast('Copied agent Markdown summary');
      } catch (err) {
        toast('Copy failed: ' + err.message);
      }
    });

    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.tab = btn.dataset.tab;
        document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
        ['alerts', 'positions', 'etfs', 'digest', 'history'].forEach((t) => {
          document.getElementById('tab-' + t).classList.toggle('hidden', t !== state.tab);
        });
      });
    });

    document.querySelectorAll('.sev-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.sev = btn.dataset.sev;
        document.querySelectorAll('.sev-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderAlerts();
      });
    });

    document.getElementById('chk-unacked').addEventListener('change', (e) => {
      state.unackedOnly = e.target.checked;
      renderAlerts();
    });

    document.getElementById('search-input').addEventListener('input', (e) => {
      state.q = e.target.value;
      renderAlerts();
    });

    function connectEvents() {
      const es = new EventSource(apiUrl('/api/events'));
      const dot = document.getElementById('sse-dot');
      const lbl = document.getElementById('sse-label');
      es.addEventListener('connected', () => {
        dot.classList.add('live');
        lbl.textContent = 'Live';
      });
      es.addEventListener('scan', () => refreshAll());
      es.addEventListener('alerts', () => refreshAll());
      es.addEventListener('ack', () => refreshAll());
      es.onerror = () => {
        dot.classList.remove('live');
        lbl.textContent = 'Reconnecting...';
      };
    }

    refreshAll();
    connectEvents();
  </script>
</body>
</html>`;
}
