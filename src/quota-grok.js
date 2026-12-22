// Grok / xAI quota monitoring. Live numbers come from the signed-in Grok
// billing API (`creditUsagePercent` / GrokBuild product usage). The old
// "CLI exists → 0%" placeholder was a lie and is gone.

import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { parseGrokBillingSnapshot, parseGrokUsageSnapshot, formatGrokTierLabel } from './quota-grok-usage.js';

const GROK_BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits';
const GROK_USER_URL = 'https://cli-chat-proxy.grok.com/v1/user?include=subscription';
const POLL_INTERVAL_MS = 15 * 60 * 1000;
const FIRST_POLL_MS = 8 * 1000;

let _usageSnapshot = null;
let _onUpdate = null;
let _broadcastDeployEvent = null;
let _sessionScanner = null;
let _pollTimer = null;
let _firstPollTimer = null;
let _refreshInFlight = null;
let _request = defaultRequest;
let _readAuth = readGrokAuthFromDisk;
// #7807 — the scheduler stays armed but every tick asks this predicate before it
// touches the network. A hidden runner makes no fetch, no CLI spawn and no probe.
let _pollEnabled = null;

let _state = emptyState('not_configured');

function emptyState(status, extra = {}) {
  return {
    status,
    source: extra.source || 'cache',
    stale: extra.stale ?? status !== 'ok',
    lastUpdated: extra.lastUpdated ?? null,
    weekly: extra.weekly ?? null,
    tier: extra.tier || 'X Premium+',
    account: extra.account || extra.tier || 'X Premium+',
    error: extra.error ?? null,
    authExpired: extra.authExpired ?? false,
  };
}

export function setGrokSessionScanner(fn) {
  if (typeof fn === 'function') {
    _sessionScanner = fn;
  }
}

export function setGrokUsageSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.weekly) {
    _usageSnapshot = null;
    _state = emptyState('not_configured');
    return null;
  }
  _usageSnapshot = snapshot;
  _state = {
    status: 'ok',
    source: snapshot.source || 'grok-cli',
    stale: false,
    lastUpdated: snapshot.lastUpdated || Date.now(),
    weekly: snapshot.weekly,
    tier: snapshot.tier || snapshot.weekly.tier || 'X Premium+',
    account: snapshot.account || snapshot.tier || 'X Premium+',
    error: null,
    authExpired: false,
  };
  if (typeof _onUpdate === 'function') _onUpdate(_state);
  if (typeof _broadcastDeployEvent === 'function') {
    _broadcastDeployEvent({ type: 'quota-provider-update', provider: 'grok', data: _state });
  }
  return _usageSnapshot;
}

export function getGrokUsageSnapshot() {
  return _usageSnapshot;
}

function grokHomeCandidates() {
  const candidates = [];
  if (process.platform === 'win32') {
    candidates.push(join(homedir(), '.grok', 'bin', 'grok.exe'));
    if (process.env.USERPROFILE) candidates.push(join(process.env.USERPROFILE, '.grok', 'bin', 'grok.exe'));
    if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, 'grok', 'bin', 'grok.exe'));
  } else {
    candidates.push(join(homedir(), '.grok', 'bin', 'grok'));
  }
  return candidates.filter(Boolean);
}

function grokInstallPresent() {
  return grokHomeCandidates().some((candidate) => {
    try { return existsSync(candidate); } catch { return false; }
  });
}

export function readGrokAuthFromDisk(readFile = readFileSync) {
  const authPath = join(homedir(), '.grok', 'auth.json');
  try {
    const raw = JSON.parse(readFile(authPath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const entry = Object.values(raw).find((item) => item && typeof item === 'object' && item.key);
    if (!entry?.key) return null;
    return {
      token: String(entry.key),
      userId: entry.user_id || entry.userId || null,
      expiresAt: entry.expires_at || entry.expiresAt || null,
    };
  } catch {
    return null;
  }
}

export function readGrokAuth() {
  return _readAuth();
}

export function setGrokAuthReader(fn) {
  _readAuth = typeof fn === 'function' ? fn : readGrokAuthFromDisk;
}

async function defaultRequest(url, token) {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const err = new Error(`grok billing HTTP ${res.status}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

export function setGrokBillingRequest(fn) {
  _request = typeof fn === 'function' ? fn : defaultRequest;
}

function applyFetchError(err) {
  const message = err?.message || 'fetch failed';
  const authError = [message, err?.body?.error?.message, err?.body?.error?.code,
    err?.body?.message, err?.body?.code, typeof err?.body === 'string' ? err.body : null,
    typeof err?.body?.error === 'string' ? err.body.error : null].filter(Boolean).join(' ');
  const authExpired = Number(err?.status) === 401
    || /\b(?:token|session|credentials?|authentication|auth|jwt)[\s_-]+(?:has[\s_-]+)?expired\b|\bexpired[\s_-]+(?:token|session|credentials?|authentication|auth|jwt)\b/i.test(authError)
    || _state.authExpired;
  if (_usageSnapshot) {
    _state = { ..._state, status: authExpired ? 'auth_expired' : _state.status, authExpired, stale: true, error: message };
    return _state;
  }
  _state = emptyState(authExpired ? 'auth_expired' : 'error', {
    source: 'grok-billing',
    stale: true,
    error: message,
    authExpired,
  });
  return _state;
}

export function getGrokQuotaData() {
  if (_usageSnapshot || _state.authExpired) return _state;
  if (typeof _sessionScanner === 'function') {
    try {
      const scanned = _sessionScanner();
      if (scanned && _usageSnapshot) return _state;
    } catch { /* ignore */ }
  }
  const hasAuth = !!_readAuth();
  const hasCli = grokInstallPresent();
  if (hasAuth || hasCli) {
    return emptyState(_state.status === 'error' ? 'error' : 'not_configured', {
      source: hasAuth ? 'grok-billing' : 'grok-cli',
      stale: true,
      error: _state.error,
    });
  }
  return emptyState('not_configured', { source: 'grok-cli', stale: true });
}

export async function fetchGrokOnDemand() {
  if (_refreshInFlight) return _refreshInFlight;
  _refreshInFlight = (async () => {
    const auth = _readAuth();
    if (!auth) {
      if (typeof _sessionScanner === 'function') {
        try { _sessionScanner(); } catch { /* ignore */ }
      }
      return getGrokQuotaData();
    }
    try {
      const [billing, user] = await Promise.all([
        _request(GROK_BILLING_URL, auth.token),
        _request(GROK_USER_URL, auth.token).catch(() => null),
      ]);
      const snapshot = parseGrokBillingSnapshot(billing, {
        nowMs: Date.now(),
        tier: user?.subscriptionTier || user?.subscription_tier,
      });
      if (!snapshot) throw new Error('grok billing payload unrecognized');
      setGrokUsageSnapshot(snapshot);
      return getGrokQuotaData();
    } catch (err) {
      if (typeof _sessionScanner === 'function') {
        try { _sessionScanner(); } catch { /* ignore */ }
      }
      applyFetchError(err);
      return getGrokQuotaData();
    }
  })();
  try {
    return await _refreshInFlight;
  } finally {
    _refreshInFlight = null;
  }
}

export async function forceGrokRefresh() {
  return fetchGrokOnDemand();
}

export function startGrokQuotaPoller({ broadcastDeployEvent, onUpdate, isEnabled } = {}) {
  _broadcastDeployEvent = broadcastDeployEvent || null;
  _onUpdate = onUpdate || null;
  _pollEnabled = typeof isEnabled === 'function' ? isEnabled : null;
  if (_firstPollTimer || _pollTimer) return getGrokQuotaData();
  const tick = () => {
    // #7807 — the gate is read at tick time, so a runner hidden after the poller
    // started stops being probed on the very next tick, and a runner shown again
    // resumes without restarting the poller.
    if (_pollEnabled && !_pollEnabled()) return;
    fetchGrokOnDemand().catch(() => {});
  };
  _firstPollTimer = setTimeout(() => {
    _firstPollTimer = null;
    tick();
    _pollTimer = setInterval(tick, POLL_INTERVAL_MS);
    _pollTimer.unref?.();
  }, FIRST_POLL_MS);
  _firstPollTimer.unref?.();
  return getGrokQuotaData();
}

export function stopGrokQuotaPoller() {
  if (_firstPollTimer) {
    clearTimeout(_firstPollTimer);
    _firstPollTimer = null;
  }
  if (_pollTimer) {
    clearInterval(_pollTimer);
    _pollTimer = null;
  }
}

export {
  GROK_BILLING_URL,
  GROK_USER_URL,
  parseGrokUsageSnapshot,
  formatGrokTierLabel,
};
