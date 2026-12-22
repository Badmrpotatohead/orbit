import { existsSync, readdirSync, statSync, openSync, fstatSync, readSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import https from 'node:https';
import net from 'node:net';

// #2951a — Antigravity quota via the local language-server.
//
// Antigravity ships a Codeium-lineage language server that listens on a local
// HTTPS port with a per-launch CSRF token. BOTH the port and the token rotate on
// every launch, so they must be re-discovered from main.log on every poll. The
// previous implementation (Cloud Code API OAuth-token fetch + an ls_core
// process-name port scan, with NO CSRF header) never authenticated and so never
// returned real quota — those dead paths are gone. There is exactly ONE poller.
const METHOD_PATH = '/exa.language_server_pb.LanguageServerService/GetUserStatus';
const LOG_TAIL_BYTES = 64 * 1024;          // tail only — main.log can be huge
const REQUEST_TIMEOUT_MS = 10_000;
const PORT_PROBE_TIMEOUT_MS = 1_000;       // #3977 — TCP liveness probe for the discovered port
const POLL_INTERVAL_MS = 300_000;
const MAX_POLL_INTERVAL_MS = 1_800_000;    // backoff cap (30 min) when polls keep failing

// Port + CSRF live on the launch lines; both rotate per launch. LAST match wins.
const PORT_RE = /Local:\s+https:\/\/127\.0\.0\.1:(\d+)\//g;
const CSRF_RE = /--csrf_token\s+([0-9a-fA-F-]{36})/g;

let _homeDir = () => homedir();
let _appData = () => process.env.APPDATA || join(_homeDir(), 'AppData', 'Roaming');
let _listLogFiles = defaultListLogFiles;
let _readLogTail = defaultReadLogTail;
let _requestUserStatus = defaultRequestUserStatus;
let _probePort = defaultProbePort;
let _setTimeout = setTimeout;
let _clearTimeout = clearTimeout;
let _logger = () => {};

let _timer = null;
let _state = {
  status: 'not_configured',
  source: 'cache',
  stale: false,
  lastUpdated: null,
  models: [],
  credits: null,
  tier: null,
  error: null,
};
let _lastOk = null;
let _failLogged = false;        // suppress repeated identical quota-failure logs
let _consecutiveFailures = 0;   // drives poll backoff when the endpoint is down
let _broadcastDeployEvent = null;
let _onUpdate = null;

// #3446a — the `/usage` CLI snapshot (groups + account) lives here. The hidden
// `agy /usage` poller in server.js parses the TUI panel and pushes the result via
// setAgyUsageSnapshot(); getQuotaData() prefers this over the gRPC fallback. AGY
// data lives ONLY under quota.antigravity — this snapshot is part of that slot.
let _usageSnapshot = null;

function emptyState(status, source = 'cache', error = null) {
  return { status, source, stale: false, lastUpdated: null, models: [], credits: null, tier: null, error };
}

function normalizePercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export function parseAgyTier(modelId = '') {
  const m = String(modelId).toLowerCase().match(/[-\s](high|medium|low|std)$/);
  if (!m) return null;
  return m[1] === 'std' ? 'Std' : m[1][0].toUpperCase() + m[1].slice(1);
}

export function labelAgyModel(modelId = '', rawLabel = '') {
  const label = String(rawLabel || '').trim();
  if (label) return label;
  const cleaned = String(modelId || '')
    .replace(/-(high|medium|low|std)$/i, '')
    .split(/[-_]+/)
    .filter(Boolean)
    .map(part => part.toLowerCase() === 'gemini' ? 'Gemini' : part.toUpperCase() === part ? part : part[0]?.toUpperCase() + part.slice(1))
    .join(' ');
  return cleaned || String(modelId || 'Unknown model');
}

function shouldHideModel(item = {}) {
  const modelId = String(item.modelId || item.model || item.id || item.name || '').toLowerCase();
  const label = String(item.label || item.displayName || item.display_name || '').toLowerCase();
  return modelId.endsWith('002') || label.includes('autocomplete') || modelId.includes('autocomplete');
}

function resetTimeFrom(value) {
  if (!value) return null;
  const ms = typeof value === 'number'
    ? (value > 1e12 ? value : value * 1000)
    : new Date(value).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function normalizeModel(item = {}) {
  const modelId = String(item.modelId || item.model_id || item.model || item.id || item.name || item.label || '').trim();
  if (!modelId || shouldHideModel({ ...item, modelId })) return null;
  // clientModelConfigs nest the live numbers under quotaInfo; flat shapes carry
  // them on the item itself. Read fraction first (the confirmed live shape).
  const hasQuotaInfo = item.quotaInfo && typeof item.quotaInfo === 'object';
  const q = hasQuotaInfo ? item.quotaInfo : item;
  let remainingPercent = null;
  const frac = q.remainingFraction ?? q.remaining_fraction;
  if (frac != null && Number.isFinite(Number(frac))) {
    remainingPercent = normalizePercent(Number(frac) * 100);
  } else {
    const used = normalizePercent(q.usedPercent ?? q.usedPct ?? q.used_percentage ?? q.percentUsed ?? q.percent_used);
    const remaining = normalizePercent(q.remainingPercent ?? q.remainingPct ?? q.remaining_percentage ?? q.quotaRemainingPercent ?? q.remaining);
    remainingPercent = remaining ?? (used == null ? null : 100 - used);
  }
  // Gemini models return quotaInfo carrying ONLY a resetTime — no fraction, no
  // derivable used/remaining percent. The native app renders those as exhausted
  // (0% left) + reset time. Match that and KEEP the model; dropping it (the old
  // behavior) hid every Gemini model and left "most constrained" reading 100%.
  // A model with no quotaInfo at all and no derivable percent is still dropped.
  if (remainingPercent == null) {
    if (!hasQuotaInfo) return null;
    remainingPercent = 0;
  }
  return {
    modelId,
    label: labelAgyModel(modelId, item.label || item.displayName || item.display_name),
    tier: parseAgyTier(modelId),
    remainingPercent,
    isExhausted: remainingPercent === 0,
    resetTime: resetTimeFrom(
      q.resetTime ?? q.reset_time ?? q.resetsAt ?? q.resets_at ?? q.refreshAt ?? q.refresh_at ??
      item.resetTime ?? item.reset_time ?? item.resetsAt ?? item.resets_at,
    ),
  };
}

function collectModelLike(value, out = []) {
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    for (const item of value) collectModelLike(item, out);
    return out;
  }
  const normalized = normalizeModel(value);
  if (normalized) out.push(normalized);
  for (const key of ['models', 'quotas', 'modelQuotas', 'model_quotas', 'usage', 'quota', 'clientModelConfigs']) {
    if (value[key]) collectModelLike(value[key], out);
  }
  return out;
}

function creditPair(available, monthly) {
  const a = Number(available);
  const m = Number(monthly);
  if (!Number.isFinite(a) && !Number.isFinite(m)) return null;
  const avail = Number.isFinite(a) ? a : null;
  const mon = Number.isFinite(m) ? m : null;
  const remainingPercent = (avail != null && mon != null && mon > 0)
    ? Math.max(0, Math.min(100, Math.round((avail / mon) * 100)))
    : null;
  return { available: avail, monthly: mon, remainingPercent };
}

function extractCredits(planStatus) {
  if (!planStatus || typeof planStatus !== 'object') return null;
  const info = (planStatus.planInfo && typeof planStatus.planInfo === 'object') ? planStatus.planInfo : {};
  const prompt = creditPair(planStatus.availablePromptCredits, info.monthlyPromptCredits);
  const flow = creditPair(planStatus.availableFlowCredits, info.monthlyFlowCredits);
  if (!prompt && !flow) return null;
  return { prompt, flow };
}

export function isGeminiModel(model = {}) {
  return String(model.modelId || '').toLowerCase().includes('gemini') ||
    String(model.label || '').toLowerCase().includes('gemini');
}

// Pull the ordered identifier list from the payload's "Recommended" sort group.
// clientModelSorts shape is not locked, so accept either an array of groups or an
// object map, and tolerate string entries or objects carrying a modelId/label.
function extractRecommendedOrder(configData) {
  const sorts = configData?.clientModelSorts;
  if (!sorts) return [];
  const isRecommended = name => String(name || '').toLowerCase().includes('recommend');
  let group = null;
  if (Array.isArray(sorts)) {
    group = sorts.find(s => isRecommended(s?.sortName ?? s?.name ?? s?.group ?? s?.groupName ?? s?.label ?? s?.key));
  } else if (typeof sorts === 'object') {
    const key = Object.keys(sorts).find(isRecommended);
    if (key) group = sorts[key];
  }
  if (!group) return [];
  const list = Array.isArray(group)
    ? group
    : (group.modelIds || group.models || group.ids || group.items || group.order || []);
  return (Array.isArray(list) ? list : [])
    .map(entry => typeof entry === 'string'
      ? entry
      : String(entry?.modelId || entry?.model_id || entry?.model || entry?.id || entry?.label || entry?.name || ''))
    .map(s => s.toLowerCase())
    .filter(Boolean);
}

// Gemini-only + Recommended-order. The Antigravity panel shows the models the user
// actually runs here (Gemini Flash/Pro); Claude/Opus/GPT-OSS are excluded. Order
// follows the payload's Recommended group; anything not listed keeps its original
// relative position behind the ordered set (stable sort).
function filterAndOrderGeminiModels(models, configData) {
  const order = extractRecommendedOrder(configData);
  const orderIndex = (model) => {
    const id = String(model.modelId || '').toLowerCase();
    const label = String(model.label || '').toLowerCase();
    let idx = order.findIndex(o => o === id || o === label);
    if (idx === -1) idx = order.findIndex(o => id.includes(o) || o.includes(id) || label.includes(o) || o.includes(label));
    return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
  };
  const filtered = models.filter(isGeminiModel);
  const target = filtered.length ? filtered : models;
  return target
    .map((model, i) => ({ model, i }))
    .sort((a, b) => (orderIndex(a.model) - orderIndex(b.model)) || (a.i - b.i))
    .map(x => x.model);
}

export function normalizeAgyQuotaPayload(payload, source) {
  // GetUserStatus roots everything under userStatus; flat fixtures pass through.
  const root = (payload && typeof payload === 'object' && payload.userStatus && typeof payload.userStatus === 'object')
    ? payload.userStatus
    : (payload || {});
  const configs = root.cascadeModelConfigData?.clientModelConfigs;
  const credits = extractCredits(root.planStatus);
  const tier = (typeof root.userTier?.name === 'string' && root.userTier.name.trim()) ? root.userTier.name.trim() : null;

  const explicitEmpty =
    (Array.isArray(payload?.models) && payload.models.length === 0) ||
    (Array.isArray(configs) && configs.length === 0);

  const modelSource = Array.isArray(configs) ? configs : payload;
  const collected = collectModelLike(modelSource)
    .filter((model, idx, arr) => arr.findIndex(m => m.modelId === model.modelId) === idx);
  const models = filterAndOrderGeminiModels(collected, root.cascadeModelConfigData);

  if (!models.length) {
    if (explicitEmpty || credits) {
      return {
        status: 'ok', source, stale: false, lastUpdated: Date.now(),
        models: [], credits, tier, noLimitsReached: true, error: null,
      };
    }
    throw new Error('No model quota data found');
  }
  return {
    status: 'ok', source, stale: false, lastUpdated: Date.now(),
    models, credits, tier, noLimitsReached: false, error: null,
  };
}

// ---------------------------------------------------------------------------
// Discovery — %APPDATA%\Antigravity\logs\main.log (never hardcode the user).
// Tail the last ~64KB and handle rotation: the current launch's "Local:" line
// can land in the newest rotated segment, so a missing port in the active log is
// not "not running" until the newest rotated segment is also checked.
// ---------------------------------------------------------------------------
function logDir() {
  return join(_appData(), 'Antigravity', 'logs');
}

function defaultListLogFiles() {
  const dir = logDir();
  const active = join(dir, 'main.log');
  const files = existsSync(active) ? [active] : [];
  try {
    const rotated = readdirSync(dir)
      .filter(n => n !== 'main.log' && /^main.*\.log(\.\d+)?$|^main\.log\.\d+$/i.test(n))
      .map(n => {
        const path = join(dir, n);
        let mtime = 0;
        try { mtime = statSync(path).mtimeMs; } catch { /* skip */ }
        return { path, mtime };
      })
      .sort((a, b) => b.mtime - a.mtime)
      .map(e => e.path);
    files.push(...rotated);
  } catch { /* dir missing -> caller degrades to "not running" */ }
  return files;
}

function defaultReadLogTail(path, maxBytes = LOG_TAIL_BYTES) {
  if (!existsSync(path)) return '';
  const fd = openSync(path, 'r');
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    if (len <= 0) return '';
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    return buf.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function lastMatch(text, re) {
  re.lastIndex = 0;
  let m;
  let last = null;
  while ((m = re.exec(text)) !== null) last = m[1];
  return last;
}

// Lightweight TCP connect probe — is anything actually listening on the local
// language-server port? Resolves true on connect, false on refused/unreachable/
// timeout. Never rejects. Used by discoverEndpoint() so we don't hand the gRPC
// caller a port the log still names but Antigravity has already rotated away from.
function defaultProbePort(port, { timeoutMs = PORT_PROBE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (live) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      resolve(live);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

// Pure log scan: pull the most recent launch line's port + CSRF from the active
// and rotated main.log tails. No liveness check — that's discoverEndpoint's job.
function inspectEndpointLogs() {
  const files = _listLogFiles();
  if (!files.length) {
    return {
      endpoint: null,
      code: 'no_log_files',
      error: 'No Antigravity launch log found',
    };
  }
  let sawReadableLog = false;
  let sawPort = false;
  let sawCsrf = false;
  for (const file of files) {
    let text = '';
    try { text = _readLogTail(file, LOG_TAIL_BYTES); } catch { continue; }
    if (!text) continue;
    sawReadableLog = true;
    const port = lastMatch(text, PORT_RE);
    const csrf = lastMatch(text, CSRF_RE);
    sawPort ||= !!port;
    sawCsrf ||= !!csrf;
    if (port && csrf) {
      return {
        endpoint: { port: Number(port), csrf },
        code: 'launch_found',
        error: null,
      };
    }
  }
  if (!sawReadableLog) {
    return {
      endpoint: null,
      code: 'logs_unreadable_or_empty',
      error: 'Antigravity launch logs are empty or unreadable',
    };
  }
  if (sawPort && !sawCsrf) {
    return {
      endpoint: null,
      code: 'csrf_missing',
      error: 'Antigravity launch port found, but its CSRF token is missing from the log tail',
    };
  }
  if (sawCsrf && !sawPort) {
    return {
      endpoint: null,
      code: 'port_missing',
      error: 'Antigravity CSRF token found, but its launch port is missing from the log tail',
    };
  }
  return {
    endpoint: null,
    code: 'launch_line_not_found',
    error: 'No Antigravity launch line found in active or rotated main.log tails',
  };
}

function _discoverEndpointFromLogs() {
  return inspectEndpointLogs().endpoint;
}

// #3977 — discover the endpoint, then LIVE-CHECK the port before returning it.
// AGY rotates the port on every launch, so the log can still name a port that has
// already been rotated away; returning it would make the gRPC caller hit a dead
// socket. So: discover -> TCP-probe -> if dead, re-discover once and probe again
// -> return null if still dead. The caller treats null as "not running" and falls
// back cleanly instead of hammering a rotated-away port.
async function discoverEndpointWithDiagnostic() {
  let discovery = inspectEndpointLogs();
  if (discovery.endpoint && await _probePort(discovery.endpoint.port)) return discovery;
  // Stale/rotated (or nothing found) — re-read the logs once in case a fresh
  // launch line has just landed, then probe that.
  const retry = inspectEndpointLogs();
  if (retry.endpoint && await _probePort(retry.endpoint.port)) return retry;
  if (discovery.endpoint || retry.endpoint) {
    return {
      endpoint: null,
      code: 'launch_port_not_live',
      error: 'Antigravity launch found, but its discovered local port is no longer listening',
    };
  }
  return retry.code === 'launch_line_not_found' ? discovery : retry;
}

async function discoverEndpoint() {
  return (await discoverEndpointWithDiagnostic()).endpoint;
}

// ---------------------------------------------------------------------------
// Call — POST GetUserStatus over the self-signed local HTTPS server. TLS
// verification is disabled SCOPED to this single 127.0.0.1 request via a per-call
// https.Agent; the global TLS-reject env var is never touched.
// ---------------------------------------------------------------------------
function defaultRequestUserStatus({ port, csrf }) {
  return new Promise((resolve, reject) => {
    const body = '{}';
    const agent = new https.Agent({ rejectUnauthorized: false });
    const req = https.request({
      hostname: '127.0.0.1',
      port,
      path: METHOD_PATH,
      method: 'POST',
      agent,
      rejectUnauthorized: false,
      timeout: REQUEST_TIMEOUT_MS,
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': csrf,
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        const status = res.statusCode || 0;
        resolve({ status, ok: status >= 200 && status < 300, text: data });
      });
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function parseMaybeJson(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) throw new Error('Empty response');
  const firstJson = trimmed.search(/[\[{]/);
  if (firstJson > 0) return JSON.parse(trimmed.slice(firstJson));
  return JSON.parse(trimmed);
}

function degraded(error) {
  if (_lastOk) return { ..._lastOk, status: 'unavailable', source: 'cache', stale: true, error };
  return emptyState('unavailable', 'cache', error);
}

function logFailOnce(reason) {
  if (_failLogged) return;
  _logger(`[quota-agy] quota poll failing (${reason}) - suppressing repeats until recovery`);
  _failLogged = true;
}

async function pollOnce() {
  let discovery;
  try {
    discovery = await discoverEndpointWithDiagnostic();
  } catch (err) {
    discovery = {
      endpoint: null,
      code: 'discovery_failed',
      error: `Antigravity launch discovery failed: ${err?.message || err}`,
    };
  }
  if (!discovery.endpoint) {
    logFailOnce(discovery.error);
    return degraded(discovery.error);
  }

  try {
    const res = await _requestUserStatus(discovery.endpoint);
    if (!res || !res.ok) {
      logFailOnce(`loopback HTTP ${res?.status ?? 'no-response'}`);
      return degraded('Unable to retrieve quota data');
    }
    const payload = parseMaybeJson(res.text);
    const next = normalizeAgyQuotaPayload(payload, 'loopback');
    _failLogged = false;
    return next;
  } catch (err) {
    logFailOnce(err.message);
    return degraded('Unable to retrieve quota data');
  }
}

function publish(next) {
  _state = next;
  if (next.status === 'ok') _lastOk = next;
  if (typeof _onUpdate === 'function') _onUpdate(next);
  if (next.status === 'ok' && typeof _broadcastDeployEvent === 'function') {
    _broadcastDeployEvent({ type: 'quota-provider-update', provider: 'agy', data: next });
  }
}

async function pollAndPublish() {
  const next = await pollOnce();
  publish(next);
  if (next.status === 'ok') _consecutiveFailures = 0;
  else _consecutiveFailures++;
  return next;
}

// #3446a — SELF-SCHEDULING DISABLED. The gRPC poller no longer runs on its own
// timer. AGY quota now refreshes through the hidden `agy /usage` poller
// (server.js), and this gRPC path is invoked ON DEMAND only — from that poller's
// failure path — so the two sources can never write concurrently (dueling
// pollers). startAgyQuotaPoller() therefore only registers callbacks; it starts
// no interval. _nextPollDelay/schedule are retired.

export function startAgyQuotaPoller({ broadcastDeployEvent, onUpdate, log: logger, isEnabled } = {}) {
  _broadcastDeployEvent = broadcastDeployEvent || null;
  _onUpdate = onUpdate || null;
  if (logger) _logger = logger;
  // One immediate loopback read prevents the public quota snapshot from sitting
  // forever at the module's not_configured default when the hidden /usage monitor
  // is intentionally disabled. No timer lives here; server.js owns the one
  // mutually-exclusive schedule for either /usage or its loopback fallback.
  //
  // #7807 — when `isEnabled` says the runner is hidden, the callbacks are still
  // registered (the reveal path and the `agy /usage` poller publish through them)
  // but the mount-time loopback read — itself a provider probe — does not run.
  if (typeof isEnabled === 'function' && !isEnabled()) return getAgyQuotaData();
  return pollAndPublish();
}

// On-demand gRPC fetch — the /usage poller's fallback so the 5h display never
// regresses when the CLI spawn/parse fails. Polls once and publishes; no timer.
export async function fetchAgyOnDemand() {
  return pollAndPublish();
}

// Retained name for the manual-retry route and existing tests. Same as
// fetchAgyOnDemand: a single poll + publish, with no rescheduling.
export async function forceRefresh() {
  return pollAndPublish();
}

export function getAgyQuotaData() {
  return _state;
}

// #3446a — store/read the parsed `/usage` snapshot (groups + account). Kept in
// this module so the antigravity slot in getQuotaData() has a single source for
// both the CLI snapshot and the gRPC fallback. Lives ONLY under quota.antigravity.
export function setAgyUsageSnapshot(snapshot) {
  _usageSnapshot = (snapshot && typeof snapshot === 'object' && snapshot.groups) ? snapshot : null;
  return _usageSnapshot;
}

export function getAgyUsageSnapshot() {
  return _usageSnapshot;
}

export function _setAgyQuotaTestHooks(hooks = {}) {
  if (hooks.appData) _appData = hooks.appData;
  if (hooks.homeDir) _homeDir = hooks.homeDir;
  if (hooks.listLogFiles) _listLogFiles = hooks.listLogFiles;
  if (hooks.readLogTail) _readLogTail = hooks.readLogTail;
  if (hooks.requestUserStatus) _requestUserStatus = hooks.requestUserStatus;
  if (hooks.probePort) _probePort = hooks.probePort;
  if (hooks.setTimeout) _setTimeout = hooks.setTimeout;
  if (hooks.clearTimeout) _clearTimeout = hooks.clearTimeout;
  if (hooks.logger) _logger = hooks.logger;
  if (hooks.reset) {
    if (_timer) _clearTimeout(_timer);
    _timer = null;
    _state = emptyState('not_configured');
    _lastOk = null;
    _failLogged = false;
    _consecutiveFailures = 0;
    _broadcastDeployEvent = null;
    _onUpdate = null;
    _usageSnapshot = null;
  }
}

// Exposed for unit tests only.
export const _internals = {
  discoverEndpoint,
  discoverEndpointWithDiagnostic,
  inspectEndpointLogs,
  lastMatch,
  PORT_RE,
  CSRF_RE,
};
