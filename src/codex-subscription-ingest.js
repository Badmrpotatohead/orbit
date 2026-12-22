// #4384 — Ingest Codex CLI rollout token_count events into Orbit's usage
// recorder under billing_source='subscription'.
//
// Codex rollout token_count events expose last_token_usage as the per-call
// delta. Never aggregate, diff, or use total_token_usage here.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAsarPathSegment } from './no-asar-fs.js';

const DEFAULT_SCAN_INTERVAL_MS = 15_000;
const NEWLINE = 0x0a;

// #boot-unblock: only ingest rollouts modified within this window. Older
// sessions were already recorded when fresh, so re-walking months of history on
// every pass is pure waste — and a stalled cursor over that backlog is what
// froze startup. Skipping stale files keeps each scan small.
const DEFAULT_MAX_FILE_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// #boot-unblock: process at most this many records between event-loop yields so
// a large on-disk rollout backlog drains without starving the HTTP server and
// tripping the 30s startup-watchdog kill.
const YIELD_EVERY = 200;
function _yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

let _activeController = null;

function _defaultRootDir() {
  return path.join(os.homedir(), '.codex', 'sessions');
}

function _defaultOrbitDir() {
  return path.join(os.homedir(), '.orbit');
}

export function defaultCodexSubscriptionIngestPaths(dir = _defaultOrbitDir()) {
  return {
    rootDir: _defaultRootDir(),
    cursorPath: path.join(dir, 'codex-subscription-cursors.json'),
  };
}

function _readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function _writeJsonAtomic(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  } catch {
    /* directory may already exist */
  }
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, filePath);
}

function _nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

function _nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function _stableUsageJson(value) {
  if (!value || typeof value !== 'object') return null;
  return JSON.stringify({
    input_tokens: _nonNegInt(value.input_tokens),
    cached_input_tokens: _nonNegInt(value.cached_input_tokens),
    output_tokens: _nonNegInt(value.output_tokens),
    reasoning_output_tokens: _nonNegInt(value.reasoning_output_tokens),
    total_tokens: _nonNegInt(value.total_tokens),
  });
}

function _discoverRolloutFiles(rootDir, log, cutoffMs = 0) {
  const out = [];
  function walk(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      log(`[codex-subscription-ingest] scan skipped for ${dir}: ${err?.message || err}`);
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory() && !isAsarPathSegment(fullPath)) {
        walk(fullPath);
      } else if (entry.isFile() && /^rollout-.*\.jsonl$/i.test(entry.name)) {
        // #boot-unblock: skip rollouts older than the recency window so the scan
        // stays bounded to active sessions instead of all history.
        if (cutoffMs > 0) {
          let mtimeMs;
          try {
            mtimeMs = fs.statSync(fullPath).mtimeMs;
          } catch {
            continue;
          }
          if (mtimeMs < cutoffMs) continue;
        }
        out.push(fullPath);
      }
    }
  }
  walk(rootDir);
  out.sort();
  return out;
}

function _buildRecordArgs(state, info, timestamp) {
  const usage = info?.last_token_usage && typeof info.last_token_usage === 'object'
    ? info.last_token_usage
    : null;
  if (!usage) return null;
  const model = _nonEmptyString(state.currentModel);
  if (!model) return null;
  return {
    billingSource: 'subscription',
    provider: state.provider || 'openai',
    model,
    promptTokens: _nonNegInt(usage.input_tokens),
    completionTokens: _nonNegInt(usage.output_tokens),
    cacheReadInputTokens: _nonNegInt(usage.cached_input_tokens),
    callType: 'codex_subscription',
    agent: 'codex',
    usageSource: 'codex-rollout',
    sessionId: state.sessionId,
    // #8678 — the working folder lets a benchmark run claim its own rows.
    cwd: state.cwd || null,
    ts: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null,
    metadata: {
      subscription: {
        reasoningOutputTokens: _nonNegInt(usage.reasoning_output_tokens),
        modelContextWindow: _nonNegInt(info.model_context_window),
      },
    },
  };
}

export function createCodexSubscriptionTailer(options = {}) {
  const defaults = defaultCodexSubscriptionIngestPaths();
  const rootDir = options.rootDir || defaults.rootDir;
  const cursorPath = options.cursorPath || defaults.cursorPath;
  const maxFileAgeMs = Number.isFinite(Number(options.maxFileAgeMs))
    ? Math.max(0, Number(options.maxFileAgeMs))
    : DEFAULT_MAX_FILE_AGE_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const recordFn = options.recordFn;
  if (typeof recordFn !== 'function') {
    throw new TypeError('createCodexSubscriptionTailer requires a recordFn function');
  }

  const cursorState = _readJsonSafe(cursorPath, { files: {} });
  const filesState = cursorState.files && typeof cursorState.files === 'object' ? cursorState.files : {};
  const cursors = {};
  const fileStates = {};
  for (const filePath of Object.keys(filesState)) {
    const entry = filesState[filePath];
    if (entry && typeof entry === 'object') {
      cursors[filePath] = _nonNegInt(entry.offset);
      fileStates[filePath] = {
        provider: _nonEmptyString(entry.provider) || 'openai',
        sessionId: _nonEmptyString(entry.sessionId) || null,
        currentModel: _nonEmptyString(entry.currentModel) || null,
        lastRecordedUsageJson: _nonEmptyString(entry.lastRecordedUsageJson) || null,
        cwd: _nonEmptyString(entry.cwd) || null,
      };
    } else {
      cursors[filePath] = _nonNegInt(entry);
    }
  }

  let _ticking = null; // in-flight tick; overlapping callers wait on it instead of double-scanning

  function _stateFor(filePath) {
    if (!fileStates[filePath]) {
      fileStates[filePath] = {
        provider: 'openai',
        sessionId: null,
        currentModel: null,
        lastRecordedUsageJson: null,
        cwd: null,
      };
    }
    return fileStates[filePath];
  }

  function _persistCursors() {
    const files = {};
    for (const filePath of Object.keys({ ...cursors, ...fileStates }).sort()) {
      const state = _stateFor(filePath);
      files[filePath] = {
        offset: _nonNegInt(cursors[filePath]),
        provider: state.provider || 'openai',
        sessionId: state.sessionId || null,
        currentModel: state.currentModel || null,
        lastRecordedUsageJson: state.lastRecordedUsageJson || null,
        cwd: state.cwd || null,
      };
    }
    _writeJsonAtomic(cursorPath, { files, updatedAt: now() });
  }

  function _processRecord(record, filePath) {
    if (!record || typeof record !== 'object') return true;
    const state = _stateFor(filePath);
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : {};

    if (record.type === 'session_meta') {
      state.provider = _nonEmptyString(payload.model_provider) || state.provider || 'openai';
      state.sessionId = _nonEmptyString(payload.id) || state.sessionId;
      state.cwd = _nonEmptyString(payload.cwd) || state.cwd || null;
      return true;
    }

    if (record.type === 'turn_context') {
      state.currentModel = _nonEmptyString(payload.model) || state.currentModel;
      return true;
    }

    if (record.type !== 'event_msg' || payload.type !== 'token_count') return true;

    const info = payload.info && typeof payload.info === 'object' ? payload.info : null;
    const usageJson = _stableUsageJson(info?.last_token_usage);
    if (!usageJson) return true;
    if (usageJson === state.lastRecordedUsageJson) return true;

    const args = _buildRecordArgs(state, info, Date.parse(record.timestamp));
    if (!args) return true;
    try {
      recordFn(args);
    } catch (err) {
      log(`[codex-subscription-ingest] recordFn failed for ${filePath}: ${err?.message || err}`);
      return false;
    }
    state.lastRecordedUsageJson = usageJson;
    return true;
  }

  async function _processFile(filePath) {
    let size;
    try {
      size = fs.statSync(filePath).size;
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      throw err;
    }

    let offset = _nonNegInt(cursors[filePath]);
    if (size < offset) offset = 0;
    if (size <= offset) {
      cursors[filePath] = offset;
      return;
    }

    const bytesToRead = size - offset;
    const slice = Buffer.allocUnsafe(bytesToRead);
    let fd;
    try {
      fd = fs.openSync(filePath, 'r');
      const bytesRead = fs.readSync(fd, slice, 0, bytesToRead, offset);
      if (bytesRead < bytesToRead) size = offset + bytesRead;
    } finally {
      if (fd != null) fs.closeSync(fd);
    }

    const readable = slice.subarray(0, size - offset);
    let idx = 0;
    let consumed = 0;
    let changed = offset !== cursors[filePath];
    let sinceYield = 0;
    while (true) {
      const nl = readable.indexOf(NEWLINE, idx);
      if (nl === -1) break;
      const lineEnd = nl > idx && readable[nl - 1] === 0x0d ? nl - 1 : nl;
      const lineStr = readable.subarray(idx, lineEnd).toString('utf8').trim();
      const nextIdx = nl + 1;
      if (lineStr.length > 0) {
        let record;
        try {
          record = JSON.parse(lineStr);
        } catch (err) {
          log(`[codex-subscription-ingest] skipping malformed line in ${filePath}: ${err?.message || err}`);
          idx = nextIdx;
          consumed = nextIdx;
          changed = true;
          continue;
        }
        const before = JSON.stringify(_stateFor(filePath));
        const ok = _processRecord(record, filePath);
        if (!ok) break;
        if (JSON.stringify(_stateFor(filePath)) !== before) changed = true;
      }
      idx = nextIdx;
      consumed = nextIdx;
      // #boot-unblock: hand the event loop back every YIELD_EVERY records so the
      // HTTP server stays responsive while a backlog drains. Persist cursor
      // progress at the boundary so the work just done is durable/resumable.
      if (++sinceYield >= YIELD_EVERY) {
        sinceYield = 0;
        if (changed) {
          cursors[filePath] = offset + consumed;
          _persistCursors();
          changed = false;
        }
        await _yieldToEventLoop();
      }
    }

    if (consumed > 0 || changed) {
      cursors[filePath] = offset + consumed;
      _persistCursors();
    }
  }

  function tick() {
    // A prior (possibly long backlog) tick is still draining: wait for it.
    if (_ticking) return _ticking;
    _ticking = _tick().finally(() => { _ticking = null; });
    return _ticking;
  }

  async function _tick() {
    {
      let files = [];
      try {
        const cutoffMs = maxFileAgeMs > 0 ? now() - maxFileAgeMs : 0;
        files = _discoverRolloutFiles(rootDir, log, cutoffMs);
      } catch (err) {
        log(`[codex-subscription-ingest] scan failed: ${err?.message || err}`);
        return;
      }
      for (const filePath of files) {
        try {
          await _processFile(filePath);
        } catch (err) {
          log(`[codex-subscription-ingest] read failed for ${filePath}: ${err?.message || err}`);
        }
        // #boot-unblock: yield between files too — many small rollout files would
        // otherwise process back-to-back (each below the in-file yield threshold)
        // and starve the event loop in aggregate.
        await _yieldToEventLoop();
      }
    }
  }

  return {
    tick,
    stop() {
      /* tailer owns no timers */
    },
    _debug: {
      getCursors: () => cursors,
      getFileStates: () => fileStates,
      paths: { rootDir, cursorPath },
    },
  };
}

export function startCodexSubscriptionIngest(options = {}) {
  if (_activeController) return _activeController;

  const scanIntervalMs = Number.isFinite(Number(options.scanIntervalMs))
    ? Number(options.scanIntervalMs)
    : DEFAULT_SCAN_INTERVAL_MS;
  const log = typeof options.log === 'function' ? options.log : () => {};

  let tailer;
  try {
    tailer = createCodexSubscriptionTailer(options);
  } catch (err) {
    log(`[codex-subscription-ingest] failed to construct tailer: ${err?.message || err}`);
    throw err;
  }

  const safeTick = () => {
    Promise.resolve()
      .then(() => tailer.tick())
      .catch((err) => log(`[codex-subscription-ingest] tick failed: ${err?.message || err}`));
  };

  // #boot-unblock: defer the initial catch-up scan off the boot-critical path.
  // This start fn runs inside createApp before app.listen; a synchronous first
  // tick over a large on-disk backlog can block the event loop past the startup
  // window and get the server child killed before it binds. The deferred kick
  // runs once the event loop is free (after the server is listening).
  const _initialKick = setTimeout(safeTick, 250);
  if (typeof _initialKick.unref === 'function') _initialKick.unref();

  const interval = setInterval(safeTick, scanIntervalMs);
  if (typeof interval.unref === 'function') interval.unref();

  const controller = {
    tick: () => tailer.tick(),
    stop() {
      clearInterval(interval);
      try {
        tailer.stop();
      } catch {
        /* noop */
      }
      if (_activeController === controller) _activeController = null;
    },
  };
  _activeController = controller;
  return controller;
}

/** #8678 — ingest now (a benchmark run is about to be cleaned up). */
export async function tickCodexSubscriptionIngestNow() {
  if (!_activeController) return false;
  await _activeController.tick();
  return true;
}

export function _resetCodexSubscriptionIngestSingleton() {
  _activeController = null;
}
