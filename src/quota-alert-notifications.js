import cron from 'node-cron';
import { agyDisplayGroups } from './quota-agy-usage.js';

const DAILY_SUMMARY_ALERT_ID = 'daily-summary';
const WINDOW_RESET_ALERT_ID = 'window-reset';
const RESET_DROP_THRESHOLD = 20;

let _dailySummaryTask = null;
let _dailySummaryRegistered = false;
let _previousWindows = new Map();

function _isEnabled(alerts, id) {
  return Array.isArray(alerts) && alerts.some(alert => alert?.id === id && alert.enabled === true);
}

function _pct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function _firstNumber(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function _capacitySignature(limit, fallback) {
  if (!limit || typeof limit !== 'object') return fallback;
  const capacity = _firstNumber(
    limit.total,
    limit.totalCapacity,
    limit.capacity,
    limit.max,
    limit.limit,
    limit.quota,
    limit.tokenLimit,
    limit.token_limit,
    limit.totalTokens,
    limit.total_tokens,
  );
  return capacity !== null ? `capacity:${capacity}` : fallback;
}

function _emitQuotaNotification({ emit, log, label, kind, dedupeKey, meta = {} }) {
  if (typeof emit !== 'function') {
    console.error(`[quota-notification] delivery failed: missing broadcaster for ${kind}`);
    if (typeof log === 'function') log(`[quota-notification] delivery failed: missing broadcaster for ${kind}`);
    return false;
  }

  const event = {
    type: 'quota-alert',
    notificationKind: kind,
    label,
    message: label,
    category: kind,
    dedupeKey,
    timestamp: new Date().toISOString(),
    meta,
  };

  try {
    emit(event);
    if (typeof log === 'function') log(`[quota-notification] queued via NotificationBus: ${kind}`);
    return true;
  } catch (err) {
    const msg = err?.message || String(err);
    console.error(`[quota-notification] delivery failed: ${msg}`);
    if (typeof log === 'function') log(`[quota-notification] delivery failed: ${msg}`);
    return false;
  }
}

function _formatUsed(label, pct) {
  return pct === null ? `${label}: unavailable` : `${label}: ${pct}% used`;
}

function _formatRemaining(label, pct) {
  return pct === null ? `${label}: unavailable` : `${label}: ${pct}% remaining`;
}

function _maxPct(...values) {
  const pcts = values.map(_pct).filter(value => value !== null);
  return pcts.length ? Math.max(...pcts) : null;
}

export function buildDailyQuotaSummaryMessage(quotaData) {
  if (!quotaData || typeof quotaData !== 'object') return null;
  const claudePct = _maxPct(quotaData.claude?.fiveHour?.usedPct, quotaData.claude?.sevenDay?.usedPct);
  const codexPct = _maxPct(quotaData.codex?.usedPct, quotaData.codex?.fiveHour?.usedPct, quotaData.codex?.weekly?.usedPct);
  // #3446a — prefer the `/usage` per-group weekly/5h; fall back to gRPC per-model.
  const agyGroups = quotaData.antigravity?.groups;
  let agyRemaining = null;
  if (agyGroups && typeof agyGroups === 'object') {
    const used = Object.values(agyDisplayGroups(agyGroups))
      .flatMap(group => [group?.weekly?.usedPct, group?.fiveHour?.usedPct])
      .map(_pct).filter(value => value !== null);
    if (used.length) agyRemaining = 100 - Math.max(...used);
  }
  if (agyRemaining === null) {
    const agyModels = Array.isArray(quotaData.antigravity?.models) ? quotaData.antigravity.models : [];
    agyRemaining = agyModels.length
      ? _pct(Math.min(...agyModels.map(model => Number(model.remainingPercent)).filter(Number.isFinite)))
      : null;
  }

  return `Daily quota summary — ${_formatUsed('Claude', claudePct)}, ${_formatUsed('Codex', codexPct)}, ${_formatRemaining('Agy', agyRemaining)}`;
}

function _quotaWindows(quotaData) {
  if (!quotaData || typeof quotaData !== 'object') return [];
  const windows = [];
  const claudeFive = quotaData.claude?.fiveHour;
  const claudeSeven = quotaData.claude?.sevenDay;
  const codexFive = quotaData.codex?.fiveHour;
  const codexWeekly = quotaData.codex?.weekly;

  if (_pct(claudeFive?.usedPct) !== null) {
    windows.push({
      key: 'claude:fiveHour',
      provider: 'claude',
      usedPct: _pct(claudeFive.usedPct),
      capacityKey: _capacitySignature(claudeFive, 'claude:fiveHour'),
      label: 'Claude Max 5-hour window reset — quota restored',
    });
  }
  if (_pct(claudeSeven?.usedPct) !== null) {
    windows.push({
      key: 'claude:sevenDay',
      provider: 'claude',
      usedPct: _pct(claudeSeven.usedPct),
      capacityKey: _capacitySignature(claudeSeven, 'claude:sevenDay'),
      label: 'Claude Max 7-day window reset — quota restored',
    });
  }
  const claudeFable = quotaData.claude?.fable;
  if (_pct(claudeFable?.usedPct) !== null) {
    windows.push({
      key: 'claude:fable',
      provider: 'claude',
      usedPct: _pct(claudeFable.usedPct),
      capacityKey: _capacitySignature(claudeFable, 'claude:fable'),
      label: 'Claude Fable weekly window reset — quota restored',
    });
  }
  if (_pct(codexFive?.usedPct) !== null) {
    windows.push({
      key: 'codex:fiveHour',
      provider: 'codex',
      usedPct: _pct(codexFive.usedPct),
      capacityKey: _capacitySignature(codexFive, 'codex:fiveHour'),
      label: 'Codex 5-hour window reset — quota restored',
    });
  }
  if (_pct(codexWeekly?.usedPct ?? quotaData.codex?.usedPct) !== null) {
    windows.push({
      key: 'codex:weekly',
      provider: 'codex',
      usedPct: _pct(codexWeekly?.usedPct ?? quotaData.codex?.usedPct),
      capacityKey: _capacitySignature(codexWeekly ?? quotaData.codex, 'codex:weekly'),
      label: 'Codex weekly window reset — quota restored',
    });
  }
  const grokWeekly = quotaData.grok?.weekly;
  if (_pct(grokWeekly?.usedPct) !== null) {
    windows.push({
      key: 'grok:weekly',
      provider: 'grok',
      usedPct: _pct(grokWeekly.usedPct),
      capacityKey: _capacitySignature(grokWeekly, 'grok:weekly'),
      label: 'Grok weekly window reset — quota restored',
    });
  }

  // #3446a — prefer the `/usage` per-group weekly + 5h windows; fall back to the
  // gRPC per-model windows when groups are absent (so reset detection never regresses).
  const agyGroups = quotaData.antigravity?.groups;
  if (agyGroups && typeof agyGroups === 'object') {
    for (const [key, group] of Object.entries(agyDisplayGroups(agyGroups))) {
      const label = group.label || key;
      for (const [win, lim] of [['weekly', group.weekly], ['fiveHour', group.fiveHour]]) {
        const used = _pct(lim?.usedPct);
        if (used === null) continue;
        const winLabel = win === 'weekly' ? 'weekly' : '5-hour';
        windows.push({
          key: `agy:${key}:${win}`,
          provider: 'agy',
          usedPct: used,
          capacityKey: _capacitySignature(lim, `agy:${key}:${win}`),
          label: `Agy ${winLabel} window reset — ${label} quota restored`,
        });
      }
    }
  } else {
    const agyModels = Array.isArray(quotaData.antigravity?.models) ? quotaData.antigravity.models : [];
    for (const model of agyModels) {
      const modelId = String(model.modelId || model.id || model.label || '').trim();
      const remaining = _pct(model.remainingPercent);
      if (!modelId || remaining === null) continue;
      windows.push({
        key: `agy:${modelId}`,
        provider: 'agy',
        usedPct: 100 - remaining,
        capacityKey: _capacitySignature(model, `agy:${modelId}`),
        label: `Agy quota window reset — ${model.label || modelId} restored`,
      });
    }
  }

  return windows;
}

export function observeQuotaWindowResets({ alerts, quotaData, emit, log } = {}) {
  if (!_isEnabled(alerts, WINDOW_RESET_ALERT_ID)) {
    _previousWindows = new Map();
    return [];
  }

  const windows = _quotaWindows(quotaData);
  if (!windows.length) return [];

  const emitted = [];
  const nextWindows = new Map();
  for (const win of windows) {
    const previous = _previousWindows.get(win.key);
    nextWindows.set(win.key, { usedPct: win.usedPct, capacityKey: win.capacityKey });
    if (!previous) continue;
    const drop = previous.usedPct - win.usedPct;
    const capacityStable = Boolean(previous.capacityKey && win.capacityKey && previous.capacityKey === win.capacityKey);
    if (drop > RESET_DROP_THRESHOLD && capacityStable) {
      emitted.push(win);
    }
  }
  _previousWindows = nextWindows;

  for (const win of emitted) {
    setTimeout(() => {
      _emitQuotaNotification({
        emit,
        log,
        label: win.label,
        kind: 'quota-window-reset',
        dedupeKey: `quota-window-reset|${win.key}|${Date.now()}`,
        meta: { provider: win.provider, window: win.key, usedPct: win.usedPct },
      });
    }, 0);
  }

  return emitted;
}

export function syncDailyQuotaSummaryScheduler({ alerts, getQuotaData, emit, log } = {}) {
  const enabled = _isEnabled(alerts, DAILY_SUMMARY_ALERT_ID);
  if (!enabled) {
    if (_dailySummaryTask) {
      _dailySummaryTask.stop();
      if (typeof _dailySummaryTask.destroy === 'function') _dailySummaryTask.destroy();
      _dailySummaryTask = null;
      _dailySummaryRegistered = false;
      if (typeof log === 'function') log('[quota-daily-summary] scheduler stopped');
    }
    return false;
  }

  if (_dailySummaryRegistered) return true;

  _dailySummaryTask = cron.schedule('0 9 * * *', () => {
    try {
      const quotaData = typeof getQuotaData === 'function' ? getQuotaData() : null;
      const label = buildDailyQuotaSummaryMessage(quotaData);
      if (!label) {
        if (typeof log === 'function') log('[quota-daily-summary] skipped malformed quota data');
        return;
      }
      _emitQuotaNotification({
        emit,
        log,
        label,
        kind: 'quota-daily-summary',
        dedupeKey: `quota-daily-summary|${new Date().toISOString().slice(0, 10)}`,
        meta: { provider: 'summary' },
      });
    } catch (err) {
      const msg = err?.message || String(err);
      console.error(`[quota-daily-summary] scheduler failed: ${msg}`);
      if (typeof log === 'function') log(`[quota-daily-summary] scheduler failed: ${msg}`);
    }
  });
  _dailySummaryRegistered = true;
  if (typeof log === 'function') log('[quota-daily-summary] scheduler registered for 9:00 AM local time using node-cron');
  return true;
}

export function syncQuotaNotificationModules(options = {}) {
  syncDailyQuotaSummaryScheduler(options);
  observeQuotaWindowResets(options);
}
