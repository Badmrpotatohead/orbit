// ── DevTools routes (Phase 2i modular split) ────────────────────────────
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md.
// This is the route group that Phase 1a deliberately LEFT BEHIND when extracting
// auth middleware, because requireDevToolsMode (the gate it uses) sits with the
// DevTools routes themselves rather than near the other require* helpers.
//
// Mounts 12 routes on the passed Express app:
//   • POST /api/dev/credits/{grant,remove}              — admin credit ops via sivants-api
//   • GET  /api/dev/admin/{system-flags, invite-codes, curated-models} — admin proxies
//   • POST /api/dev/admin/invite-codes                  — create invite code
//   • POST /api/dev/admin/curated-models                — add/retire curated models
//   • GET/POST /api/dev/admin/pixellab-ledger            — funded-balance ledger proxy
//   • PATCH /api/dev/admin/invite-codes/:code           — update invite code
//   • GET  /api/devtools/log-tail                       — tail the orbit.log file
//   • GET  /api/devtools/mcp-trace/recent               — recent MCP trace events
//   • GET  /api/devtools/node-identity                  — local machine node identity
//   • GET  /api/devtools/remote-mcp-dev-bypass          — current bypass status
//   • POST /api/devtools/remote-mcp-dev-bypass/{enable,disable,refresh}
//
// Inline middleware MOVED into this file (per the Phase 2i brief):
//   • requireDevToolsMode — only used by DevTools routes, defined locally inside
//     the factory body so each route registration sees the same closure-bound
//     reference. NOT a factory param.
//
// What deliberately STAYS in src/server.js:
//   • getCreditsModule — also called by Phase 2b's stripe routes via mount-time
//     factory params (server.js:20465-20470 owns the lazy import + cache).
//     Passed via factory params here too.
//   • getRemoteMcpDevBypassStatus + saveRemoteMcpDevBypassState — closure
//     functions over the in-memory _remoteMcpDevBypassSession state (server.js
//     ~line 17181). The state is per-app, so passing the closures keeps both
//     producer (writers in server.js) and consumer (this file) in sync.
//   • resolveSivantsJwt + getRecentMcpTraceEvents — module-level helpers.
//     Passed via factory to avoid the circular import (server.js already
//     imports this file).
//
// No late-init traps, no dynamic imports. Cleanest extraction since Phase 2c.

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, statSync } from 'node:fs';
import { getAiAccessGate } from '../ai-access-gate.js';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { log } from '../logger.js';
import { orbitDir } from '../paths.js';
import { resolveOrbitPort } from '../orbit-port.js';
import { summarizeApiUsageOffThread } from '../queue-all-build-worker-client.js';
export { _summarizeUserApiUsageForSettings } from '../api-usage-summary.js';
import { agyDisplayGroups, agyGroupIdentity } from '../quota-agy-usage.js';
import { forceRefresh as forceAgyRefresh, getAgyQuotaData, getAgyUsageSnapshot, startAgyQuotaPoller } from '../quota-agy.js';
import { getGrokQuotaData, forceGrokRefresh, startGrokQuotaPoller } from '../quota-grok.js';
import { readAgySubscriptionQuotaSnapshot } from '../agy-subscription-ingest.js';
import { getSecret, isVaultInitialized } from '../vault.js';
import { extractCodexAccessToken, getCodexAuthStatus, readCodexAuthFile, resolveCodexAuthPath } from '../codex-auth-status.js';
import { syncQuotaNotificationModules } from '../quota-alert-notifications.js';
import {
  isQuotaWarningDismissed,
  normalizeResetToMs,
  quotaDismissalFilePath,
  readQuotaDismissals,
  recordQuotaDismissal,
  validateDismissalRequest,
  windowKeyFromReset,
} from '../quota-alert-dismissals.js';
import { attachUsageSnapshotDeltas } from '../usage-snapshot.js';
import { attachWeekHistory } from '../usage-week-history.js';
import { getSelectableModelCatalog } from '../config.js';
import { providerCliChecksPausedReason } from '../provider-cli-check-policy.js';
import { providerCliSignInSnapshot } from '../provider-cli-signin.js';
import { buildOpenCodeGoQuotaSnapshot } from '../opencode-go-usage.js';
import { HARNESS_STATUSES, inspectHarness } from '../agent-harness-runtime.js';
import {
  isQuotaProviderHidden,
  normalizeQuotaHiddenProviders,
  stripHiddenQuotaProviders,
} from '../quota-provider-visibility.js';

const LOCAL_NODE_ID_PATH = join(orbitDir, 'node_id');

export function _readLocalNodeIdentity(nodeIdPath = LOCAL_NODE_ID_PATH) {
  try {
    const nodeId = readFileSync(nodeIdPath, 'utf8').trim();
    return nodeId
      ? { ok: true, nodeId }
      : { ok: false, error: 'Local node identity file is empty' };
  } catch (err) {
    return {
      ok: false,
      error: err?.code === 'ENOENT' ? 'Local node identity file not found' : 'Local node identity file unreadable',
    };
  }
}

let _resolveSivantsJwtRef = null;
// #4021 — DeepSeek probe: multi-attempt, review-sized, diagnostic.
// 3 sequential calls of ~32 tokens (exercises real generation, not a
// 1-token handshake). Classifies up=3/3, degraded=1-2/3, down=0/3 and
// captures the real failure detail (http status / error name / body snippet).
const DEEPSEEK_PROBE_ATTEMPTS = 3;
const DEEPSEEK_PROBE_TIMEOUT_MS = 10000;
const DEEPSEEK_PROBE_MAX_TOKENS = 32;
const DEEPSEEK_PROBE_HTTP_LABELS = {
  400: 'bad request', 401: 'unauthorized', 402: 'insufficient credits',
  403: 'forbidden', 404: 'not found', 429: 'rate limited', 500: 'server error',
  502: 'bad gateway', 503: 'server busy', 504: 'gateway timeout',
};
const DEEPSEEK_PROBE_NET_LABELS = {
  ECONNRESET: 'connection reset', ECONNREFUSED: 'connection refused',
  ENOTFOUND: 'host not found', ETIMEDOUT: 'connection timed out',
  EAI_AGAIN: 'DNS lookup failed', EPIPE: 'broken pipe',
};

let _deepseekHealthCache = {
  status: 'unknown',
  okCount: 0,
  attempts: 0,
  medianLatencyMs: 0,
  latency_ms: 0,
  checkedAt: null,
  checked_at: null,
  httpStatus: null,
  errorName: null,
  bodySnippet: null,
  lastFail: null,
  error: 'Not probed yet',
};
let _isDeepseekAutoProbeEnabled = false;
let _deepseekAutoProbeInterval = null;

// Turn one failed attempt into a short human cause, e.g. "HTTP 503 — server
// busy", "HTTP 429 — rate limited", "timeout after 10s", "connection reset".
function _describeDeepseekFailure(fail) {
  if (!fail || fail.ok) return null;
  const name = String(fail.errorName || '');
  if (/Timeout|Abort/i.test(name)) return `timeout after ${Math.round(DEEPSEEK_PROBE_TIMEOUT_MS / 1000)}s`;
  if (DEEPSEEK_PROBE_NET_LABELS[name]) return DEEPSEEK_PROBE_NET_LABELS[name];
  if (fail.httpStatus) {
    const label = DEEPSEEK_PROBE_HTTP_LABELS[fail.httpStatus]
      || (fail.bodySnippet ? fail.bodySnippet.replace(/\s+/g, ' ').trim().slice(0, 60) : 'upstream error');
    return `HTTP ${fail.httpStatus} — ${label}`;
  }
  // fetch wraps network failures as a generic TypeError/FetchError when no
  // OS-level cause code is exposed — present that as a network error, not the JS type.
  if (/TypeError|FetchError/i.test(name)) return 'connection error';
  if (fail.bodySnippet) return fail.bodySnippet.replace(/\s+/g, ' ').trim().slice(0, 80);
  return name || 'connection error';
}

async function _runSingleDeepseekProbe(url, headers, body) {
  const start = Date.now();
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(DEEPSEEK_PROBE_TIMEOUT_MS),
    });
    const latency = Date.now() - start;
    const rawText = await response.text().catch(() => '');
    if (response.ok) {
      return { ok: true, httpStatus: response.status, latency, errorName: null, bodySnippet: null };
    }
    return { ok: false, httpStatus: response.status, latency, errorName: null, bodySnippet: rawText.slice(0, 200) };
  } catch (err) {
    const latency = Date.now() - start;
    const rawName = String(err?.name || 'Error');
    const causeCode = err?.cause?.code || err?.code || '';
    // Normalize so the panel can distinguish timeout/abort from network errors.
    const errorName = /Timeout|Abort/i.test(rawName) ? rawName : (causeCode || rawName);
    return { ok: false, httpStatus: null, latency, errorName, bodySnippet: null };
  }
}

async function runDeepseekProbe(urlOverride = null) {
  // #8581 — a probe is not an allowed paid call type: refused before any request.
  try {
    await getAiAccessGate().authorizeSivantsProxy({ callType: 'devtools_probe' });
  } catch (err) {
    return {
      ..._deepseekHealthCache,
      status: 'down', okCount: 0, checkedAt: Date.now(), checked_at: new Date().toISOString(),
      error: err.message, code: err.code,
    };
  }
  const jwt = typeof _resolveSivantsJwtRef === 'function' ? _resolveSivantsJwtRef() : null;
  const headers = { 'Content-Type': 'application/json' };
  if (jwt) headers['Authorization'] = `Bearer ${jwt}`;

  const body = {
    model: 'deepseek-v4-pro',
    messages: [{ role: 'user', content: 'Reply with the word ok.' }],
    max_tokens: DEEPSEEK_PROBE_MAX_TOKENS,
  };
  const url = urlOverride || 'https://api.sivants.com/deepseek/proxy';

  const attempts = [];
  for (let i = 0; i < DEEPSEEK_PROBE_ATTEMPTS; i++) {
    attempts.push(await _runSingleDeepseekProbe(url, headers, body));
  }

  const okCount = attempts.filter(a => a.ok).length;
  const sortedLatency = attempts.map(a => a.latency).sort((a, b) => a - b);
  const medianLatencyMs = sortedLatency.length ? sortedLatency[Math.floor(sortedLatency.length / 2)] : 0;
  // up = 3/3, degraded = 1-2/3, down = 0/3 — review-sized reliability.
  const status = okCount === DEEPSEEK_PROBE_ATTEMPTS ? 'up' : (okCount === 0 ? 'down' : 'degraded');

  const failures = attempts.filter(a => !a.ok);
  let httpStatus = null, errorName = null, bodySnippet = null, lastFail = null;
  if (failures.length) {
    const withStatus = failures.filter(f => f.httpStatus != null);
    // worst status seen = highest HTTP status among failures (or a network error)
    httpStatus = withStatus.length ? Math.max(...withStatus.map(f => f.httpStatus)) : null;
    const worstFail = withStatus.length
      ? withStatus.reduce((a, b) => (b.httpStatus >= a.httpStatus ? b : a))
      : failures[failures.length - 1];
    errorName = worstFail.errorName;
    bodySnippet = worstFail.bodySnippet;
    lastFail = _describeDeepseekFailure(worstFail);
  }

  _deepseekHealthCache = {
    status,
    okCount,
    attempts: DEEPSEEK_PROBE_ATTEMPTS,
    medianLatencyMs,
    latency_ms: medianLatencyMs,
    checkedAt: Date.now(),
    checked_at: new Date().toISOString(),
    httpStatus,
    errorName,
    bodySnippet,
    lastFail,
    error: status === 'up' ? null : (lastFail || 'all probe attempts failed'),
  };
  return _deepseekHealthCache;
}

function setDeepseekAutoProbe(enabled) {
  _isDeepseekAutoProbeEnabled = !!enabled;
  if (_isDeepseekAutoProbeEnabled) {
    if (!_deepseekAutoProbeInterval) {
      _deepseekAutoProbeInterval = setInterval(runDeepseekProbe, 5 * 60 * 1000);
    }
  } else {
    if (_deepseekAutoProbeInterval) {
      clearInterval(_deepseekAutoProbeInterval);
      _deepseekAutoProbeInterval = null;
    }
  }
}

function _resolveHomeDir() {
  // On Windows, Electron's spawn environment may not set USERPROFILE correctly,
  // causing homedir() to return an unexpected path. Check explicit env vars first.
  if (process.platform === 'win32') {
    const fromUserProfile = process.env.USERPROFILE;
    if (fromUserProfile && fromUserProfile.length > 3) return fromUserProfile;
    const fromDrivePath = (process.env.HOMEDRIVE || '') + (process.env.HOMEPATH || '');
    if (fromDrivePath && fromDrivePath.length > 3) return fromDrivePath;
  }
  return homedir();
}

// ── Quota monitor state (#2724) ────────────────────────────────────────────
// _claudeQuota: status-line telemetry (Claude Code POSTs to /api/claude-telemetry).
// Kept only for optional enrichment (model name / context window) — it does NOT
// drive the Claude panel's connected/disconnected state.
export const CLAUDE_AUTH_DOWN_MESSAGE = 'Claude Code is logged out. Open a normal terminal, run claude, then /login. Orbit uses the same login as your terminal.';
const _claudeQuota = { data: null, receivedAt: null };
// _claudeSession (#2942): the SINGLE source of truth for the Claude Max panel.
// The Electron main process captures a claude.ai browser session, polls the
// internal /usage endpoint through that session, and pushes results here via
// POST /api/devtools/quota/claude-session. Replaces #2920's dead OAuth poller.
const _claudeSession = {
  connected: false,
  needsReconnect: false,
  orgId: null,
  orgs: [],
  fiveHour: null,   // { usedPct, resetsAt }
  sevenDay: null,   // { usedPct, resetsAt }
  fable: null,      // { usedPct, resetsAt }
  lastUpdated: null,
  error: null,
  claudeAuthDown: false,
  claudeAuthMessage: null,
  account: null,
  plan: null,
};
// #4730 — tracks the last scheduler deferral (event loop degraded) so the UI
// can show honest copy instead of "refreshing automatically".
const _claudeUsageLastDeferral = { ts: null, reason: null };
const _claudeUsageProbeStatus = {
  lastSuccessAt: null,
  lastFailureAt: null,
  lastFailureReason: null,
  backoffUntil: null,
  backoffReason: null,
  rateLimitCooldownUntil: null,
};

export function setClaudeUsageDeferral(ts, reason) {
  _claudeUsageLastDeferral.ts = ts;
  _claudeUsageLastDeferral.reason = reason || 'deferred';
}

export function setClaudeUsageProbeStatus(update = {}) {
  if (Object.prototype.hasOwnProperty.call(update, 'lastSuccessAt')) _claudeUsageProbeStatus.lastSuccessAt = update.lastSuccessAt;
  if (Object.prototype.hasOwnProperty.call(update, 'lastFailureAt')) _claudeUsageProbeStatus.lastFailureAt = update.lastFailureAt;
  if (Object.prototype.hasOwnProperty.call(update, 'lastFailureReason')) _claudeUsageProbeStatus.lastFailureReason = update.lastFailureReason;
  if (Object.prototype.hasOwnProperty.call(update, 'backoffUntil')) _claudeUsageProbeStatus.backoffUntil = update.backoffUntil;
  if (Object.prototype.hasOwnProperty.call(update, 'backoffReason')) _claudeUsageProbeStatus.backoffReason = update.backoffReason;
  if (Object.prototype.hasOwnProperty.call(update, 'rateLimitCooldownUntil')) _claudeUsageProbeStatus.rateLimitCooldownUntil = update.rateLimitCooldownUntil;
  return { ..._claudeUsageProbeStatus };
}

const _codexQuota  = { data: null, polledAt: null, error: null, errorCount: 0, nextPollAt: null, paused: false };
// _codexSession (#3077): browser session quota, same pattern as _claudeSession.
// Electron main captures a chatgpt.com session and pushes results here via
// POST /api/devtools/quota/codex-session. Takes precedence over _codexQuota.
const _codexSession = {
  connected: false,
  needsReconnect: false,
  fiveHour: null,   // { usedPct, resetsAt }
  weekly: null,     // { usedPct, resetsAt }
  lastUpdated: null,
  error: null,
};

function _apiUsageSourceFromRequest(req) {
  const rawSource = String(req?.query?.source || '').toLowerCase().trim();
  return ['background', 'byok'].includes(rawSource) ? rawSource : null;
}

// #8512 — the API usage summary behind GET /api/devtools/api-usage, shared with
// orbit_usage_quota. Reads Orbit's own recorded API usage rows off-thread; it
// never calls a provider.
export async function readApiUsageSummary({
  range = null,
  days: rawDays = null,
  provider: rawProviderInput = null,
  source: rawSource = null,
  pricing = {},
  summarize = summarizeApiUsageOffThread,
} = {}) {
  const isOneHour = range === '1h';
  const days = isOneHour ? 0 : Math.min(30, Math.max(1, parseInt(rawDays || '7', 10) || 7));
  const rawProvider = String(rawProviderInput || '').toLowerCase().trim();
  const provider = ['gemini', 'anthropic', 'openai', 'deepseek'].includes(rawProvider) ? rawProvider : null;
  const until = Date.now();
  const hourMs = 60 * 60 * 1000;
  const dayMs = 24 * 60 * 60 * 1000;
  const since = isOneHour ? until - hourMs : until - days * dayMs;
  const prevSince = isOneHour ? since - hourMs : since - days * dayMs;
  const source = _apiUsageSourceFromRequest({ query: { source: rawSource } });
  const result = await summarize({
    provider, since, until, prevSince, source, pricing, days, settings: !!source,
  });
  result.range = isOneHour ? '1h' : `${days}d`;
  if (source) result.source = source;
  return result;
}

let _codexPollTimer = null;

export function updateCodexSessionSnapshot(payload = {}) {
  const b = payload || {};
  const hasLimits = b.fiveHour != null || b.weekly != null;
  if (hasLimits) {
    _codexSession.connected = !!b.connected;
    _codexSession.needsReconnect = !!b.needsReconnect;
    _codexSession.fiveHour = b.fiveHour ?? null;
    _codexSession.weekly = b.weekly ?? null;
    _codexSession.lastUpdated = b.lastUpdated ?? (b.connected ? Date.now() : _codexSession.lastUpdated);
  } else if (b.error != null) {
    _codexSession.connected = false;
    _codexSession.needsReconnect = !!b.needsReconnect;
    _codexSession.lastUpdated = b.lastUpdated ?? _codexSession.lastUpdated;
  } else {
    _codexSession.connected = !!b.connected;
    _codexSession.needsReconnect = !!b.needsReconnect;
    _codexSession.fiveHour = null;
    _codexSession.weekly = null;
    _codexSession.lastUpdated = b.lastUpdated ?? (b.connected ? Date.now() : _codexSession.lastUpdated);
  }
  _codexSession.error = b.error ?? null;
  return {
    connected: _codexSession.connected,
    needsReconnect: _codexSession.needsReconnect,
    fiveHour: _codexSession.fiveHour,
    weekly: _codexSession.weekly,
    lastUpdated: _codexSession.lastUpdated,
    error: _codexSession.error,
  };
}

export function updateClaudeSessionSnapshot(payload = {}) {
  const b = payload || {};
  const hasWindows = b.fiveHour != null || b.sevenDay != null || b.fable != null;
  const hasError = b.error != null;
  const authDown = _isClaudeAuthFailureSignature(b);

  _claudeSession.connected = authDown ? false : (b.connected ?? _claudeSession.connected);
  _claudeSession.needsReconnect = authDown ? true : (b.needsReconnect ?? false);
  _claudeSession.orgId = b.orgId ?? _claudeSession.orgId;
  _claudeSession.orgs = b.orgs ?? _claudeSession.orgs;
  _claudeSession.lastUpdated = b.lastUpdated ?? Date.now();
  _claudeSession.error = b.error ?? null;
  _claudeSession.claudeAuthDown = authDown;
  _claudeSession.claudeAuthMessage = authDown
    ? (b.claudeAuthMessage || CLAUDE_AUTH_DOWN_MESSAGE)
    : null;
  if (Object.hasOwn(b, 'account')) _claudeSession.account = typeof b.account === 'string' && b.account.trim() ? b.account.trim() : null;
  if (Object.hasOwn(b, 'plan')) _claudeSession.plan = typeof b.plan === 'string' && b.plan.trim() ? b.plan.trim() : null;

  if (hasWindows) {
    _claudeSession.fiveHour = b.fiveHour ?? null;
    _claudeSession.sevenDay = b.sevenDay ?? null;
    _claudeSession.fable = b.fable ?? null;
  } else if (hasError) {
    // Error refresh — preserve existing windows, do NOT clear them
  } else if (b.connected === false) {
    // Explicit reset only — clear windows
    _claudeSession.fiveHour = null;
    _claudeSession.sevenDay = null;
    _claudeSession.fable = null;
  }

  return {
    connected: _claudeSession.connected,
    needsReconnect: _claudeSession.needsReconnect,
    orgId: _claudeSession.orgId,
    orgs: _claudeSession.orgs,
    fiveHour: _claudeSession.fiveHour,
    sevenDay: _claudeSession.sevenDay,
    fable: _claudeSession.fable,
    lastUpdated: _claudeSession.lastUpdated,
    error: _claudeSession.error,
    claudeAuthDown: _claudeSession.claudeAuthDown,
    claudeAuthMessage: _claudeSession.claudeAuthMessage,
    account: _claudeSession.account,
    plan: _claudeSession.plan,
  };
}

export function _isClaudeAuthFailureSignature(payload = {}) {
  if (payload?.claudeAuthDown === true) return true;
  const text = [
    payload?.error,
    payload?.message,
    payload?.stderr,
    payload?.stdout,
    payload?.raw,
    payload?.renderedScreen,
    payload?.result,
  ].filter(v => v != null).map(v => String(v)).join('\n');
  return /\b401\b/i.test(text)
    || /invalid authentication credentials/i.test(text)
    || /please run\s+\/login/i.test(text);
}

// ── Quota Snapshots & Deltas (#2870) ─────────────────────────────────────────
let _useInMemoryStore = false;
let _hasLoggedPermissionError = false;
let _inMemorySnapshots = [];
let _lastPrunedDate = null;
let _snapshotIntervalTimer = null;
let _configRef = null;
let _broadcastDeployEvent = null;

// ── #7807 — hidden-runner gate ───────────────────────────────────────────────
// A provider is hidden when the persisted settings say so, or when the request
// that triggered the work carries the hidden list the renderer rendered from.
// The union is the safe direction: it can only ever SUPPRESS a probe.
function _quotaHiddenFromRequest(req) {
  try {
    const raw = req?.query?.hidden;
    if (raw === undefined || raw === null || raw === '') return [];
    return normalizeQuotaHiddenProviders(Array.isArray(raw) ? raw : String(raw).split(','));
  } catch {
    return [];
  }
}

function _quotaProviderHiddenForRequest(req, id) {
  if (isQuotaProviderHidden(_configRef?.settings, id)) return true;
  return _quotaHiddenFromRequest(req).includes(id);
}

function _quotaProviderHiddenInSettings(id) {
  return isQuotaProviderHidden(_configRef?.settings, id);
}

function _quotaHiddenSkipResponse(id) {
  return { ok: true, hidden: true, skipped: id };
}

function _getSnapshotsPath() {
  return join(orbitDir, 'quota-snapshots.jsonl');
}

function _pruneQuotaSnapshotsFile(path) {
  try {
    if (!existsSync(path)) return;
    const content = readFileSync(path, 'utf8');
    const lines = content.split('\n');
    const parsed = [];
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const snap = JSON.parse(line);
        if (snap.timestamp && new Date(snap.timestamp).getTime() > sevenDaysAgo) {
          parsed.push(snap);
        }
      } catch (err) {
        console.error(`[quota-snapshots] Corruption during prune: ${err.message}`);
      }
    }
    
    const newContent = parsed.map(s => JSON.stringify(s)).join('\n') + '\n';
    writeFileSync(path, newContent, 'utf8');
  } catch (err) {
    console.error(`[quota-snapshots] Failed to prune snapshots: ${err.message}`);
  }
}

function _appendQuotaSnapshot(snapshot) {
  const path = _getSnapshotsPath();
  const line = JSON.stringify(snapshot) + '\n';
  
  if (_useInMemoryStore) {
    _inMemorySnapshots.push(snapshot);
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    _inMemorySnapshots = _inMemorySnapshots.filter(s => new Date(s.timestamp).getTime() > sevenDaysAgo);
    return;
  }
  
  try {
    const dir = dirname(path);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    
    appendFileSync(path, line, 'utf8');
    
    const todayStr = new Date().toISOString().slice(0, 10);
    if (_lastPrunedDate !== todayStr) {
      _lastPrunedDate = todayStr;
      _pruneQuotaSnapshotsFile(path);
    }
  } catch (err) {
    _useInMemoryStore = true;
    _inMemorySnapshots.push(snapshot);
    if (!_hasLoggedPermissionError) {
      _hasLoggedPermissionError = true;
      console.error(`[quota-snapshots] Permission error or write failed for ${path}: ${err.message}`);
    }
  }
}

const ALERT_FIRED_PATH = join(orbitDir, 'quota-alert-fired.json');

// #7592 — re-arm against the usage window, not the clock. Before this only
// Claude consulted resetsAt; every other provider re-armed 8h after it fired, so
// Grok weekly at 100% re-fired used-80/used-95 while its window was still open
// (logged 2026-09-16 15:49, 22:48, 23:51 — 7h59m apart). The 8h fallback now
// applies only when the provider publishes no reset time at all.
const QUOTA_ALERT_REARM_FALLBACK_MS = 8 * 60 * 60 * 1000;

function _loadAlertFired(path = ALERT_FIRED_PATH) {
  try {
    if (!existsSync(path)) return {};
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch { return {}; }
}

function _saveAlertFired(fired, path = ALERT_FIRED_PATH) {
  try { writeFileSync(path, JSON.stringify(fired, null, 2)); } catch {}
}

// quota-alert-fired.json held a bare ISO timestamp per alert before #7592. Both
// shapes are read; only the object shape is written.
function _alertFiredEntry(value) {
  if (typeof value === 'string') {
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) && ms > 0 ? { firedAt: value, firedAtMs: ms, legacy: true } : null;
  }
  if (value && typeof value === 'object') {
    const ms = new Date(value.firedAt || 0).getTime();
    if (!Number.isFinite(ms) || ms <= 0) return null;
    return { ...value, firedAtMs: ms, legacy: false };
  }
  return null;
}

// The reset time of the limit an alert is currently about, in epoch ms. Used to
// re-arm a previously fired alert when the fired record predates #7592 (it has
// no stored identity) — new records carry their own resetsAt.
function _quotaLimitResetsMs(quotaData, provider, limitType) {
  if (!quotaData) return null;
  if (provider === 'claude') {
    const limit = limitType ? quotaData.claude?.[limitType] : null;
    return normalizeResetToMs(limit?.resetsAt);
  }
  if (provider === 'codex') {
    const limit = limitType === 'weekly' ? quotaData.codex?.weekly
      : limitType === 'fiveHour' ? quotaData.codex?.fiveHour
        : null;
    return normalizeResetToMs(limit?.resetsAt ?? quotaData.codex?.resetsAt);
  }
  if (provider === 'grok') return normalizeResetToMs(quotaData.grok?.weekly?.resetsAt);
  if (provider === 'agy') {
    const groups = quotaData.antigravity?.groups;
    if (!groups || typeof groups !== 'object') return null;
    // The Agy alert keys on the most-constrained group; the earliest published
    // reset is the conservative choice — the window that opens first re-arms.
    const displayed = agyDisplayGroups(groups);
    const resets = Object.values(displayed)
      .map(group => normalizeResetToMs(group?.weekly?.resetsAt ?? group?.fiveHour?.resetsAt))
      .filter(value => value !== null);
    return resets.length ? Math.min(...resets) : null;
  }
  return null;
}

// The window a fired (or currently-firing) alert belongs to: who it is about,
// which limit, and when that limit resets. A stored identity always wins — the
// record must describe the window the alert actually fired for, not the one the
// data happens to show now.
function _quotaAlertWindowIdentity(alert, quotaData, entry = null) {
  const provider = entry?.provider || alert.provider || null;
  const limitType = entry?.limitType || alert.limitType || null;
  const storedResets = normalizeResetToMs(entry?.resetsAt);
  const resetsAtMs = storedResets !== null
    ? storedResets
    : _quotaLimitResetsMs(quotaData, provider, limitType);
  return { provider, limitType, resetsAtMs, windowKey: windowKeyFromReset(resetsAtMs) };
}

// When a previously fired alert may fire again. Exported for tests: the Grok
// weekly regression is exactly this arithmetic.
export function _quotaAlertRearmAtMs(alert, quotaData, entry, now = Date.now()) {
  const record = _alertFiredEntry(entry);
  if (!record) return now;
  const identity = _quotaAlertWindowIdentity(alert, quotaData, record);
  const storedWindow = typeof record.windowKey === 'string' ? record.windowKey : null;
  // A different window is present than the one that fired: this alert has never
  // spoken for the new window, so it may speak now.
  if (storedWindow && identity.windowKey && storedWindow !== identity.windowKey) return record.firedAtMs;
  if (identity.resetsAtMs !== null && identity.resetsAtMs > record.firedAtMs) return identity.resetsAtMs;
  return record.firedAtMs + QUOTA_ALERT_REARM_FALLBACK_MS;
}

// Exported for tests (#7592): the Grok weekly "fires once per window, not every
// 8h" contract is asserted by driving this with temp fired/dismissal paths.
export function _checkQuotaAlerts(alerts, quotaData, options = {}) {
  if (!alerts?.length || !quotaData) return;
  const firedPath = options.firedPath || ALERT_FIRED_PATH;
  const dismissalsPath = options.dismissalsPath || quotaDismissalFilePath();
  const now = options.now ?? Date.now();
  const broadcast = options.broadcast === undefined ? _broadcastDeployEvent : options.broadcast;
  const fired = _loadAlertFired(firedPath);
  let changed = false;

  for (const alert of alerts) {
    if (!alert.enabled) continue;

    const firedEntry = _alertFiredEntry(fired[alert.id]);
    if (firedEntry) {
      const rearmAt = _quotaAlertRearmAtMs(alert, quotaData, firedEntry, now);
      if (now < rearmAt) continue;
      delete fired[alert.id];
      changed = true;
    }

    let currentPct = null;
    let exceeded = false;
    let triggeredDetails = null;

    if (alert.provider === 'all_usage') {
      const candidates = [];
      const addCandidate = (provider, providerName, limitType, limitName, limitObj) => {
        const val = limitObj?.usedPct ?? (typeof limitObj === 'number' ? limitObj : null);
        if (val !== null && val !== undefined && Number.isFinite(Number(val))) {
          candidates.push({
            provider,
            providerName,
            limitType,
            limitName,
            usedPct: Number(val),
            resetsAt: limitObj?.resetsAt ?? null,
          });
        }
      };

      addCandidate('claude', 'Claude', 'fiveHour', '5-hour', quotaData.claude?.fiveHour);
      addCandidate('claude', 'Claude', 'sevenDay', '7-day', quotaData.claude?.sevenDay);
      addCandidate('claude', 'Claude', 'fable', 'Fable', quotaData.claude?.fable);
      addCandidate('codex', 'Codex', 'fiveHour', '5-hour', quotaData.codex?.fiveHour);
      addCandidate('codex', 'Codex', 'weekly', 'weekly', quotaData.codex?.weekly);
      if (!quotaData.codex?.fiveHour && !quotaData.codex?.weekly && quotaData.codex?.usedPct != null) {
        addCandidate('codex', 'Codex', 'usage', null, { usedPct: quotaData.codex.usedPct, resetsAt: quotaData.codex.resetsAt });
      }
      addCandidate('grok', 'Grok', 'weekly', 'weekly', quotaData.grok?.weekly);

      const agGroups = quotaData.antigravity?.groups;
      if (agGroups && typeof agGroups === 'object') {
        for (const [key, group] of Object.entries(agyDisplayGroups(agGroups))) {
          const groupLabel = group.label || agyGroupIdentity(key)?.label || key;
          if (group.weekly?.usedPct != null) {
            addCandidate('agy', `Antigravity (${groupLabel})`, 'weekly', 'weekly', group.weekly);
          }
          if (group.fiveHour?.usedPct != null) {
            addCandidate('agy', `Antigravity (${groupLabel})`, 'fiveHour', '5-hour', group.fiveHour);
          }
        }
      }

      candidates.sort((a, b) => b.usedPct - a.usedPct);
      const top = candidates[0];
      currentPct = top ? top.usedPct : null;
      exceeded = currentPct !== null && currentPct >= alert.threshold;
      if (top) {
        triggeredDetails = {
          provider: top.provider,
          providerName: top.providerName,
          limitType: top.limitType,
          limitName: top.limitName,
          resetsAt: top.resetsAt ?? null,
        };
      }
    } else if (alert.provider === 'claude') {
      const limit = alert.limitType === 'sevenDay'
        ? quotaData.claude?.sevenDay
        : (alert.limitType === 'fable' ? quotaData.claude?.fable : quotaData.claude?.fiveHour);
      currentPct = limit?.usedPct ?? null;
      exceeded = currentPct !== null && currentPct >= alert.threshold;
      triggeredDetails = {
        provider: 'claude',
        providerName: 'Claude',
        limitType: alert.limitType || 'fiveHour',
        limitName: alert.limitType === 'sevenDay' ? '7-day' : (alert.limitType === 'fable' ? 'Fable' : '5-hour'),
        resetsAt: limit?.resetsAt ?? null,
      };
    } else if (alert.provider === 'codex') {
      const limit = alert.limitType === 'weekly' ? quotaData.codex?.weekly : (quotaData.codex?.fiveHour ?? quotaData.codex);
      currentPct = limit?.usedPct ?? quotaData.codex?.usedPct ?? null;
      exceeded = currentPct !== null && currentPct >= alert.threshold;
      triggeredDetails = {
        provider: 'codex',
        providerName: 'Codex',
        limitType: alert.limitType || 'usage',
        limitName: alert.limitType === 'weekly' ? 'weekly' : (alert.limitType === 'fiveHour' ? '5-hour' : null),
        resetsAt: limit?.resetsAt ?? quotaData.codex?.resetsAt ?? null,
      };
    } else if (alert.provider === 'agy') {
      // #3446a — AGY is registered for low-WEEKLY alerts. When the `/usage` CLI
      // snapshot is present, key on the most-constrained group's weekly REMAINING
      // percent; otherwise fall back to the gRPC per-model remaining (legacy shape).
      const ag = quotaData.antigravity;
      const groups = ag?.groups;
      let lowestRemaining = null;
      let lowestGroupLabel = null;
      let lowestResetsAt = null;
      if (groups && typeof groups === 'object') {
        for (const [key, group] of Object.entries(agyDisplayGroups(groups))) {
          const used = group?.weekly?.usedPct;
          if (Number.isFinite(used)) {
            const remaining = 100 - used;
            if (lowestRemaining === null || remaining < lowestRemaining) {
              lowestRemaining = remaining;
              lowestGroupLabel = group?.label || agyGroupIdentity(key)?.label || key;
              lowestResetsAt = group?.weekly?.resetsAt ?? null;
            }
          }
        }
      }
      if (lowestRemaining === null) {
        const models = ag?.models ?? [];
        if (models.length) {
          const minModel = models.reduce((min, m) => (!min || m.remainingPercent < min.remainingPercent ? m : min), null);
          if (minModel) {
            lowestRemaining = minModel.remainingPercent;
            lowestGroupLabel = minModel.displayName || minModel.id;
            lowestResetsAt = minModel.resetTime || minModel.resetsAt || null;
          }
        }
      }
      currentPct = lowestRemaining;
      exceeded = currentPct !== null && currentPct <= alert.threshold;
      triggeredDetails = {
        provider: 'agy',
        providerName: lowestGroupLabel ? `Antigravity (${lowestGroupLabel})` : 'Antigravity',
        limitType: 'remaining',
        limitName: 'remaining',
        resetsAt: lowestResetsAt,
      };
    } else if (alert.provider === 'grok') {
      const grokWeekly = quotaData.grok?.weekly;
      currentPct = grokWeekly?.usedPct ?? null;
      exceeded = currentPct !== null && currentPct >= alert.threshold;
      triggeredDetails = {
        provider: 'grok',
        providerName: 'Grok',
        limitType: 'weekly',
        limitName: 'weekly',
        resetsAt: grokWeekly?.resetsAt ?? null,
      };
    }

    if (!exceeded) continue;

    // #7592 — the window this firing speaks for. It is both the re-arm anchor
    // and the dismissal identity the operator's Dismiss button writes back.
    const windowKey = windowKeyFromReset(triggeredDetails?.resetsAt);
    const dismissalInput = windowKey
      ? { provider: triggeredDetails?.provider, limitType: triggeredDetails?.limitType, windowKey }
      : null;
    const dismissed = dismissalInput
      ? isQuotaWarningDismissed(dismissalInput, { filePath: dismissalsPath, now })
      : false;

    fired[alert.id] = {
      firedAt: new Date(now).toISOString(),
      provider: triggeredDetails?.provider || alert.provider || null,
      providerName: triggeredDetails?.providerName || null,
      limitType: triggeredDetails?.limitType || alert.limitType || null,
      resetsAt: triggeredDetails?.resetsAt ?? null,
      windowKey: windowKey,
      dismissed,
    };
    changed = true;

    if (dismissed) {
      // Still recorded, so the alert stays quiet for the rest of this window and
      // re-arms only when the window changes.
      log(`[quota-alert] suppressed (dismissed for ${windowKey}): ${alert.id}`);
      continue;
    }

    const label = _quotaAlertLabel(alert, currentPct, triggeredDetails);
    if (typeof broadcast === 'function') {
      broadcast({
        type: 'quota-alert',
        alertId: alert.id,
        provider: triggeredDetails?.provider || alert.provider,
        providerName: triggeredDetails?.providerName || null,
        limitType: triggeredDetails?.limitType || alert.limitType,
        windowKey,
        threshold: alert.threshold,
        currentPct,
        label,
        message: label,
      });
    }
    log(`[quota-alert] fired: ${alert.id} at ${currentPct}% (${label})`);
  }

  if (changed) _saveAlertFired(fired, firedPath);
}

function _syncQuotaNotifications(alerts, quotaData) {
  try {
    syncQuotaNotificationModules({
      alerts,
      quotaData,
      // #7807 — the daily-summary cron reads through this accessor at 9:00 AM,
      // long after the strip happened for the current cycle. It gets the same
      // strip so a hidden runner can never appear in the digest either.
      getQuotaData: () => stripHiddenQuotaProviders(getQuotaData(), _configRef?.settings),
      emit: _broadcastDeployEvent,
      log,
    });
  } catch (err) {
    console.error('[quota-notification] observer skipped:', err.message);
    log(`[quota-notification] observer skipped: ${err.message}`);
  }
}

function _processQuotaAlertCycle(alerts, quotaData) {
  if (!quotaData) return;
  // #7807 — a hidden runner must not fire a threshold alert, a window-reset
  // notification, or appear in the daily summary. The alert machinery and the
  // notification observers both run on the same stripped copy, so no surface can
  // see a hidden provider's numbers.
  const visible = stripHiddenQuotaProviders(quotaData, _configRef?.settings);
  _checkQuotaAlerts(alerts, visible);
  _syncQuotaNotifications(alerts, visible);
}

function _broadcastQuotaUpdated(provider) {
  if (typeof _broadcastDeployEvent !== 'function') return;
  _broadcastDeployEvent({ type: 'quota-updated', provider, timestamp: new Date().toISOString() });
}

export function _quotaAlertLabel(alert, currentPct, details = {}) {
  const pct = Math.round(currentPct ?? 0);
  if (alert.provider === 'grok' || details?.provider === 'grok') {
    return `Grok weekly quota at ${pct}% used (threshold: ${alert.threshold}%)`;
  }
  if (alert.provider === 'agy' || details?.provider === 'agy') {
    const agyName = details?.providerName || 'Antigravity';
    return `${agyName} quota low — ${pct}% remaining (threshold: ${alert.threshold}%)`;
  }
  const provider = details?.provider || alert.provider;
  const providerName = details?.providerName
    || (provider === 'claude' ? 'Claude' : provider === 'codex' ? 'Codex' : 'Provider');
  const limitType = details?.limitType || alert.limitType;
  const limitName = details?.limitName
    || (limitType === 'sevenDay' ? '7-day'
      : limitType === 'fiveHour' ? '5-hour'
      : limitType === 'fable' ? 'Fable'
      : limitType === 'weekly' ? 'weekly'
      : '');
  const limitPart = limitName ? ` ${limitName}` : '';
  return `${providerName}${limitPart} quota at ${pct}% used (threshold: ${alert.threshold}%)`;
}

function _appendQuotaSnapshotFireAndForget() {
  setTimeout(() => {
    try {
      const snap = {
        timestamp: new Date().toISOString(),
        claude: {
          fiveHourUsedPct: _claudeSession.fiveHour?.usedPct ?? null,
          sevenDayUsedPct: _claudeSession.sevenDay?.usedPct ?? null,
          fableUsedPct: _claudeSession.fable?.usedPct ?? null,
          fiveHourResetsAt: _claudeSession.fiveHour?.resetsAt ?? null,
          sevenDayResetsAt: _claudeSession.sevenDay?.resetsAt ?? null,
          fableResetsAt: _claudeSession.fable?.resetsAt ?? null,
        },
        codex: {
          usedPct: _codexQuota.data?.usedPct ?? null,
          resetsAt: _codexQuota.data?.resetsAt ?? null,
        },
        agy: (() => {
          // #3446a — prefer the `/usage` per-group weekly/5h snapshot; fall back to
          // the gRPC per-model remaining when groups are absent.
          const usage = getAgyUsageSnapshot();
          if (usage?.groups) {
            const grp = (g) => g ? {
              weeklyUsedPct: g.weekly?.usedPct ?? null,
              weeklyResetsAt: g.weekly?.resetsAt ?? null,
              fiveHourUsedPct: g.fiveHour?.usedPct ?? null,
              fiveHourResetsAt: g.fiveHour?.resetsAt ?? null,
            } : null;
            return Object.fromEntries(Object.entries(agyDisplayGroups(usage.groups)).map(([key, group]) => [key, grp(group)]));
          }
          return getAgyQuotaData().models?.map(m => ({ model: m.modelId, remainingPercent: m.remainingPercent })) ?? null;
        })(),
      };
      _appendQuotaSnapshot(snap);
    } catch (err) {
      console.error(`[quota-snapshots] Failed to take snapshot: ${err.message}`);
    }
  }, 0);
}

function _readQuotaSnapshots() {
  if (_useInMemoryStore) {
    return _inMemorySnapshots;
  }
  
  const path = _getSnapshotsPath();
  if (!existsSync(path)) return [];
  
  try {
    const content = readFileSync(path, 'utf8');
    const lines = content.split('\n');
    const snaps = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const snap = JSON.parse(line);
        snaps.push(snap);
      } catch (err) {
        console.error(`[quota-snapshots] JSONL corruption detected: ${err.message}`);
        return [];
      }
    }
    return snaps;
  } catch (err) {
    console.error(`[quota-snapshots] Error reading snapshots: ${err.message}`);
    return [];
  }
}

function _findMidnightSnapshot(snaps, midnightMs) {
  if (!snaps || snaps.length === 0) return null;
  
  let closestSnap = null;
  let minDiff = Infinity;
  
  for (const snap of snaps) {
    if (!snap.timestamp) continue;
    const t = new Date(snap.timestamp).getTime();
    if (isNaN(t)) continue;
    
    const diff = Math.abs(t - midnightMs);
    if (diff < minDiff) {
      minDiff = diff;
      closestSnap = snap;
    }
  }
  
  if (minDiff > 24 * 60 * 60 * 1000) {
    return null;
  }
  
  return closestSnap;
}

function _calculateTodayDeltas() {
  const snaps = _readQuotaSnapshots();
  const now = new Date();
  const midnightUTC = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0));
  const midnightMs = midnightUTC.getTime();
  
  const midSnap = _findMidnightSnapshot(snaps, midnightMs);
  
  const result = {
    claudeFiveHour: null,
    claudeSevenDay: null,
    codex: null
  };
  
  if (!midSnap) {
    return result;
  }
  
  const currClaudeFive = _claudeSession.fiveHour?.usedPct ?? null;
  const midClaudeFive = midSnap.claude?.fiveHourUsedPct;
  if (currClaudeFive != null && midClaudeFive != null) {
    result.claudeFiveHour = Math.max(0, currClaudeFive - midClaudeFive);
  }

  const currClaudeSeven = _claudeSession.sevenDay?.usedPct ?? null;
  const midClaudeSeven = midSnap.claude?.sevenDayUsedPct;
  if (currClaudeSeven != null && midClaudeSeven != null) {
    result.claudeSevenDay = Math.max(0, currClaudeSeven - midClaudeSeven);
  }

  const currClaudeFable = _claudeSession.fable?.usedPct ?? null;
  const midClaudeFable = midSnap.claude?.fableUsedPct;
  if (currClaudeFable != null && midClaudeFable != null) {
    result.claudeFable = Math.max(0, currClaudeFable - midClaudeFable);
  }
  
  const currCodex = _codexQuota.data?.usedPct;
  const midCodex = midSnap.codex?.usedPct;
  if (currCodex != null && midCodex != null) {
    result.codex = Math.max(0, currCodex - midCodex);
  }
  
  return result;
}

function _readPercent(value) {
  if (!value || typeof value !== 'object') return null;
  const raw = value.used_percentage
    ?? value.used_percent
    ?? value.usedPercentage
    ?? value.usedPct
    ?? value.used_pct
    ?? value.percent_used
    ?? value.percentUsed
    ?? value.percentage
    ?? value.percent;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : null;
}

function _readCodexUsedPct(value) {
  if (!value || typeof value !== 'object') return null;
  const usedPct = _readPercent(value);
  if (usedPct !== null) return usedPct;

  const remainingRaw = value.remaining_percentage
    ?? value.remainingPercentage
    ?? value.remainingPct
    ?? value.remaining_pct
    ?? value.percent_remaining
    ?? value.percentRemaining
    ?? value.remaining;
  const remainingPct = Number(remainingRaw);
  return Number.isFinite(remainingPct)
    ? Math.max(0, Math.min(100, Math.round(100 - remainingPct)))
    : null;
}

function _firstPositiveNumber(...values) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function _firstCodexCapacity(value, windowType = null) {
  if (!value || typeof value !== 'object') return null;
  if (windowType === 'fiveHour') {
    return _firstPositiveNumber(
      value.wham_token_5h,
      value.five_hour_limit,
      value.fiveHourLimit,
      value.five_hour_capacity,
      value.fiveHourCapacity,
    );
  }
  if (windowType === 'weekly') {
    return _firstPositiveNumber(
      value.wham_token_daily,
      value.weekly_limit,
      value.weeklyLimit,
      value.weekly_capacity,
      value.weeklyCapacity,
    );
  }
  return _firstPositiveNumber(
    value.total,
    value.total_capacity,
    value.totalCapacity,
    value.capacity,
    value.limit,
    value.max,
    value.quota,
    value.token_limit,
    value.tokenLimit,
  );
}

function _readEpochSeconds(value) {
  if (!value) return null;
  const ms = typeof value === 'number'
    ? (value > 1e12 ? value : value * 1000)
    : new Date(value).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

export function _mergeQuotaUsedPct(...values) {
  let merged = null;
  for (const value of values) {
    const pct = typeof value === 'number' ? Math.max(0, Math.min(100, Math.round(value))) : null;
    if (pct === null) continue;
    merged = merged === null ? pct : Math.max(merged, pct);
  }
  return merged;
}

export function _applySivantsModelsUpdate(body = {}, diskConfig = {}, {
  callTypeDefaults,
  pricing,
  sanitizeModels,
} = {}) {
  const callTypes = Object.keys(callTypeDefaults || {});
  const current = sanitizeModels(diskConfig.sivants_models, pricing);
  const errors = [];
  for (const [key, value] of Object.entries(body || {})) {
    if (!callTypes.includes(key)) {
      errors.push(`Invalid call type '${key}'`);
      continue;
    }
    if (value !== null && value !== 'auto' && value !== 'default' && (typeof value !== 'string' || !pricing[value])) {
      errors.push(`Invalid model '${value}' for call type '${key}'`);
    } else {
      current[key] = value;
    }
  }
  if (errors.length) return { ok: false, errors };
  diskConfig.sivants_models = sanitizeModels(current, pricing);
  return { ok: true, models: diskConfig.sivants_models };
}

function _readClaudeWindowStart(limit) {
  if (!limit || typeof limit !== 'object') return null;
  return _readEpochSeconds(
    limit.window_start
    ?? limit.windowStart
    ?? limit.window_start_time
    ?? limit.windowStartTime
    ?? limit.started_at
    ?? limit.startedAt
    ?? limit.start_time
    ?? limit.startTime
    ?? limit.starts_at
    ?? limit.startsAt
  );
}

function _normalizeClaudeLimit(limit, windowSeconds) {
  if (!limit || typeof limit !== 'object') return null;
  const usedPct = _readPercent(limit);
  const explicitReset = _readEpochSeconds(
    limit.resets_at
    ?? limit.resetsAt
    ?? limit.reset_at
    ?? limit.resetAt
    ?? limit.reset_time
    ?? limit.resetTime
    ?? limit.window_end
    ?? limit.windowEnd
    ?? limit.window_end_time
    ?? limit.windowEndTime
  );
  const start = _readClaudeWindowStart(limit);
  return {
    usedPct,
    resetsAt: explicitReset ?? (start ? start + windowSeconds : null),
  };
}

function _startQuotaSnapshotInterval() {
  if (_snapshotIntervalTimer) clearInterval(_snapshotIntervalTimer);
  _appendQuotaSnapshotFireAndForget();
  _snapshotIntervalTimer = setInterval(() => {
    _appendQuotaSnapshotFireAndForget();
  }, 50 * 60 * 1000);
}

function _normalizeAgyStatusLineMeter(event = {}) {
  const meter = String(event.meter || '').toLowerCase();
  const remainingFraction = Number(event.lastRemainingFraction);
  if (!Number.isFinite(remainingFraction)) return null;
  const usedPct = Math.max(0, Math.min(100, Math.round((1 - remainingFraction) * 100)));
  // The group comes from the meter name itself (window words dropped), so a new
  // family needs no mapping here; an unnamed meter stays the Gemini group.
  const groupIdentity = agyGroupIdentity(meter
    .replace(/\b(5h|five|5-hour|5_hour|hour|weekly|week|limit|remaining|quota)\b/g, ' ')
    .replace(/[_-]+/g, ' ')) || agyGroupIdentity('gemini');
  const groupKey = groupIdentity.key;
  const windowKey = /\b(5h|five|5-hour|5_hour|hour)\b/i.test(meter) ? 'fiveHour' : 'weekly';
  const resetSeconds = Number(event.resetInSeconds);
  const resetsAt = event.resetTime
    ? Math.floor(new Date(event.resetTime).getTime() / 1000)
    : (Number.isFinite(resetSeconds) ? Math.floor((Date.now() + resetSeconds * 1000) / 1000) : null);
  return {
    groupKey,
    groupLabel: groupIdentity.label,
    windowKey,
    value: {
      usedPct,
      remainingPct: Math.max(0, Math.min(100, Math.round(remainingFraction * 100))),
      resetsAt: Number.isFinite(resetsAt) ? resetsAt : null,
      resetsInText: Number.isFinite(resetSeconds) ? `Refreshes in ${Math.max(0, Math.round(resetSeconds / 60))}m` : null,
      source: 'agy-statusline',
      meter: event.meter || null,
      firstRemainingFraction: event.firstRemainingFraction ?? null,
      lastRemainingFraction: event.lastRemainingFraction ?? null,
      conversationId: event.conversationId || null,
      modelId: event.modelId || null,
    },
  };
}

function _buildAgyStatusLineGroups(snapshot) {
  if (!snapshot?.meters || typeof snapshot.meters !== 'object') return null;
  const groups = {};
  for (const event of Object.values(snapshot.meters)) {
    const normalized = _normalizeAgyStatusLineMeter(event);
    if (!normalized) continue;
    groups[normalized.groupKey] ||= { label: normalized.groupLabel, weekly: null, fiveHour: null };
    groups[normalized.groupKey][normalized.windowKey] = normalized.value;
  }
  const displayed = agyDisplayGroups(groups);
  return Object.keys(displayed).length ? displayed : null;
}

// #3446a — assemble the antigravity slot. ALL AGY data lives here (never in
// quota.claude / quota.gemini). Prefers the `/usage` CLI snapshot (per-group
// weekly + 5h, parsed from the hidden `agy` spawn); falls back to the on-demand
// gRPC poller (per-model 5h-style remaining) so the 5h display never regresses.
export function _buildAntigravitySlot(agyData, agyUsage, now = Date.now(), staleMs = 10 * 60 * 1000, agyStatusLine = null) {
  // One display policy for every path out of this builder: Claude & GPT usage
  // never reaches the Antigravity card, and any other family does.
  const usageGroups = agyUsage?.groups ? agyDisplayGroups(agyUsage.groups) : null;
  const hasUsage = !!(usageGroups && Object.keys(usageGroups).length);
  const usageLastUpdated = agyUsage?.lastUpdated || null;
  const usageStale = !!(usageLastUpdated && now - usageLastUpdated > staleMs);
  const statusLineGroups = _buildAgyStatusLineGroups(agyStatusLine);
  const statusLineLastUpdated = agyStatusLine?.lastUpdated || null;
  const statusLineFresh = !!(statusLineGroups && statusLineLastUpdated && now - statusLineLastUpdated <= staleMs);
  if (hasUsage && (!usageStale || !statusLineFresh)) {
    const lastUpdated = usageLastUpdated || now;
    const mergedGroups = { ...usageGroups };
    const models = Array.isArray(agyData?.models) ? agyData.models : [];
    const gemini = models.find(m => String(m.modelId || m.label || '').toLowerCase().includes('gemini')) || models[0];
    if (gemini && gemini.remainingPercent != null) {
      const modelUsed = Math.max(0, Math.min(100, Math.round(100 - gemini.remainingPercent)));
      const modelRemaining = gemini.remainingPercent;
      const resetsAt = gemini.resetTime ? Math.floor(new Date(gemini.resetTime).getTime() / 1000) : null;
      if (mergedGroups.gemini) {
        const g = { ...mergedGroups.gemini };
        // GetUserStatus remainingFraction is the 5-hour window only. Never copy it onto weekly.
        if (!g.fiveHour) {
          g.fiveHour = { usedPct: modelUsed, remainingPct: modelRemaining, resetsAt, resetsInText: null, source: 'loopback-5h' };
        }
        mergedGroups.gemini = g;
      }
    }
    return {
      status: 'ok',
      source: 'usage-cli',
      quotaSource: 'usage-cli',
      freshnessSource: 'usage-cli',
      stale: usageStale,
      degraded: usageStale,
      staleReason: usageStale ? 'usage panel stale' : null,
      lastUpdated,
      authMode: 'subscription',
      account: agyUsage.account || null,
      groups: mergedGroups,
      statusLineQuota: statusLineGroups ? { lastUpdated: statusLineLastUpdated, groups: statusLineGroups } : null,
      // Retain gRPC fallback fields so nothing that reads them breaks; the card
      // prefers `groups` when present.
      models: Array.isArray(agyData?.models) ? agyData.models : [],
      credits: agyData?.credits ?? null,
      tier: agyData?.tier ?? null,
      error: null,
    };
  }
  if (statusLineFresh) {
    return {
      status: hasUsage && usageStale ? 'degraded' : 'ok',
      source: 'agy-statusline',
      quotaSource: 'agy-statusline',
      freshnessSource: 'status-line',
      stale: false,
      degraded: hasUsage && usageStale,
      staleReason: hasUsage && usageStale ? 'usage panel stale; using status-line quota telemetry' : null,
      lastUpdated: statusLineLastUpdated,
      authMode: 'subscription',
      account: agyUsage?.account || null,
      groups: statusLineGroups,
      usagePanel: hasUsage ? { lastUpdated: usageLastUpdated, stale: usageStale, groups: usageGroups } : null,
      models: Array.isArray(agyData?.models) ? agyData.models : [],
      credits: agyData?.credits ?? null,
      tier: agyData?.tier ?? null,
      error: null,
    };
  }
  // Fallback: gRPC / cache shape. remainingFraction is the 5-hour window only.
  // Do not invent a weekly 0% row from a full 5-hour window, and do not invent
  // groups when nothing was measured.
  let fallbackGroups = hasUsage ? usageGroups : null;
  const models = Array.isArray(agyData?.models) ? agyData.models : [];
  const gemini = models.find(m => String(m.modelId || m.label || '').toLowerCase().includes('gemini')) || models[0];
  if (gemini && gemini.remainingPercent != null) {
    const remainingPct = gemini.remainingPercent;
    const usedPct = Math.max(0, Math.min(100, Math.round(100 - remainingPct)));
    const resetsAt = gemini.resetTime ? Math.floor(new Date(gemini.resetTime).getTime() / 1000) : null;
    const existing = fallbackGroups?.gemini || {};
    fallbackGroups = {
      ...(fallbackGroups || {}),
      gemini: {
        label: existing.label || 'Gemini Models',
        weekly: existing.weekly?.usedPct != null ? existing.weekly : null,
        fiveHour: existing.fiveHour?.usedPct != null
          ? existing.fiveHour
          : { usedPct, remainingPct, resetsAt, resetsInText: null, source: 'loopback-5h' },
      },
    };
  }
  return {
    ...agyData,
    authMode: 'subscription',
    quotaSource: agyData?.source || 'cache',
    freshnessSource: agyData?.source || 'cache',
    groups: fallbackGroups,
    account: agyUsage?.account || null,
    error: agyData.status === 'unavailable' ? (agyData.error || 'Unable to retrieve quota data') : null,
  };
}

// ── #4693 — Claude telemetry as the PRIMARY quota source ────────────────────
// The Claude Code status line POSTs /api/claude-telemetry on every local turn,
// carrying a `rate_limits` object. That free stream is now the primary source
// for the Claude usage bars; the expensive /usage PTY probe (which lands in
// `_claudeSession`) is a rare, account-confirmed fallback. These helpers read
// the telemetry `rate_limits` shape defensively — the 2026-07-06 CLI reshaped
// the payload and the new field names are unconfirmed, so we probe several
// candidate keys and tolerate null at every level.
const CLAUDE_TELEMETRY_STALE_MS = 20 * 60 * 1000;

function _readClaudeWindowPct(win) {
  if (!win || typeof win !== 'object') return null;
  const candidates = [
    win.used_pct, win.usedPct, win.used_percentage, win.usedPercentage,
    win.percent_used, win.percentUsed, win.percentage, win.percent, win.used,
  ];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n)) return Math.max(0, Math.min(100, Math.round(n)));
  }
  return null;
}

function _readClaudeWindowReset(win) {
  if (!win || typeof win !== 'object') return null;
  const raw = win.resets_at ?? win.resetsAt ?? win.reset_at ?? win.resetAt ?? win.reset ?? null;
  if (raw == null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    // Heuristic: values above ~1e12 are epoch ms; below are epoch seconds.
    return raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
  }
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
}

// Translate a telemetry `rate_limits` object into { fiveHour, sevenDay, fable } windows
// (each { usedPct, resetsAt } in epoch seconds), or null when nothing parseable.
function _extractClaudeRateLimitWindows(rateLimits) {
  if (!rateLimits || typeof rateLimits !== 'object') return null;
  const pick = (...keys) => {
    for (const k of keys) {
      const v = rateLimits[k];
      if (v && typeof v === 'object') return v;
    }
    return null;
  };
  const toWindow = (win) => {
    const usedPct = _readClaudeWindowPct(win);
    if (usedPct == null) return null;
    return { usedPct, resetsAt: _readClaudeWindowReset(win) };
  };
  const fiveHour = toWindow(pick('five_hour', 'fiveHour', '5h', 'session', 'primary'));
  const sevenDay = toWindow(pick('seven_day', 'sevenDay', '7d', 'week', 'weekly', 'secondary'));
  const fable = toWindow(pick('fable', 'fableWeekly', 'fable_weekly', 'seven_day_fable', 'sevenDayFable'));
  if (!fiveHour && !sevenDay && !fable) return null;
  return { fiveHour, sevenDay, fable };
}

// Exported for src/server.js (the probe/scheduler owner, a separate module that
// cannot see the `_claudeQuota` binding). The staleness gate on the probe MUST
// read this real timestamp — a bare `_claudeQuota?.receivedAt` in server.js
// resolves to undefined and the gate silently no-ops.
export function getClaudeTelemetryState() {
  return { data: _claudeQuota.data, receivedAt: _claudeQuota.receivedAt };
}

// Fresh == received within staleMs AND carrying parseable rate-limit windows.
// Requiring usable windows means the probe is only skipped when telemetry is
// actually serving the drawer; telemetry that arrives without usable data does
// not suppress the account-confirmed probe.
export function isClaudeTelemetryFresh(staleMs = CLAUDE_TELEMETRY_STALE_MS) {
  const ts = _claudeQuota.receivedAt;
  if (!ts) return false;
  if ((Date.now() - ts) > Math.max(0, Number(staleMs) || 0)) return false;
  return !!_extractClaudeRateLimitWindows(_claudeQuota.data?.rate_limits);
}

// #7626a — OpenCode Go quota drawer entry. There is no live API to poll (Go
// exposes none — see opencode-go-usage.js header), so this is computed on
// demand from OpenCode's local records and cached for a short TTL: the drawer's
// own refresh cadence (its 60s auto-refresh timer plus the operator's refresh
// button) already decides how often this runs — this TTL only prevents the
// SQLite read from repeating for two requests that land within the same burst
// (e.g. the sidebar widget and the drawer both fetching on drawer-open). It is
// NOT a new poll/timer: nothing here schedules its own tick.
const OPENCODE_GO_CACHE_TTL_MS = 30_000;
let _openCodeGoCache = { status: 'not_configured', credentialed: false, lastUpdated: 0, models: [] };
let _commandCodeUsage = { status: 'not_configured', installed: false, credentialed: false, usageReported: false };

async function refreshCommandCodeUsage() {
  const configuredPath = _configRef?.settings?.agentHarnesses?.commandcode?.executablePath;
  const probe = await inspectHarness('commandcode', { provider: 'commandcode', configuredPath });
  _commandCodeUsage = {
    status: probe.status === HARNESS_STATUSES.PAUSED ? 'paused' : (probe.status === HARNESS_STATUSES.READY ? 'ok' : 'not_configured'),
    installed: probe.status !== HARNESS_STATUSES.NOT_INSTALLED && probe.status !== HARNESS_STATUSES.ERROR,
    credentialed: probe.status === HARNESS_STATUSES.READY,
    usageReported: false,
    reason: probe.reason || null,
  };
  return _commandCodeUsage;
}
let _openCodeGoRefreshInFlight = null;

export function _getCachedOpenCodeGoQuota() {
  return _openCodeGoCache;
}

export async function refreshOpenCodeGoQuotaIfStale({ now = Date.now(), ttlMs = OPENCODE_GO_CACHE_TTL_MS } = {}) {
  if (_openCodeGoRefreshInFlight) return _openCodeGoRefreshInFlight;
  if (_openCodeGoCache.lastUpdated && (now - _openCodeGoCache.lastUpdated) < ttlMs) return _openCodeGoCache;
  _openCodeGoRefreshInFlight = (async () => {
    const startedAtMs = Date.now();
    try {
      // #8558 - the TTL runs from when the read FINISHED. Stamping the start time
      // let a slow `opencode auth list` + `opencode db` (up to 20s each under load)
      // consume the whole 30s window, so the next request re-spawned both at once.
      const snapshot = await buildOpenCodeGoQuotaSnapshot({ now });
      _openCodeGoCache = { ...snapshot, lastUpdated: now + (Date.now() - startedAtMs) };
    } catch (err) {
      // A failed read must never crash the quota route — preserve the last good
      // cache and just note the error, same policy as the other quota sources.
      _openCodeGoCache = { ..._openCodeGoCache, status: 'error', error: err?.message || String(err), lastUpdated: now };
      log(`[quota-opencode-go] refresh failed: ${err?.message || err}`);
    } finally {
      _openCodeGoRefreshInFlight = null;
    }
    return _openCodeGoCache;
  })();
  return _openCodeGoRefreshInFlight;
}

// Test-only: reset the module-level cache between suites.
export function _resetOpenCodeGoQuotaCacheForTests() {
  _openCodeGoCache = { status: 'not_configured', credentialed: false, lastUpdated: 0, models: [] };
  _openCodeGoRefreshInFlight = null;
}

export function getQuotaData() {
  const cd = _claudeQuota.data; // telemetry — model / context window enrichment + rate_limits
  const now = Date.now();
  const STALE_MS = 10 * 60 * 1000;
  const codexAuthMode = _codexQuotaAuthMode();

  // #2942/#4693 — the Claude usage bars are driven by whichever source is the
  // most recent truth. Telemetry (this machine's status line, an "estimate") is
  // primary when fresh; the captured-session /usage probe ("account-confirmed")
  // wins whenever it is newer (e.g. right after an on-demand refresh).
  // 'not_configured' renders the Connect card; 'error' renders Reconnect;
  // 'ok'/'stale' render the usage bars.
  const cs = _claudeSession;
  const telemetryFresh = !!(_claudeQuota.receivedAt && (now - _claudeQuota.receivedAt) <= CLAUDE_TELEMETRY_STALE_MS);
  const telemetryWindows = telemetryFresh ? _extractClaudeRateLimitWindows(cd?.rate_limits) : null;
  // Prefer the probe when its snapshot is at least as recent as the telemetry
  // POST — that means the user just confirmed against their account.
  const probeNewer = !!(cs.connected && cs.lastUpdated && cs.lastUpdated >= (_claudeQuota.receivedAt || 0));
  const useTelemetry = !!(telemetryWindows && (telemetryWindows.fiveHour || telemetryWindows.sevenDay || telemetryWindows.fable) && !probeNewer);

  const claudeSource = useTelemetry ? 'telemetry' : 'probe';
  const claudeSourceLabel = useTelemetry ? 'estimate · this machine' : 'account-confirmed';
  const claudeLastUpdated = useTelemetry ? _claudeQuota.receivedAt : cs.lastUpdated;

  let claudeStatus;
  if (useTelemetry) {
    claudeStatus = (now - _claudeQuota.receivedAt > STALE_MS) ? 'stale' : 'ok';
  } else if (cs.needsReconnect) claudeStatus = 'error';
  else if (!cs.connected) claudeStatus = 'not_configured';
  else if (cs.lastUpdated && now - cs.lastUpdated > STALE_MS) claudeStatus = 'stale';
  else claudeStatus = 'ok';

  const codexConfigured = _isCodexConfigured();
  const cds = _codexSession; // browser session state (#3077)
  let codexStatus;
  if (cds.connected) {
    // Browser session active — use session data; stale if last update > 10 min ago
    codexStatus = (cds.lastUpdated && now - cds.lastUpdated > STALE_MS) ? 'stale' : 'ok';
  } else if (cds.error) {
    codexStatus = 'error';
  } else if (cds.needsReconnect) {
    codexStatus = 'error';
  } else if (_codexQuota.paused) {
    codexStatus = 'error';
  } else if (codexAuthMode === 'api_key') {
    if (!codexConfigured || _codexQuota.error === 'not_configured') codexStatus = 'not_configured';
    else if (_codexQuota.error) codexStatus = 'error';
    else if (!_codexQuota.polledAt) codexStatus = 'loading';
    else codexStatus = 'ok';
  } else if (_codexQuota.error && _codexQuota.error !== 'not_configured') codexStatus = 'error';
  else if (!_codexQuota.polledAt) codexStatus = 'loading';
  else if (_codexQuota.error) codexStatus = 'error';
  else codexStatus = 'not_configured';

  const agyData = getAgyQuotaData();
  const agyUsage = getAgyUsageSnapshot();
  const agyStatusLine = readAgySubscriptionQuotaSnapshot();

  const quota = {
    providerChecksPausedReason: providerCliChecksPausedReason(),
    // Signed-out provider CLIs: the drawer shows a Sign in / Retry card instead
    // of probing them hidden.
    providerSignIn: providerCliSignInSnapshot(),
    quotaAvailable: cs.connected || !!_claudeQuota.receivedAt,
    claudeAuthDown: !!cs.claudeAuthDown,
    claudeAuthMessage: cs.claudeAuthMessage || null,
    claude: {
      status: cs.claudeAuthDown ? 'auth_down' : claudeStatus,
      authMode: 'session',
      // #4693 — source labeling attached in this ONE place so the drawer can
      // distinguish an estimate from an account-confirmed snapshot and show its
      // age. Never smear this across the probe/telemetry write paths.
      source: claudeSource,
      sourceLabel: claudeSourceLabel,
      lastUpdated: claudeLastUpdated,
      lastUpdatedAgeMs: claudeLastUpdated ? Math.max(0, now - claudeLastUpdated) : null,
      claudeAuthDown: !!cs.claudeAuthDown,
      claudeAuthMessage: cs.claudeAuthMessage || null,
      // model / context window come from the optional status-line telemetry hook
      // when present; absence never affects connected state.
      model: cd?.model?.display_name || cd?.model?.id || null,
      account: _claudeSession.account,
      plan: _claudeSession.plan,
      contextWindow: cd?.context_window
        ? { usedPct: _readPercent(cd.context_window), size: cd.context_window.context_window_size }
        : null,
      fiveHour: useTelemetry
        ? (telemetryWindows.fiveHour
            ? { usedPct: telemetryWindows.fiveHour.usedPct, resetsAt: telemetryWindows.fiveHour.resetsAt }
            : null)
        : (cs.fiveHour ? { usedPct: cs.fiveHour.usedPct, resetsAt: cs.fiveHour.resetsAt } : null),
      sevenDay: useTelemetry
        ? (telemetryWindows.sevenDay
            ? { usedPct: telemetryWindows.sevenDay.usedPct, resetsAt: telemetryWindows.sevenDay.resetsAt }
            : null)
        : (cs.sevenDay ? { usedPct: cs.sevenDay.usedPct, resetsAt: cs.sevenDay.resetsAt } : null),
      fable: useTelemetry
        ? (telemetryWindows.fable
            ? { usedPct: telemetryWindows.fable.usedPct, resetsAt: telemetryWindows.fable.resetsAt }
            : null)
        : (cs.fable ? { usedPct: cs.fable.usedPct, resetsAt: cs.fable.resetsAt } : null),
      version: cd?.version || null,
      // #4730 — last scheduler deferral (populated by setClaudeUsageDeferral in server.js)
      lastDeferral: _claudeUsageLastDeferral.ts
        ? { ts: _claudeUsageLastDeferral.ts, reason: _claudeUsageLastDeferral.reason }
        : null,
      probeStatus: {
        lastSuccessAt: _claudeUsageProbeStatus.lastSuccessAt,
        lastFailureAt: _claudeUsageProbeStatus.lastFailureAt,
        lastFailureReason: _claudeUsageProbeStatus.lastFailureReason,
        backoffUntil: _claudeUsageProbeStatus.backoffUntil,
        backoffReason: _claudeUsageProbeStatus.backoffReason,
        backoffActive: !!(_claudeUsageProbeStatus.backoffUntil && now < _claudeUsageProbeStatus.backoffUntil),
        rateLimitCooldownUntil: _claudeUsageProbeStatus.rateLimitCooldownUntil,
        rateLimitCooldownActive: !!(_claudeUsageProbeStatus.rateLimitCooldownUntil && now < _claudeUsageProbeStatus.rateLimitCooldownUntil),
      },
      session: {
        connected: cs.connected,
        needsReconnect: cs.needsReconnect,
        orgId: cs.orgId,
        orgs: cs.orgs,
        error: cs.error,
        claudeAuthDown: !!cs.claudeAuthDown,
        claudeAuthMessage: cs.claudeAuthMessage || null,
      },
    },
    codex: {
      status: codexStatus,
      authMode: cds.connected ? 'session' : codexAuthMode,
      lastUpdated: cds.connected ? cds.lastUpdated : _codexQuota.polledAt,
      usedPct: cds.connected
        ? (cds.fiveHour?.usedPct ?? cds.weekly?.usedPct ?? null)
        : (_codexQuota.data?.usedPct ?? null),
      resetsAt: cds.connected
        ? (cds.fiveHour?.resetsAt ?? cds.weekly?.resetsAt ?? null)
        : (_codexQuota.data?.resetsAt ?? null),
      fiveHour: cds.connected ? cds.fiveHour : (_codexQuota.data?.fiveHour ?? null),
      weekly:   cds.connected ? cds.weekly   : (_codexQuota.data?.weekly   ?? null),
      error: codexStatus === 'error'
        ? (cds.error || (cds.needsReconnect ? 'Session expired' : (_codexQuota.error || 'Unknown error')))
        : null,
      nextPollAt: _codexQuota.nextPollAt,
      session: {
        connected: cds.connected,
        needsReconnect: cds.needsReconnect,
        error: cds.error,
      },
    },
    gemini: {
      status: 'not_configured',
      authMode: 'subscription',
      lastUpdated: null,
      usedPct: null,
      resetsAt: null,
      weekly: null,
    },
    antigravity: _buildAntigravitySlot(agyData, agyUsage, now, STALE_MS, agyStatusLine),
    grok: getGrokQuotaData(),
    opencodeGo: _openCodeGoCache,
    commandCode: _commandCodeUsage,
  };

  // #8539 — weekly cycle history (end-of-week %, unused %, pace) for the drawer.
  return attachWeekHistory(attachUsageSnapshotDeltas(quota));
}

export function _agyRetryResponseFromQuota(antigravity) {
  const degraded = !!(antigravity?.degraded || antigravity?.stale || antigravity?.staleReason);
  return {
    ok: true,
    degraded,
    stale: !!antigravity?.stale,
    reason: degraded ? (antigravity?.staleReason || 'Agy quota refresh returned stale data') : null,
    antigravity,
  };
}

function _secretExists(...names) {
  try {
    if (!isVaultInitialized()) return false;
    return names.some((name) => {
      const value = getSecret(name);
      return typeof value === 'string' && value.trim().length > 0;
    });
  } catch {
    return false;
  }
}


function _codexQuotaAuthMode() {
  return _secretExists('openai', 'OPENAI_API_KEY') ? 'api_key' : 'subscription';
}

function _codexAuthPath() {
  return resolveCodexAuthPath(_resolveHomeDir());
}

function _isCodexConfigured() {
  return getCodexAuthStatus({ homeDir: _resolveHomeDir() }).authenticated;
}

function _readCodexJwt() {
  const { auth } = readCodexAuthFile(_resolveHomeDir());
  return extractCodexAccessToken(auth);
}

function _transformCodexRateLimitWindows(rateLimit) {
  if (!rateLimit || typeof rateLimit !== 'object') return null;
  const pw = rateLimit.primary_window;
  const sw = rateLimit.secondary_window;
  const fiveHourUsedPct = _readCodexUsedPct(pw);
  const fiveHourResetsAt = pw?.reset_at ? Math.floor(pw.reset_at) : null;
  const weeklyUsedPct = _readCodexUsedPct(sw);
  const weeklyResetsAt = sw?.reset_at ? Math.floor(sw.reset_at) : null;
  const usedPct = fiveHourUsedPct ?? weeklyUsedPct;
  const resetsAt = fiveHourResetsAt ?? weeklyResetsAt;
  const fiveHourCapacity = _firstCodexCapacity(pw);
  const weeklyCapacity = _firstCodexCapacity(sw);
  if (usedPct === null && resetsAt === null && fiveHourCapacity === null && weeklyCapacity === null) return null;
  return {
    usedPct,
    resetsAt,
    totalCapacity: fiveHourCapacity ?? weeklyCapacity,
    fiveHour: fiveHourUsedPct !== null ? { usedPct: fiveHourUsedPct, resetsAt: fiveHourResetsAt, totalCapacity: fiveHourCapacity } : null,
    weekly: weeklyUsedPct !== null ? { usedPct: weeklyUsedPct, resetsAt: weeklyResetsAt, totalCapacity: weeklyCapacity } : null,
  };
}

function _codexAdditionalRateLimitEntries(additionalRateLimits) {
  if (!additionalRateLimits || typeof additionalRateLimits !== 'object') return [];
  if (Array.isArray(additionalRateLimits)) {
    return additionalRateLimits
      .filter(entry => entry && typeof entry === 'object')
      .map(entry => ({
        model: String(entry.model || entry.model_id || entry.name || entry.id || ''),
        rateLimit: entry.rate_limit && typeof entry.rate_limit === 'object' ? entry.rate_limit : entry,
      }));
  }
  return Object.entries(additionalRateLimits)
    .filter(([, entry]) => entry && typeof entry === 'object')
    .map(([model, entry]) => ({
      model: String(entry.model || entry.model_id || entry.name || entry.id || model),
      rateLimit: entry.rate_limit && typeof entry.rate_limit === 'object' ? entry.rate_limit : entry,
    }));
}

function _selectCodexModelRateLimit(additionalRateLimits) {
  const entries = _codexAdditionalRateLimitEntries(additionalRateLimits)
    .map(entry => ({ ...entry, normalizedModel: entry.model.toLowerCase() }))
    .filter(entry => entry.normalizedModel && !entry.normalizedModel.includes('spark'));
  const priority = ['gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'gpt-5.4-mini', 'gpt-5'];
  for (const model of priority) {
    const match = entries.find(entry => entry.normalizedModel === model);
    if (match) return match.rateLimit;
  }
  return entries[0]?.rateLimit || null;
}

function _transformCodexUsage(raw) {
  if (!raw || typeof raw !== 'object') return { usedPct: null, resetsAt: null, fiveHour: null, weekly: null };

  const modelRateLimit = _selectCodexModelRateLimit(raw.additional_rate_limits);
  const modelUsage = _transformCodexRateLimitWindows(modelRateLimit);
  if (modelUsage) return modelUsage;

  // ChatGPT backend format: rate_limit.{primary,secondary}_window
  if (raw.rate_limit && typeof raw.rate_limit === 'object') {
    const aggregateUsage = _transformCodexRateLimitWindows(raw.rate_limit);
    if (aggregateUsage) return aggregateUsage;
  }

  const u = raw.wham_usage || raw.usage || raw;

  // Weekly window
  let weeklyUsedPct = null;
  let weeklyResetsAt = null;
  if (typeof u.wham_token_usage === 'number' && typeof u.wham_token_daily === 'number' && u.wham_token_daily > 0) {
    weeklyUsedPct = Math.round((u.wham_token_usage / u.wham_token_daily) * 100);
  } else {
    weeklyUsedPct = _readCodexUsedPct(u);
  }
  const weeklyCapacity = _firstCodexCapacity(u, 'weekly');
  const weeklyResetField = u.wham_token_reset_time || u.reset_at || u.resets_at || u.reset_time;
  if (weeklyResetField) {
    const ms = typeof weeklyResetField === 'number'
      ? (weeklyResetField > 1e12 ? weeklyResetField : weeklyResetField * 1000)
      : new Date(weeklyResetField).getTime();
    if (!isNaN(ms)) weeklyResetsAt = Math.floor(ms / 1000);
  }

  // 5-hour rolling window (may not be present in API response)
  let fiveHourUsedPct = null;
  let fiveHourResetsAt = null;
  if (typeof u.wham_token_usage_5h === 'number' && typeof u.wham_token_5h === 'number' && u.wham_token_5h > 0) {
    fiveHourUsedPct = Math.round((u.wham_token_usage_5h / u.wham_token_5h) * 100);
  } else {
    fiveHourUsedPct = _readCodexUsedPct(u);
  }
  let fiveHourCapacity = _firstCodexCapacity(u, 'fiveHour');
  if (raw.rate_limits?.five_hour) {
    const fh = raw.rate_limits.five_hour;
    if (fiveHourUsedPct === null) {
      fiveHourUsedPct = _readCodexUsedPct(fh);
    }
    fiveHourCapacity = fiveHourCapacity ?? _firstCodexCapacity(fh);
    const fhReset = fh.resets_at || fh.reset_at || fh.reset_time;
    if (fhReset) {
      const ms = typeof fhReset === 'number'
        ? (fhReset > 1e12 ? fhReset : fhReset * 1000)
        : new Date(fhReset).getTime();
      if (!isNaN(ms)) fiveHourResetsAt = Math.floor(ms / 1000);
    }
  }
  const fiveHourResetField = u.wham_token_reset_time_5h || u.five_hour_reset_at;
  if (!fiveHourResetsAt && fiveHourResetField) {
    const ms = typeof fiveHourResetField === 'number'
      ? (fiveHourResetField > 1e12 ? fiveHourResetField : fiveHourResetField * 1000)
      : new Date(fiveHourResetField).getTime();
    if (!isNaN(ms)) fiveHourResetsAt = Math.floor(ms / 1000);
  }

  // Hero: prefer 5-hour when available, fall back to weekly
  const usedPct = fiveHourUsedPct ?? weeklyUsedPct;
  const resetsAt = fiveHourResetsAt ?? weeklyResetsAt;

  return {
    usedPct,
    resetsAt,
    totalCapacity: fiveHourCapacity ?? weeklyCapacity,
    fiveHour: fiveHourUsedPct !== null ? { usedPct: fiveHourUsedPct, resetsAt: fiveHourResetsAt, totalCapacity: fiveHourCapacity } : null,
    weekly: weeklyUsedPct !== null ? { usedPct: weeklyUsedPct, resetsAt: weeklyResetsAt, totalCapacity: weeklyCapacity } : null,
  };
}

const CODEX_MAX_FAIL_BEFORE_PAUSE = 3;

async function _pollCodexOnce() {
  const jwt = _readCodexJwt();
  if (!jwt) { _codexQuota.error = 'not_configured'; return false; }
  
  // Codex wham/usage polling has been disabled entirely to avoid account bans.
  // Show "N/A" for Codex quota instead of polling.
  _codexQuota.data = { usedPct: null, resetsAt: null, fiveHour: null, weekly: null };
  _codexQuota.polledAt = Date.now();
  _codexQuota.error = null;
  _codexQuota.errorCount = 0;
  _codexQuota.paused = false;
  
  log(`[quota-codex] wham/usage polling disabled. Showing N/A.`);
  return false;
}

function _scheduleCodexPoll(delayMs = 0) {
  if (_codexPollTimer) clearTimeout(_codexPollTimer);
  _codexQuota.nextPollAt = Date.now() + delayMs;
  _codexPollTimer = setTimeout(async () => {
    _codexPollTimer = null;
    const reschedule = await _pollCodexOnce();
    if (!reschedule) return; // paused by auth failure or not_configured
    if (_codexQuota.paused) return; // paused by _pollCodexOnce
    if (_codexQuota.errorCount >= CODEX_MAX_FAIL_BEFORE_PAUSE) {
      _codexQuota.paused = true;
      log(`[quota-codex] circuit breaker tripped after ${_codexQuota.errorCount} consecutive failures — polling paused`);
      return;
    }
    const delay = _codexQuota.errorCount > 0
      ? Math.min(60_000 * Math.pow(2, _codexQuota.errorCount - 1), 3_600_000)
      : 60_000;
    _scheduleCodexPoll(delay);
  }, delayMs);
}

function _startCodexPoller() {
  if (!_isCodexConfigured()) { _codexQuota.error = 'not_configured'; return; }
  _scheduleCodexPoll(0);
}

async function _forceRefreshCodexQuota() {
  if (_codexPollTimer) {
    clearTimeout(_codexPollTimer);
    _codexPollTimer = null;
  }
  _codexQuota.errorCount = 0;
  _codexQuota.paused = false;
  const reschedule = await _pollCodexOnce();
  if (reschedule && !_codexQuota.paused) _scheduleCodexPoll(60_000);
  return getQuotaData().codex;
}

export function mountDevToolsRoutes({
  app,
  config,
  loadConfig,
  saveConfig,
  requireLocalhostOrToken,
  DEFAULT_API_PRICING,
  SIVANTS_MODEL_DEFAULTS,
  getAvailableSivantsModels,
  sanitizeSivantsModels,
  // Closure-bound:
  getCreditsModule,
  getRemoteMcpDevBypassStatus,
  saveRemoteMcpDevBypassState,
  // Module-level helpers (pass-through to avoid circular import):
  resolveSivantsJwt,
  getRecentMcpTraceEvents,
  broadcastDeployEvent,
  refreshCodexQuotaFromLocalStatus = null,
  refreshAgyQuotaFromLocalUsage = null,
  refreshGrokQuotaFromLocalUsage = null,
}) {
  _configRef = config;
  _broadcastDeployEvent = broadcastDeployEvent;
  _resolveSivantsJwtRef = resolveSivantsJwt;

  // ── Quota monitor routes (#2724) ──────────────────────────────────────────

  // F1: Claude Code status-line POSTs here on every turn
  app.post('/api/claude-telemetry', requireLocalhostOrToken, (req, res) => {
    try {
      const body = req.body;
      if (!body || typeof body !== 'object' || (!body.model && !body.rate_limits && !body.context_window)) {
        console.warn('[claude-telemetry] invalid or missing schema — ignoring');
        return res.status(400).json({ ok: false, error: 'invalid schema' });
      }
      log(`[quota-claude] telemetry received: model=${body.model || 'unknown'}, has_rate_limits=${!!body.rate_limits}, has_context_window=${!!body.context_window}`);
      _claudeQuota.data = body;
      _claudeQuota.receivedAt = Date.now();
      _processQuotaAlertCycle(config.settings?.quotaAlerts, getQuotaData());
      _broadcastQuotaUpdated('claude');
      res.json({ ok: true });
    } catch (err) {
      console.error('[claude-telemetry] error:', err.message);
      res.json({ ok: false, error: err.message });
    }
  });

  app.get('/api/devtools/quota', requireLocalhostOrToken, async (req, res) => {
    // #7626a — TTL-gated, on-demand only (see refreshOpenCodeGoQuotaIfStale):
    // this is the drawer's own existing refresh cadence, not a new poll.
    // #7807 — a hidden OpenCode Go is not re-read here either: the TTL refresh is
    // a subprocess DB read, and "hidden" means no probe of any kind.
    if (!_quotaProviderHiddenForRequest(req, 'opencodeGo')) {
      try {
        await refreshOpenCodeGoQuotaIfStale();
      } catch (err) {
        log(`[quota-opencode-go] pre-response refresh error: ${err?.message || err}`);
      }
    }
    if (!_quotaProviderHiddenForRequest(req, 'commandCode')) {
      try {
        await refreshCommandCodeUsage();
      } catch (err) {
        _commandCodeUsage = { ..._commandCodeUsage, status: 'error', reason: err?.message || String(err) };
        log(`[quota-commandcode] status probe failed: ${err?.message || err}`);
      }
    }
    res.json(getQuotaData());
  });

  // #4808 — removed a dead-code duplicate '/api/devtools/quota/retry-claude'
  // stub that used to live here (stale #2942 comment claiming Claude polling
  // moved to Electron IPC). server.js registers the real handler (backed by
  // the PTY-based refreshClaudeQuotaFromCLI) on the same path BEFORE
  // mountDevToolsRoutes() runs, so Express always matched that one first —
  // this stub never executed. Deleted rather than left as confusing dead code.

  // #7592 — ONE persisted dismissal record for every quota warning surface.
  // GET returns the record (the renderer mirrors it so a surface can ask
  // synchronously before painting); POST records a dismissal, and is the only
  // writer. Both sit behind the same boundary as the rest of the quota routes:
  // loopback, or a validated dashboard/mobile token — never an unauthenticated
  // remote call. The body is validated against a closed provider/limit-type
  // vocabulary and a well-formed usage-window key before anything is stored.
  app.get('/api/devtools/quota/dismissals', requireLocalhostOrToken, (_req, res) => {
    try {
      const { records } = readQuotaDismissals();
      res.json({ ok: true, dismissals: records });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || 'Unable to read dismissals' });
    }
  });

  app.post('/api/devtools/quota/dismissals', requireLocalhostOrToken, (req, res) => {
    const validated = validateDismissalRequest(req.body);
    if (!validated.ok) return res.status(validated.status).json({ ok: false, error: validated.error });
    try {
      const dismissal = recordQuotaDismissal(validated.request, { surface: validated.request.surface || 'dashboard' });
      if (typeof _broadcastDeployEvent === 'function') {
        // Other renderers drop the same warning without a reload. Data only — no
        // instruction travels over SSE.
        _broadcastDeployEvent({
          type: 'quota-dismissal',
          key: dismissal.key,
          provider: dismissal.provider,
          limitType: dismissal.limitType,
          windowKey: dismissal.windowKey,
          dismissedAt: dismissal.dismissedAt,
        });
      }
      log(`[quota-dismissal] recorded: ${dismissal.key}`);
      res.json({ ok: true, dismissal });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || 'Unable to persist dismissal' });
    }
  });

  // #2942 — Electron main pushes captured-session usage here on every poll.
  app.post('/api/devtools/quota/claude-session', requireLocalhostOrToken, (req, res) => {
    try {
      updateClaudeSessionSnapshot(req.body || {});
      _processQuotaAlertCycle(config.settings?.quotaAlerts, getQuotaData());
      _broadcastQuotaUpdated('claude');
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || 'claude-session update failed' });
    }
  });

  // #3077 — Electron main pushes captured chatgpt.com session usage here on every poll.
  app.post('/api/devtools/quota/codex-session', requireLocalhostOrToken, (req, res) => {
    try {
      updateCodexSessionSnapshot(req.body || {});
      _processQuotaAlertCycle(config.settings?.quotaAlerts, getQuotaData());
      _broadcastQuotaUpdated('codex');
      res.json({ ok: true });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || 'codex-session update failed' });
    }
  });

  // #3097 — Read live codex browser-session state directly (mirrors the POST push endpoint).
  app.get('/api/quota/codex-session', requireLocalhostOrToken, (_req, res) => {
    res.json({
      connected:      _codexSession.connected,
      needsReconnect: _codexSession.needsReconnect,
      fiveHour:       _codexSession.fiveHour,
      weekly:         _codexSession.weekly,
      lastUpdated:    _codexSession.lastUpdated,
      error:          _codexSession.error,
    });
  });

  app.post('/api/devtools/quota/retry-codex', requireLocalhostOrToken, async (_req, res) => {
    if (_quotaProviderHiddenInSettings('codex')) {
      log('[quota-codex] retry skipped — Codex is hidden in the Usage drawer');
      return res.json(_quotaHiddenSkipResponse('codex'));
    }
    if (!_isCodexConfigured()) {
      return res.status(404).json({ ok: false, error: '~/.codex/auth.json not found' });
    }
    try {
      const data = typeof refreshCodexQuotaFromLocalStatus === 'function'
        ? await refreshCodexQuotaFromLocalStatus({ reason: 'on-demand' })
        : await _forceRefreshCodexQuota();
      _broadcastQuotaUpdated('codex');
      res.json({ ok: true, codex: data });
    } catch (err) {
      _broadcastQuotaUpdated('codex');
      res.status(500).json({ ok: false, error: err.message || 'Codex quota refresh failed' });
    }
  });

  // #3446a — manual Refresh fires an immediate on-demand hidden `agy /usage` poll.
  // The poller itself falls back to the gRPC 5h fetch if the spawn/parse fails, so
  // the 5h display never regresses. forceAgyRefresh (gRPC) is the last-resort path
  // only when the /usage poller wasn't wired in.
  app.post('/api/devtools/quota/retry-agy', requireLocalhostOrToken, async (_req, res) => {
    // #7807 — a hidden Antigravity is not probed: no `agy /usage` spawn, no gRPC
    // fallback fetch, and no alert re-evaluation on its behalf.
    if (_quotaProviderHiddenInSettings('antigravity')) {
      log('[quota-agy] retry skipped — Antigravity is hidden in the Usage drawer');
      return res.json(_quotaHiddenSkipResponse('antigravity'));
    }
    try {
      if (typeof refreshAgyQuotaFromLocalUsage === 'function') {
        await refreshAgyQuotaFromLocalUsage({ force: true, reason: 'on-demand' });
      } else {
        await forceAgyRefresh();
      }
      _processQuotaAlertCycle(config.settings?.quotaAlerts, getQuotaData());
      _broadcastQuotaUpdated('antigravity');
      res.json(_agyRetryResponseFromQuota(getQuotaData().antigravity));
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || 'Agy quota refresh failed' });
    }
  });

  app.post('/api/devtools/quota/retry-grok', requireLocalhostOrToken, async (_req, res) => {
    // #7807 — a hidden Grok is not probed: no billing fetch, no `/usage` PTY spawn.
    if (_quotaProviderHiddenInSettings('grok')) {
      log('[quota-grok] retry skipped — Grok is hidden in the Usage drawer');
      return res.json(_quotaHiddenSkipResponse('grok'));
    }
    try {
      if (typeof refreshGrokQuotaFromLocalUsage === 'function') {
        await refreshGrokQuotaFromLocalUsage({ reason: 'on-demand' });
      } else {
        await forceGrokRefresh();
      }
      _processQuotaAlertCycle(config.settings?.quotaAlerts, getQuotaData());
      _broadcastQuotaUpdated('grok');
      res.json({ ok: true, grok: getQuotaData().grok });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message || 'Grok quota refresh failed' });
    }
  });

  app.get('/api/devtools/deepseek-health', requireLocalhostOrToken, (_req, res) => {
    res.json({
      ..._deepseekHealthCache,
      autoProbeEnabled: _isDeepseekAutoProbeEnabled
    });
  });

  app.post('/api/devtools/deepseek-health/test', requireLocalhostOrToken, async (req, res) => {
    const urlOverride = req.body?.url || null;
    const result = await runDeepseekProbe(urlOverride);
    res.json({
      ...result,
      autoProbeEnabled: _isDeepseekAutoProbeEnabled
    });
  });

  app.post('/api/devtools/deepseek-health/auto', requireLocalhostOrToken, (req, res) => {
    const { enabled } = req.body || {};
    setDeepseekAutoProbe(enabled);
    res.json({
      ok: true,
      autoProbeEnabled: _isDeepseekAutoProbeEnabled
    });
  });

  app.post('/api/devtools/quota/setup-claude-hook', requireLocalhostOrToken, (req, res) => {
    try {
      const port = req.socket.localPort || resolveOrbitPort({ configuredPort: config.port });
      const settingsDir = join(_resolveHomeDir(), '.claude');
      const settingsPath = join(settingsDir, 'settings.json');

      try {
        mkdirSync(settingsDir, { recursive: true });
      } catch (err) {
        log(`[quota-setup] failed to create directory ${settingsDir}: ${err.message}`);
        return res.status(500).json({
          ok: false,
          error: `Permission denied: Failed to create directory ~/.claude: ${err.message}`
        });
      }

      let settings = {};
      if (existsSync(settingsPath)) {
        let content;
        try {
          content = readFileSync(settingsPath, 'utf8');
        } catch (err) {
          log(`[quota-setup] failed to read settings file: ${err.message}`);
          return res.status(500).json({
            ok: false,
            error: `Permission denied: Failed to read ~/.claude/settings.json: ${err.message}`
          });
        }

        try {
          settings = JSON.parse(content);
        } catch (err) {
          log(`[quota-setup] malformed settings.json: ${err.message}`);
          return res.status(400).json({
            ok: false,
            error: `Malformed ~/.claude/settings.json. Please fix it manually before setting up the hook: ${err.message}`
          });
        }
      }

      if (!settings.hooks || typeof settings.hooks !== 'object') {
        settings.hooks = {};
      }
      if (!Array.isArray(settings.hooks.Stop)) {
        settings.hooks.Stop = [];
      }

      const hooksDir = join(settingsDir, 'hooks');
      const scriptPath = join(hooksDir, 'orbit-telemetry.js');
      const command = `node "${scriptPath.replace(/\\/g, '/')}"`;

      // 1. Create hooks directory if not exists
      try {
        mkdirSync(hooksDir, { recursive: true });
      } catch (err) {
        log(`[quota-setup] failed to create directory ${hooksDir}: ${err.message}`);
      }

      // 2. Write orbit-telemetry.js script
      const scriptContent = `// Orbit Claude Code Telemetry Hook
// Auto-generated by Orbit - DO NOT EDIT DIRECTLY

const fs = require('fs');
const http = require('http');

let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  let sessionId = '';
  let transcriptPath = '';
  let model = 'claude-3-5-sonnet';
  let rate_limits = {};
  let context_window = null;
  let data = {};

  try {
    if (input.trim()) {
      data = JSON.parse(input);
      sessionId = data.session_id || '';
      transcriptPath = data.transcript_path || '';
      if (data.model) model = data.model;
      if (data.rate_limits && typeof data.rate_limits === 'object') {
        rate_limits = data.rate_limits;
      }
      if (data.context_window !== undefined) {
        context_window = data.context_window;
      }
    }
  } catch (e) {
    // Ignore JSON parse error
  }

  // Parse transcript to extract model only when not provided by stdin
  if (!data.model && transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      const lines = fs.readFileSync(transcriptPath, 'utf8').split('\\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (entry.model) { model = entry.model; break; }
          if (entry.assistantMessage && entry.assistantMessage.model) {
            model = entry.assistantMessage.model;
            break;
          }
        } catch (e) {
          // Ignore line parse error
        }
      }
    } catch (e) {
      // Ignore transcript read error
    }
  }

  const body = { model, rate_limits };
  if (context_window !== null) body.context_window = context_window;
  const payload = JSON.stringify(body);

  const req = http.request('http://127.0.0.1:${port}/api/claude-telemetry', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload)
    }
  }, (res) => {
    res.on('data', () => {});
    res.on('end', () => process.exit(0));
  });

  req.on('error', () => process.exit(0));
  req.write(payload);
  req.end();
});
`;

      try {
        writeFileSync(scriptPath, scriptContent, 'utf8');
      } catch (err) {
        log(`[quota-setup] failed to write telemetry script: ${err.message}`);
        return res.status(500).json({
          ok: false,
          error: `Permission denied: Failed to write ~/.claude/hooks/orbit-telemetry.js: ${err.message}`
        });
      }

      // 3. MIGRATION/REPAIR: remove any malformed bare telemetry hook entries
      if (Array.isArray(settings.hooks.Stop)) {
        settings.hooks.Stop = settings.hooks.Stop.filter(group => {
          if (!group) return false;
          // If it is a bare hook object matching the telemetry endpoint
          if (group.type && group.url && !group.hooks) {
            if (group.url.includes('/api/claude-telemetry')) {
              return false;
            }
          }
          return true;
        });
      }

      // 4. Inject wrapped command Stop hook with deduplication
      const exists = settings.hooks.Stop.some(g => g && Array.isArray(g.hooks) && g.hooks.some(h => h && h.type === 'command' && h.command === command));
      if (!exists) {
        settings.hooks.Stop.push({
          hooks: [
            {
              type: 'command',
              command: command
            }
          ]
        });
      }

      try {
        writeFileSync(settingsPath, JSON.stringify(settings, null, 2), 'utf8');
      } catch (err) {
        log(`[quota-setup] failed to write settings file: ${err.message}`);
        return res.status(500).json({
          ok: false,
          error: `Permission denied: Failed to write ~/.claude/settings.json: ${err.message}`
        });
      }

      res.json({ ok: true });
    } catch (err) {
      log(`[quota-setup] unknown error: ${err.message}`);
      res.status(500).json({
        ok: false,
        error: `Failed to configure Claude Code hook: ${err.message}`
      });
    }
  });

  // ── Developer Tools endpoints (devMode only) (#625) ────────────────────────

  function requireDevToolsMode(req, res, next) {
    if (!config.settings?.devMode) return res.status(403).json({ error: 'devMode not enabled' });
    return next();
  }

  app.get('/api/devtools/node-identity', requireLocalhostOrToken, (_req, res) => {
    const result = _readLocalNodeIdentity();
    if (!result.ok) return res.status(404).json(result);
    return res.json({ ok: true, nodeId: result.nodeId, source: 'local-node-file' });
  });

  app.post('/api/dev/credits/grant', requireLocalhostOrToken, async (req, res) => {
    if (!config.settings?.devMode) return res.status(403).json({ error: 'devMode not enabled' });
    const { email, amount, reason } = req.body || {};
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ error: 'email is required' });
    }
    if (!amount || typeof amount !== 'number' || amount <= 0 || !Number.isInteger(amount)) {
      return res.status(400).json({ error: 'amount must be a positive integer' });
    }
    const jwt = resolveSivantsJwt();
    if (!jwt) return res.status(401).json({ error: 'Not signed in to Sivants (no sivants-jwt in vault)' });
    try {
      const r = await fetch('https://api.sivants.com/admin/credits/grant', {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, amount, reason: reason || 'devtools-grant' }),
        signal: AbortSignal.timeout(10_000),
      });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error || 'Grant failed' });
      const c = await getCreditsModule();
      c.invalidateBalanceCache();
      res.json({ ok: true, balance: data.balance ?? null });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/dev/credits/remove', requireLocalhostOrToken, async (req, res) => {
    if (!config.settings?.devMode) return res.status(403).json({ error: 'devMode not enabled' });
    const { email, amount, reason } = req.body || {};
    if (!email || typeof email !== 'string') {
      return res.status(400).json({ error: 'email is required' });
    }
    if (!amount || typeof amount !== 'number' || amount <= 0 || !Number.isInteger(amount)) {
      return res.status(400).json({ error: 'amount must be a positive integer' });
    }
    const jwt = resolveSivantsJwt();
    if (!jwt) return res.status(401).json({ error: 'Not signed in to Sivants (no sivants-jwt in vault)' });
    try {
      const r = await fetch('https://api.sivants.com/admin/credits/remove', {
        method: 'POST',
        headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, amount, reason: reason || 'devtools-remove' }),
        signal: AbortSignal.timeout(10_000),
      });
      const data = await r.json();
      if (!r.ok) return res.status(r.status).json({ error: data.error || 'Remove failed' });
      const c = await getCreditsModule();
      c.invalidateBalanceCache();
      res.json({ ok: true, balance: data.balance ?? null });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Admin invite codes proxy (#1312) ──────────────────────────────────────

  app.get('/api/dev/admin/system-flags', requireLocalhostOrToken, async (req, res) => {
    const jwt = resolveSivantsJwt();
    if (!jwt) return res.status(401).json({ error: 'No Sivants JWT in vault. Sign in to Sivants to enable admin features.' });
    try {
      const r = await fetch('https://api.sivants.com/admin/system-flags', {
        headers: { 'Authorization': `Bearer ${jwt}` },
        signal: AbortSignal.timeout(10000),
      });
      const data = await r.json();
      res.status(r.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.get('/api/dev/admin/invite-codes', requireLocalhostOrToken, async (req, res) => {
    const jwt = resolveSivantsJwt();
    if (!jwt) return res.status(401).json({ error: 'No Sivants JWT in vault.' });
    try {
      const r = await fetch('https://api.sivants.com/admin/invite-codes', {
        headers: { 'Authorization': `Bearer ${jwt}` },
        signal: AbortSignal.timeout(10000),
      });
      const data = await r.json();
      res.status(r.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.get('/api/dev/admin/curated-models', requireLocalhostOrToken, requireDevToolsMode, async (_req, res) => {
    try {
      const r = await fetch('https://api.sivants.com/api/models/curated/v1', {
        signal: AbortSignal.timeout(10000),
      });
      const data = await r.json().catch(() => ({}));
      res.status(r.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.get('/api/dev/admin/pixellab-ledger', requireLocalhostOrToken, requireDevToolsMode, async (_req, res) => {
    const jwt = resolveSivantsJwt();
    if (!jwt) return res.status(401).json({ error: 'No Sivants JWT in vault.' });
    try {
      const r = await fetch('https://api.sivants.com/api/dev/admin/pixellab-ledger', {
        headers: { 'Authorization': `Bearer ${jwt}` },
        signal: AbortSignal.timeout(10000),
      });
      const data = await r.json().catch(() => ({}));
      res.status(r.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.get('/api/dev/admin/costs', requireLocalhostOrToken, requireDevToolsMode, async (_req, res) => {
    const jwt = resolveSivantsJwt();
    if (!jwt) return res.status(401).json({ error: 'No Sivants JWT in vault.' });
    try {
      const r = await fetch('https://api.sivants.com/admin/costs', {
        headers: { 'Authorization': `Bearer ${jwt}` },
        signal: AbortSignal.timeout(10000),
      });
      const data = await r.json().catch(() => ({}));
      res.status(r.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  async function _handleApiUsage(req, res, fixedProvider = null) {
    try {
      const diskConfig = typeof loadConfig === 'function' ? loadConfig() : config;
      const result = await readApiUsageSummary({
        range: req.query.range,
        days: req.query.days,
        provider: fixedProvider || req.query.provider,
        source: _apiUsageSourceFromRequest(req),
        pricing: diskConfig.apiPricing || {},
      });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  app.get('/api/devtools/api-usage', requireLocalhostOrToken, requireDevToolsMode, (req, res) => {
    _handleApiUsage(req, res);
  });

  app.get('/api/devtools/api-usage/node-page', requireLocalhostOrToken, requireDevToolsMode, async (req, res) => {
    try {
      const days = Math.min(30, Math.max(1, parseInt(req.query.days || '7', 10) || 7));
      const duration = req.query.range === '1h' ? 3600000 : days * 86400000;
      const until = Number(req.query.until);
      const after = Number(req.query.after || 0);
      // One controller-selected instant keeps every node and both periods aligned.
      if (!Number.isSafeInteger(until) || until < 2 * duration || until > 8640000000000000
        || !Number.isSafeInteger(after) || after < 0) {
        return res.status(400).json({ error: 'Invalid usage page bounds.' });
      }
      const provider = ['gemini', 'anthropic', 'openai', 'deepseek'].includes(req.query.provider) ? req.query.provider : null;
      const diskConfig = typeof loadConfig === 'function' ? loadConfig() : config;
      res.json(await summarizeApiUsageOffThread({ nodePage: true, provider,
        until, since: until - duration, prevSince: until - 2 * duration,
        days, after, pricing: diskConfig.apiPricing || {} }));
    } catch (err) {
      res.status(500).json({ error: 'Could not load node usage.' });
    }
  });

  app.get('/api/devtools/gemini-usage', requireLocalhostOrToken, requireDevToolsMode, (req, res) => {
    _handleApiUsage(req, res, 'gemini');
  });

  app.get('/api/settings/api-usage', requireLocalhostOrToken, async (req, res) => {
    try {
      // User scope is the authenticated local Orbit session. Any user_id supplied
      // by a client is intentionally ignored so callers cannot request another
      // user's usage data.
      void req.query.user_id;
      void req.body?.user_id;
      const isOneHour = req.query.range === '1h';
      const days = isOneHour ? 0 : Math.min(30, Math.max(1, parseInt(req.query.days || '7', 10) || 7));
      const rawProvider = String(req.query.provider || '').toLowerCase().trim();
      const provider = ['gemini', 'anthropic', 'openai', 'deepseek'].includes(rawProvider) ? rawProvider : null;
      const until = Date.now();
      const hourMs = 60 * 60 * 1000;
      const dayMs = 24 * 60 * 60 * 1000;
      const since = isOneHour ? until - hourMs : until - days * dayMs;
      const diskConfig = typeof loadConfig === 'function' ? loadConfig() : config;
      const pricing = diskConfig.apiPricing || {};
      const source = _apiUsageSourceFromRequest(req);
      const result = await summarizeApiUsageOffThread({
        provider, since, until, source, pricing, days, settings: true,
      });
      result.range = isOneHour ? '1h' : `${days}d`;
      if (source) result.source = source;
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: 'Could not load API usage.' });
    }
  });

  app.post('/api/dev/admin/invite-codes', requireLocalhostOrToken, async (req, res) => {
    const jwt = resolveSivantsJwt();
    if (!jwt) return res.status(401).json({ error: 'No Sivants JWT in vault.' });
    try {
      const r = await fetch('https://api.sivants.com/admin/invite-codes', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body),
        signal: AbortSignal.timeout(10000),
      });
      const data = await r.json();
      res.status(r.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.post('/api/dev/admin/curated-models', requireLocalhostOrToken, requireDevToolsMode, async (req, res) => {
    const { provider, model, action } = req.body || {};
    const normalizedAction = String(action || '').trim().toLowerCase();
    if (!provider || typeof provider !== 'string') return res.status(400).json({ error: 'provider is required' });
    if (!model || typeof model !== 'string') return res.status(400).json({ error: 'model is required' });
    if (!['add', 'retire'].includes(normalizedAction)) return res.status(400).json({ error: 'action must be add or retire' });
    const jwt = resolveSivantsJwt();
    if (!jwt) return res.status(401).json({ error: 'No Sivants JWT in vault.' });
    try {
      const r = await fetch('https://api.sivants.com/api/dev/admin/curated-models', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: provider.trim(),
          model: model.trim(),
          action: normalizedAction,
        }),
        signal: AbortSignal.timeout(10000),
      });
      const data = await r.json().catch(() => ({}));
      res.status(r.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  for (const [path, field] of [['funding', 'amount'], ['reconciliation', 'observed_balance']]) {
    app.post(`/api/dev/admin/pixellab-ledger/${path}`, requireLocalhostOrToken, requireDevToolsMode, async (req, res) => {
      const value = Number(req.body?.[field]);
      if (!Number.isFinite(value) || value < 0) return res.status(400).json({ error: `${field} must be a non-negative number` });
      const jwt = resolveSivantsJwt();
      if (!jwt) return res.status(401).json({ error: 'No Sivants JWT in vault.' });
      try {
        const r = await fetch(`https://api.sivants.com/api/dev/admin/pixellab-ledger/${path}`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ [field]: value, note: typeof req.body?.note === 'string' ? req.body.note.trim() : undefined }),
          signal: AbortSignal.timeout(10000),
        });
        const data = await r.json().catch(() => ({}));
        res.status(r.status).json(data);
      } catch (err) {
        res.status(502).json({ error: err.message });
      }
    });
  }

  app.patch('/api/dev/admin/invite-codes/:code', requireLocalhostOrToken, async (req, res) => {
    const jwt = resolveSivantsJwt();
    if (!jwt) return res.status(401).json({ error: 'No Sivants JWT in vault.' });
    const code = req.params.code;
    try {
      const r = await fetch(`https://api.sivants.com/admin/invite-codes/${encodeURIComponent(code)}`, {
        method: 'PATCH',
        headers: { 'Authorization': `Bearer ${jwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(req.body),
        signal: AbortSignal.timeout(10000),
      });
      const data = await r.json();
      res.status(r.status).json(data);
    } catch (err) {
      res.status(502).json({ error: err.message });
    }
  });

  app.get('/api/devtools/log-tail', requireLocalhostOrToken, (req, res) => {
    if (!config.settings?.devMode) return res.status(403).json({ error: 'devMode not enabled' });
    try {
      const logFilePath = join(orbitDir, 'orbit.log');
      let content = '';
      try { content = readFileSync(logFilePath, 'utf8'); } catch { /* file may not exist yet */ }
      const lines = content.split('\n').filter(l => l.length > 0).slice(-100);
      res.json({ lines });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/devtools/mcp-trace/recent', requireLocalhostOrToken, requireDevToolsMode, (req, res) => {
    try {
      const limit = Math.min(Math.max(1, parseInt(req.query.lines || req.query.limit || '100', 10)), 200);
      res.json({ events: getRecentMcpTraceEvents(limit) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/devtools/remote-mcp-dev-bypass', requireLocalhostOrToken, requireDevToolsMode, (_req, res) => {
    try {
      res.json(getRemoteMcpDevBypassStatus({ persistExpiration: true }));
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/devtools/remote-mcp-dev-bypass/enable', requireLocalhostOrToken, requireDevToolsMode, (_req, res) => {
    try {
      const diskConfig = loadConfig();
      saveRemoteMcpDevBypassState(diskConfig, {
        enabled: true,
        expiresAt: null,
        reason: 'manual remote MCP development',
        enabledAt: new Date().toISOString(),
      });
      console.warn('[mcp-dev-bypass] enabled (manual disable only)');
      log('[mcp-dev-bypass] enabled (manual disable only)');
      res.json(getRemoteMcpDevBypassStatus());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/devtools/remote-mcp-dev-bypass/disable', requireLocalhostOrToken, requireDevToolsMode, (_req, res) => {
    try {
      const diskConfig = loadConfig();
      saveRemoteMcpDevBypassState(diskConfig, {
        enabled: false,
        expiresAt: null,
        reason: 'manual remote MCP development',
        disabledAt: new Date().toISOString(),
      });
      console.warn('[mcp-dev-bypass] disabled');
      log('[mcp-dev-bypass] disabled');
      res.json(getRemoteMcpDevBypassStatus());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/devtools/remote-mcp-dev-bypass/refresh', requireLocalhostOrToken, requireDevToolsMode, (_req, res) => {
    try {
      const diskConfig = loadConfig();
      const currentStatus = getRemoteMcpDevBypassStatus();
      saveRemoteMcpDevBypassState(diskConfig, {
        enabled: currentStatus.enabled === true,
        expiresAt: null,
        reason: currentStatus.reason || 'manual remote MCP development',
        enabledAt: currentStatus.enabledAt || null,
        refreshedAt: new Date().toISOString(),
      });
      console.warn('[mcp-dev-bypass] status refreshed (manual disable only)');
      log('[mcp-dev-bypass] status refreshed (manual disable only)');
      res.json(getRemoteMcpDevBypassStatus());
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // ── Sivants Model Switcher — GET/POST /api/devtools/sivants-models (#2745) ──

  app.get('/api/devtools/sivants-models', requireLocalhostOrToken, requireDevToolsMode, (_req, res) => {
    try {
      const diskConfig = loadConfig();
      const callTypes = Object.keys(SIVANTS_MODEL_DEFAULTS);
      const deepseekEnabled = diskConfig?.settings?.sivantsDeepseekDispatcherEnabled === true;
      let catalog = [];
      try {
        catalog = getSelectableModelCatalog(diskConfig, { categories: ['chat'] }) || [];
      } catch {
        catalog = [];
      }
      const subscriptionModels = getAvailableSivantsModels(DEFAULT_API_PRICING)
        .filter(id => !id.startsWith('deepseek') || deepseekEnabled)
        .map(id => ({ id, group: 'subscription' }));
      const subscriptionIds = new Set(subscriptionModels.map(m => m.id));
      const byokModels = catalog
        .filter(e => !subscriptionIds.has(e.id) && (deepseekEnabled || e.provider !== 'deepseek'))
        .map(e => ({ id: e.id, displayName: e.displayName, provider: e.provider, group: 'byok' }));
      const available = [
        ...subscriptionModels.map(m => m.id),
        ...byokModels.map(m => m.id),
      ];
      const modelGroups = [
        {
          label: 'Subscription (Sivants)',
          models: subscriptionModels.map(m => ({
            id: m.id,
            displayName: m.id,
          })),
        },
        ...(byokModels.length > 0 ? [{
          label: 'Your curated models (BYOK)',
          models: byokModels.map(m => ({
            id: m.id,
            displayName: m.displayName || m.id,
          })),
        }] : []),
      ];
      const models = sanitizeSivantsModels(diskConfig.sivants_models, DEFAULT_API_PRICING);
      const readOnly = available.length === 0;
      res.json({
        ok: true,
        models,
        defaults: SIVANTS_MODEL_DEFAULTS,
        callTypes,
        available,
        modelGroups,
        readOnly,
        deepseekEnabled,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/devtools/sivants-models', requireLocalhostOrToken, requireDevToolsMode, (req, res) => {
    try {
      const body = req.body || {};
      const diskConfig = loadConfig();
      const result = _applySivantsModelsUpdate(body, diskConfig, {
        callTypeDefaults: SIVANTS_MODEL_DEFAULTS,
        pricing: DEFAULT_API_PRICING,
        sanitizeModels: sanitizeSivantsModels,
      });
      if (!result.ok) return res.status(400).json({ error: result.errors.join('; ') });
      saveConfig(diskConfig);
      res.json({ ok: true, models: diskConfig.sivants_models });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // #2942 — Claude Max polling moved to the Electron main process (captured
  // claude.ai session). #2920's startClaudeQuotaPoller (OAuth bearer → 403) is
  // deleted; main pushes usage via POST /api/devtools/quota/claude-session.
  // #7807 — the initial sync runs on the version with hidden runners stripped, so
  // a hidden provider cannot fire an alert or a window-reset notification at boot.
  _syncQuotaNotifications(config.settings?.quotaAlerts, stripHiddenQuotaProviders(getQuotaData(), config.settings));
  // Start Codex poller on mount (#2724)
  _startCodexPoller();
  // #7807 — Agy's mount-time loopback read is itself a provider probe; the
  // poller still registers its callbacks, but the read is skipped while
  // Antigravity is hidden.
  startAgyQuotaPoller({
    broadcastDeployEvent,
    onUpdate: () => {
      if (_configRef) _processQuotaAlertCycle(_configRef.settings?.quotaAlerts, getQuotaData());
    },
    log,
    isEnabled: () => !_quotaProviderHiddenInSettings('antigravity'),
  });
  startGrokQuotaPoller({
    broadcastDeployEvent,
    onUpdate: () => {
      if (_configRef) _processQuotaAlertCycle(_configRef.settings?.quotaAlerts, getQuotaData());
    },
    log,
    // #7807 — re-read at every tick so hiding Grok stops the probe on the next
    // tick and showing it resumes without a restart.
    isEnabled: () => !_quotaProviderHiddenInSettings('grok'),
  });

  // Start Quota Snapshots interval on mount (#2870)
  _startQuotaSnapshotInterval();
}
