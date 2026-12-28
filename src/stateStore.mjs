import fs from 'node:fs';
import path from 'node:path';

export function loadAlertState(statePath) {
  if (!fs.existsSync(statePath)) {
    return { sentAt: {}, lastDigestDate: null, sentBriefSlots: {}, lastUrgentBriefAtMs: 0 };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      sentAt: parsed.sentAt && typeof parsed.sentAt === 'object' ? parsed.sentAt : {},
      lastDigestDate: parsed.lastDigestDate || null,
      sentBriefSlots: parsed.sentBriefSlots && typeof parsed.sentBriefSlots === 'object' ? parsed.sentBriefSlots : {},
      lastUrgentBriefAtMs: Number(parsed.lastUrgentBriefAtMs || 0),
    };
  } catch {
    return { sentAt: {}, lastDigestDate: null, sentBriefSlots: {}, lastUrgentBriefAtMs: 0 };
  }
}

export function saveAlertState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
}

/**
 * Filter alerts using per-key cooldowns AND clear resolved keys so future re-triggers fire immediately.
 */
export function filterAndTrackAlerts(alerts, state, cooldownHours = 6, nowMs = Date.now()) {
  const cooldownMs = cooldownHours * 3600 * 1000;
  const activeKeys = new Set(alerts.map((a) => a.key));

  // Auto-clear conditions that have resolved — EXCEPT keep radar/watch/fx cooldowns
  // until cooldownMs expires so brief 1-scan flaps across an MA don't spam notifications.
  for (const key of Object.keys(state.sentAt)) {
    if (!activeKeys.has(key)) {
      const isRadarKey = /^(?:radar|watch|fx):/.test(key);
      if (!isRadarKey || nowMs - state.sentAt[key] >= cooldownMs) {
        delete state.sentAt[key];
      }
    }
  }

  const fresh = [];
  for (const alert of alerts) {
    const last = state.sentAt[alert.key];
    if (!last || nowMs - last >= cooldownMs) {
      fresh.push(alert);
    }
  }
  return fresh;
}

export function markAlertsSent(alerts, state, nowMs = Date.now()) {
  for (const a of alerts) {
    state.sentAt[a.key] = nowMs;
  }
}
