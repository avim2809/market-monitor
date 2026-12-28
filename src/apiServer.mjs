import http from 'node:http';
import crypto from 'node:crypto';
import {
  acknowledgeAlerts,
  unacknowledgeAlerts,
  filterActiveAlerts,
  filterHistory,
  getCounts,
  buildAgentSummary,
  formatSummaryMarkdown,
} from './alertFeed.mjs';
import { renderDashboardHtml } from './dashboardHtml.mjs';

const MAX_BODY_BYTES = 16 * 1024;

function sha256(val) {
  return crypto.createHash('sha256').update(String(val)).digest();
}

function constantTimeMatch(provided, expected) {
  if (!provided || !expected) return false;
  return crypto.timingSafeEqual(sha256(provided), sha256(expected));
}

function extractApiKey(req, url) {
  const xKey = req.headers['x-api-key'];
  if (typeof xKey === 'string' && xKey.trim()) return xKey.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const qKey = url.searchParams.get('api_key');
  if (qKey && qKey.trim()) return qKey.trim();
  return '';
}

function setSecurityHeaders(res, isApi = true) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (isApi) res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, status, data) {
  setSecurityHeaders(res, true);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

function sendText(res, status, text, contentType) {
  setSecurityHeaders(res, true);
  res.statusCode = status;
  res.setHeader('Content-Type', contentType);
  res.end(text);
}

function parseCsvParam(val) {
  if (!val) return null;
  const list = val.split(',').map((s) => s.trim()).filter(Boolean);
  return list.length ? list : null;
}

function parseSinceParam(val) {
  if (!val) return null;
  const asNum = Number(val);
  if (Number.isFinite(asNum) && asNum > 0) return asNum > 1e12 ? asNum : asNum * 1000;
  const parsed = Date.parse(val);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseBoolParam(val) {
  if (val == null || val === '') return null;
  return ['1', 'true', 'yes', 'on'].includes(String(val).trim().toLowerCase());
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let aborted = false;

    req.on('data', (chunk) => {
      if (aborted) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        aborted = true;
        const err = new Error('Request body too large (max 16 KB)');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (!aborted) reject(err);
    });
  });
}

function normalizeAckKeys(body) {
  const keys = [];
  if (typeof body.key === 'string' && body.key.trim()) keys.push(body.key.trim());
  if (Array.isArray(body.keys)) {
    for (const k of body.keys) {
      if (typeof k === 'string' && k.trim()) keys.push(k.trim());
    }
  }
  return keys;
}

export async function startApiServer({
  config,
  getFeed,
  saveFeed,
  triggerScan,
  getLatestBrief = () => null,
  triggerBrief = null,
  isScanInProgress = () => false,
  startedAtMs = Date.now(),
}) {
  const host = config?.api?.host || '127.0.0.1';
  const port = Number.isFinite(config?.api?.port) ? config.api.port : 8090;
  const requiredApiKey = (config?.api?.apiKey || '').trim();
  const sseClients = new Set();

  function broadcast(event, data) {
    if (sseClients.size === 0) return;
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  const heartbeatTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(': heartbeat\n\n');
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25000);
  if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // HTML dashboard shell (no secrets inside; browser passes ?api_key= if configured)
      if ((method === 'GET' || method === 'HEAD') && pathname === '/') {
        setSecurityHeaders(res, false);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.end(method === 'HEAD' ? undefined : renderDashboardHtml());
        return;
      }

      // Auth check on all /api/* routes when API_KEY is configured
      if (pathname.startsWith('/api/')) {
        if (requiredApiKey) {
          const provided = extractApiKey(req, url);
          if (!constantTimeMatch(provided, requiredApiKey)) {
            sendJson(res, 401, { error: 'Unauthorized: valid API key required' });
            return;
          }
        }
      } else {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }

      const feed = getFeed();

      if (method === 'GET' && pathname === '/api/health') {
        const counts = getCounts(feed.activeAlerts || []);
        sendJson(res, 200, {
          ok: true,
          service: 'market-monitor',
          uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
          startedAt: new Date(startedAtMs).toISOString(),
          updatedAt: feed.updatedAt || null,
          lastScanAt: feed.lastScan?.ranAt || null,
          nextPollAt: feed.lastScan?.nextPollAt || null,
          activeAlertCount: counts.total,
          unacknowledgedCount: counts.unacknowledged,
          countsBySeverity: {
            CRITICAL: counts.critical,
            WARNING: counts.warning,
            OPPORTUNITY: counts.opportunity,
            INFO: counts.info,
          },
          ibkrFlexEnabled: Boolean(config?.ibkrFlex?.token && config?.ibkrFlex?.queryId),
          aiBriefEnabled: Boolean(config?.aiBrief?.enabled),
          suppressAckedNotifications: Boolean(config?.suppressAckedNotifications),
          scanInProgress: Boolean(isScanInProgress()),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/summary') {
        const fmt = (url.searchParams.get('format') || '').toLowerCase();
        const accept = String(req.headers.accept || '').toLowerCase();
        if (fmt === 'markdown' || fmt === 'md' || accept.includes('text/markdown')) {
          sendText(res, 200, formatSummaryMarkdown(feed), 'text/markdown; charset=utf-8');
          return;
        }
        sendJson(res, 200, buildAgentSummary(feed));
        return;
      }

      if (method === 'GET' && pathname === '/api/alerts') {
        const severities = parseCsvParam(url.searchParams.get('severity'));
        const engine = url.searchParams.get('engine');
        const unackedParam = parseBoolParam(url.searchParams.get('unacked'));
        const includeAcked = parseBoolParam(url.searchParams.get('include_acked'));
        const unackedOnly = unackedParam === true || includeAcked === false;
        const sinceMs = parseSinceParam(url.searchParams.get('since'));

        const alerts = filterActiveAlerts(feed, { severities, engine, unackedOnly, sinceMs });
        const counts = getCounts(feed.activeAlerts || []);
        sendJson(res, 200, {
          updatedAt: feed.updatedAt || null,
          total: alerts.length,
          unacknowledged: counts.unacknowledged,
          alerts,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/alerts/history') {
        const limit = url.searchParams.get('limit') || 50;
        const severities = parseCsvParam(url.searchParams.get('severity'));
        const events = parseCsvParam(url.searchParams.get('event'));
        const sinceMs = parseSinceParam(url.searchParams.get('since'));

        const rows = filterHistory(feed, { limit, severities, events, sinceMs });
        sendJson(res, 200, {
          total: rows.length,
          events: rows,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/snapshot') {
        sendJson(res, 200, {
          updatedAt: feed.updatedAt || null,
          lastScan: feed.lastScan || null,
          snapshot: feed.snapshot || null,
          latestDigest: feed.latestDigest || null,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/digest') {
        const fmt = (url.searchParams.get('format') || '').toLowerCase();
        const digest = feed.latestDigest || { dateStr: null, generatedAt: null, text: '' };
        if (fmt === 'text') {
          sendText(res, 200, digest.text || '', 'text/plain; charset=utf-8');
          return;
        }
        sendJson(res, 200, digest);
        return;
      }

      if (method === 'GET' && pathname === '/api/brief') {
        const fmt = (url.searchParams.get('format') || '').toLowerCase();
        const brief = getLatestBrief() || { generatedAt: null, actionRequired: false, provider: null, text: '' };
        if (fmt === 'text') {
          sendText(res, 200, brief.text || '', 'text/plain; charset=utf-8');
          return;
        }
        sendJson(res, 200, brief);
        return;
      }

      if (method === 'POST' && pathname === '/api/brief') {
        const body = await readJsonBody(req);
        if (!triggerBrief) {
          sendJson(res, 503, { error: 'Brief generator unavailable' });
          return;
        }
        const result = await triggerBrief({ notify: body.notify === true });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (method === 'GET' && pathname === '/api/events') {
        setSecurityHeaders(res, true);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
        res.write(`event: connected\ndata: ${JSON.stringify({ ts: new Date().toISOString() })}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/alerts/ack') {
        const body = await readJsonBody(req);
        const all = body.all === true;
        const keys = normalizeAckKeys(body);
        if (!all && keys.length === 0) {
          sendJson(res, 400, { error: 'Provide key, keys[], or all: true' });
          return;
        }
        const { updatedKeys } = acknowledgeAlerts(feed, {
          keys,
          all,
          by: body.by || 'agent',
          note: body.note || '',
        });
        if (updatedKeys.length > 0 && saveFeed) saveFeed(feed);
        const counts = getCounts(feed.activeAlerts || []);
        if (updatedKeys.length > 0) {
          broadcast('ack', { action: 'ack', updatedKeys, unacknowledged: counts.unacknowledged });
        }
        sendJson(res, 200, { ok: true, updatedKeys, unacknowledged: counts.unacknowledged });
        return;
      }

      if (method === 'POST' && pathname === '/api/alerts/unack') {
        const body = await readJsonBody(req);
        const all = body.all === true;
        const keys = normalizeAckKeys(body);
        if (!all && keys.length === 0) {
          sendJson(res, 400, { error: 'Provide key, keys[], or all: true' });
          return;
        }
        const { clearedKeys } = unacknowledgeAlerts(feed, { keys, all });
        if (clearedKeys.length > 0 && saveFeed) saveFeed(feed);
        const counts = getCounts(feed.activeAlerts || []);
        if (clearedKeys.length > 0) {
          broadcast('ack', { action: 'unack', clearedKeys, unacknowledged: counts.unacknowledged });
        }
        sendJson(res, 200, { ok: true, clearedKeys, unacknowledged: counts.unacknowledged });
        return;
      }

      if (method === 'POST' && pathname === '/api/scan') {
        const body = await readJsonBody(req);
        if (!triggerScan) {
          sendJson(res, 503, { error: 'Scan trigger unavailable' });
          return;
        }
        const result = await triggerScan({ notify: body.notify !== false });
        if (result?.busy) {
          sendJson(res, 409, { error: 'Scan already in progress' });
          return;
        }
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
      if (!res.headersSent) {
        sendJson(res, status, { error: err?.message || 'Internal server error' });
      } else {
        res.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const actualHost = typeof addr === 'object' && addr ? addr.address : host;

  async function close() {
    clearInterval(heartbeatTimer);
    for (const res of sseClients) {
      try {
        res.end();
      } catch {}
    }
    sseClients.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    server,
    host: actualHost,
    port: actualPort,
    broadcast,
    close,
  };
}
