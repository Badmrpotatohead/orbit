// #8588 — Agent Scorecard: the opt-in anonymous usage sender.
//
// THIS FILE IS THE WHOLE EGRESS. The README section "Anonymous usage sharing"
// lists exactly what is sent and links here; keep the two in step.
//
// Guarantees:
//   - Off by default. Until the person turns "Help improve Orbit: share
//     anonymous tool usage" on, no code path here reads the tool-call record
//     for sending, queues an event or opens a connection.
//   - Turning it on starts from "now": calls recorded while it was off are
//     never sent. Turning it off clears the queue.
//   - An event is built from a closed list of fields (EVENT_FIELDS). Nothing
//     is copied by spreading a row. No account id, email, project name, path,
//     intent, argument or result value is ever read into an event.
//   - Sending runs on its own unref'd timer, off the tool-call path, and
//     every step is fail-open: it never slows or fails a tool call or a run.
//   - The request carries no cookies and no Authorization header.

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const USAGE_EVENTS_ROUTE = '/orbit-usage/events';
export const USAGE_DEFAULT_API_URL = 'https://api.sivants.com';
export const USAGE_BATCH_MAX_EVENTS = 500;
export const USAGE_BATCH_INTERVAL_MS = 5 * 60_000;
export const USAGE_COLLECT_INTERVAL_MS = 30_000;
export const USAGE_DAILY_EVENT_CAP = 2000;
export const USAGE_QUEUE_MAX_EVENTS = 5000;
export const USAGE_BACKOFF_BASE_MS = 60_000;
export const USAGE_BACKOFF_MAX_MS = 60 * 60_000;
export const USAGE_REQUEST_TIMEOUT_MS = 10_000;

export const SURFACE_ACTIONS = Object.freeze(['shown', 'followed', 'dismissed']);

// Every key an event may carry, per kind. The body test asserts on this list.
export const TOOL_EVENT_FIELDS = Object.freeze([
  'kind', 'install_id', 'session_hash', 'orbit_version', 'client_name', 'client_version',
  'tool', 'result', 'error_code', 'duration_bucket',
]);
export const SURFACE_EVENT_FIELDS = Object.freeze([
  'kind', 'install_id', 'orbit_version', 'surface', 'action',
]);
export const EVENT_FIELDS = Object.freeze([...new Set([...TOOL_EVENT_FIELDS, ...SURFACE_EVENT_FIELDS])]);

const RESULTS = new Set(['ok', 'error', 'refused', 'timeout']);
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,79}$/;
const CODE_RE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;
const CLIENT_TEXT_RE = /^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,63}$/;
const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,31}$/;
const SURFACE_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function durationBucket(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return 'lt_100ms';
  if (value < 100) return 'lt_100ms';
  if (value < 1000) return 'lt_1s';
  if (value < 5000) return 'lt_5s';
  if (value < 30_000) return 'lt_30s';
  return 'gte_30s';
}

function emptyState() {
  return {
    version: 1,
    enabled: false,
    asked: false,
    installId: null,
    salt: null,
    cursor: 0,
    day: null,
    dayCount: 0,
    queue: [],
  };
}

function utcDay(now) {
  return new Date(now).toISOString().slice(0, 10);
}

export function readUsageState(path, fsImpl = { existsSync, readFileSync }) {
  const state = emptyState();
  try {
    if (!path || !fsImpl.existsSync(path)) return state;
    const raw = JSON.parse(fsImpl.readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object') return state;
    state.enabled = raw.enabled === true;
    state.asked = raw.asked === true || typeof raw.enabled === 'boolean';
    state.installId = typeof raw.installId === 'string' && UUID_RE.test(raw.installId) ? raw.installId : null;
    state.salt = typeof raw.salt === 'string' && /^[0-9a-f]{32,128}$/.test(raw.salt) ? raw.salt : null;
    state.cursor = Number.isSafeInteger(raw.cursor) && raw.cursor >= 0 ? raw.cursor : 0;
    state.day = typeof raw.day === 'string' ? raw.day : null;
    state.dayCount = Number.isSafeInteger(raw.dayCount) && raw.dayCount >= 0 ? raw.dayCount : 0;
    state.queue = Array.isArray(raw.queue) ? raw.queue.filter(isWellFormedEvent).slice(-USAGE_QUEUE_MAX_EVENTS) : [];
  } catch { /* unreadable state is treated as never asked, sharing off */ }
  return state;
}

export function isWellFormedEvent(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
  const allowed = event.kind === 'surface' ? SURFACE_EVENT_FIELDS : event.kind === 'tool_call' ? TOOL_EVENT_FIELDS : null;
  return !!allowed && Object.keys(event).every((key) => allowed.includes(key));
}

function writeUsageState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state), 'utf8');
  renameSync(temp, path);
}

const clientText = (value) => (typeof value === 'string' && CLIENT_TEXT_RE.test(value.trim()) ? value.trim() : null);
const clientVersion = (value) => (typeof value === 'string' && VERSION_RE.test(value.trim()) ? value.trim() : null);

/**
 * Build one tool-call event from a tool-call record row. Reads only: session
 * ids (to hash), client name/version, tool, result, error_code, duration_ms.
 * Returns null for a row that is not an Orbit tool call.
 */
export function buildToolEvent(row, { installId, salt, orbitVersion, isKnownTool = null }) {
  if (!row || row.server !== 'orbit') return null;
  const tool = typeof row.tool === 'string' ? row.tool : '';
  if (!TOOL_NAME_RE.test(tool) || (typeof isKnownTool === 'function' && !isKnownTool(tool))) return null;
  const sessionKey = row.session_id || row.agent_session_id || (row.run_id != null ? `run:${row.run_id}` : null);
  return {
    kind: 'tool_call',
    install_id: installId,
    session_hash: sessionKey ? hashSession(salt, sessionKey) : null,
    orbit_version: orbitVersion,
    client_name: clientText(row.client_name),
    client_version: clientVersion(row.client_version),
    tool,
    result: RESULTS.has(row.result) ? row.result : 'error',
    error_code: typeof row.error_code === 'string' && CODE_RE.test(row.error_code) ? row.error_code : null,
    duration_bucket: durationBucket(row.duration_ms),
  };
}

export function hashSession(salt, sessionId) {
  return createHash('sha256').update(`${salt}:${String(sessionId)}`).digest('hex').slice(0, 24);
}

/**
 * createUsageSender({ getDb, statePath, orbitVersion, fetchFn, now, ... })
 *
 *   getStatus()                  → { enabled, asked, sentToday, queued, capReached }
 *   setEnabled(boolean)          → status (the only way to turn it on or off)
 *   recordSurfaceEvent(surface, action) → boolean queued   (the hook surfaces call)
 *   tick({ force })              → collect new rows, send when due (timer; tests)
 *   start() / stop()
 */
export function createUsageSender({
  getDb,
  statePath,
  orbitVersion = 'unknown',
  apiUrl = () => process.env.SIVANTS_API_URL || USAGE_DEFAULT_API_URL,
  fetchFn = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  isKnownTool = null,
  log = () => {},
  fsImpl = null,
} = {}) {
  const version = typeof orbitVersion === 'string' && VERSION_RE.test(orbitVersion) ? orbitVersion : 'unknown';
  let state = readUsageState(statePath, fsImpl || undefined);
  let timer = null;
  let sending = false;
  let lastSendAt = now();
  let nextAttemptAt = 0;
  let failures = 0;

  const save = () => {
    try { if (statePath) writeUsageState(statePath, state); } catch (error) {
      try { log(`[usage-sharing] state write failed: ${error?.message || error}`); } catch { /* ignore */ }
    }
  };

  const rollDay = () => {
    const today = utcDay(now());
    if (state.day !== today) { state.day = today; state.dayCount = 0; }
  };

  const capReached = () => { rollDay(); return state.dayCount >= USAGE_DAILY_EVENT_CAP; };

  const status = () => {
    rollDay();
    return {
      enabled: state.enabled === true,
      asked: state.asked === true,
      sentToday: state.dayCount,
      queued: state.queue.length,
      capReached: state.dayCount >= USAGE_DAILY_EVENT_CAP,
    };
  };

  const currentMaxRowId = () => {
    try { return Number(getDb()?.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM agent_tool_calls').get()?.id) || 0; } catch { return 0; }
  };

  function claimSetupPrompt() {
    if (state.asked || state.enabled) return false;
    state.asked = true;
    save();
    return true;
  }

  function setEnabled(enabled) {
    const on = enabled === true;
    if (on && !state.enabled) {
      // One install id and one salt, made once, kept locally. Never the account id.
      if (!state.installId) state.installId = randomUUID();
      if (!state.salt) state.salt = randomBytes(24).toString('hex');
      // Start from now: calls recorded while sharing was off are never sent.
      state.cursor = currentMaxRowId();
      state.queue = [];
      lastSendAt = now();
    }
    if (!on) { state.queue = []; failures = 0; nextAttemptAt = 0; }
    state.enabled = on;
    state.asked = true;
    save();
    return status();
  }

  function enqueue(events) {
    rollDay();
    let added = 0;
    for (const event of events) {
      if (state.dayCount >= USAGE_DAILY_EVENT_CAP) break;
      state.queue.push(event);
      state.dayCount += 1;
      added += 1;
    }
    if (state.queue.length > USAGE_QUEUE_MAX_EVENTS) state.queue = state.queue.slice(-USAGE_QUEUE_MAX_EVENTS);
    return added;
  }

  function recordSurfaceEvent(surface, action) {
    try {
      if (state.enabled !== true) return false;
      if (typeof surface !== 'string' || !SURFACE_RE.test(surface) || !SURFACE_ACTIONS.includes(action)) return false;
      const added = enqueue([{ kind: 'surface', install_id: state.installId, orbit_version: version, surface, action }]);
      if (added) save();
      return added > 0;
    } catch { return false; }
  }

  function collect() {
    if (state.enabled !== true) return 0;
    const db = getDb();
    if (!db) return 0;
    const rows = db.prepare(`SELECT id, server, session_id, agent_session_id, run_id, client_name, client_version,
        tool, result, error_code, duration_ms
      FROM agent_tool_calls WHERE id > ? AND server = 'orbit' ORDER BY id LIMIT ?`).all(state.cursor, USAGE_BATCH_MAX_EVENTS);
    if (!rows.length) return 0;
    const events = [];
    for (const row of rows) {
      const event = buildToolEvent(row, { installId: state.installId, salt: state.salt, orbitVersion: version, isKnownTool });
      if (event) events.push(event);
    }
    // Rows past the daily cap are skipped, not held for tomorrow.
    state.cursor = rows[rows.length - 1].id;
    const added = enqueue(events);
    save();
    return added;
  }

  async function send() {
    if (sending || state.enabled !== true || !state.queue.length) return false;
    const stamp = now();
    if (stamp < nextAttemptAt) return false;
    sending = true;
    const batch = state.queue.slice(0, USAGE_BATCH_MAX_EVENTS);
    try {
      const response = await fetchFn(`${String(apiUrl()).replace(/\/+$/, '')}${USAGE_EVENTS_ROUTE}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: batch }),
        credentials: 'omit',
        signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(USAGE_REQUEST_TIMEOUT_MS) : undefined,
      });
      if (!response || !response.ok) throw new Error(`usage endpoint answered ${response ? response.status : 'nothing'}`);
      // The person may have turned sharing off while the request was in flight.
      if (state.enabled === true) state.queue = state.queue.slice(batch.length);
      failures = 0;
      nextAttemptAt = 0;
      lastSendAt = stamp;
      save();
      return true;
    } catch (error) {
      failures += 1;
      nextAttemptAt = stamp + Math.min(USAGE_BACKOFF_MAX_MS, USAGE_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 10));
      try { log(`[usage-sharing] send failed (will retry): ${error?.message || error}`); } catch { /* ignore */ }
      save();
      return false;
    } finally {
      sending = false;
    }
  }

  async function tick({ force = false } = {}) {
    try {
      if (state.enabled !== true) return { sent: false, collected: 0 };
      const collected = collect();
      const due = force || state.queue.length >= USAGE_BATCH_MAX_EVENTS || now() - lastSendAt >= USAGE_BATCH_INTERVAL_MS;
      let sent = false;
      while (due && state.queue.length && await send()) {
        sent = true;
        if (state.queue.length < USAGE_BATCH_MAX_EVENTS) break;
      }
      return { sent, collected };
    } catch (error) {
      try { log(`[usage-sharing] tick failed: ${error?.message || error}`); } catch { /* ignore */ }
      return { sent: false, collected: 0 };
    }
  }

  function start() {
    if (timer) return;
    timer = setIntervalFn(() => { void tick(); }, USAGE_COLLECT_INTERVAL_MS);
    if (typeof timer?.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) clearIntervalFn(timer);
    timer = null;
  }

  return { getStatus: status, claimSetupPrompt, setEnabled, recordSurfaceEvent, tick, start, stop, capReached };
}

// The sender the server created, for the hook below.
let _activeSender = null;
export function setActiveUsageSender(sender) { _activeSender = sender || null; }

/**
 * The single hook scorecard surfaces call to report that a surface was shown,
 * followed or dismissed. Does nothing (returns false) while sharing is off.
 */
export function recordSurfaceEvent(surface, action) {
  try { return _activeSender ? _activeSender.recordSurfaceEvent(surface, action) : false; } catch { return false; }
}
