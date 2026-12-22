// #7172a — Ingest Grok CLI subscription turns from ~/.grok/logs/unified.jsonl
// into Orbit's usage recorder under billing_source='subscription'.
//
// Unlike the Antigravity sink (agy-subscription-ingest.js), Grok's
// shell.turn.inference_done events are PER-TURN token deltas, not cumulative
// snapshots — they are safe to sum directly, one recorded row per turn. Do NOT
// port the max-per-conversation ledger machinery from the agy ingester; that
// exists solely because the Antigravity sink is cumulative and resets on
// context compaction. This module instead follows codex-subscription-ingest.js's
// shape: a cursor-based tail of an append-only file.
//
// inference_done does not carry the model name. The model arrives on a
// separate, sparse "model changed" event scoped by session id (ctx.sid). We
// track the last-seen model per sid while scanning forward and fall back to
// GROK_DEFAULT_MODEL when a turn's sid has no model yet.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_POLL_MS = 15_000;
const NEWLINE = 0x0a;

// Single named fallback — never write a null/empty/'unknown' model into
// api_usage. The panel groups rows by model and a blank row is worse than a
// defaulted one.
export const GROK_DEFAULT_MODEL = 'grok-4.6';

let _activeController = null;

function _homeOrbitDir() {
  return path.join(os.homedir(), '.orbit');
}

function _defaultLogPath() {
  return path.join(os.homedir(), '.grok', 'logs', 'unified.jsonl');
}

export function defaultGrokSubscriptionIngestPaths(dir = _homeOrbitDir()) {
  return {
    logPath: _defaultLogPath(),
    cursorPath: path.join(dir, 'grok-subscription-cursor.json'),
  };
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

function _readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function _nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

function _finiteNumberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function _nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Construct a tailer over the Grok unified log. Fully synchronous and
 * side-effect driven through tick(); owns no timers so tests can drive it
 * with injected temp paths. startGrokSubscriptionIngest wraps this with a
 * polling interval + the singleton guard.
 */
export function createGrokSubscriptionTailer(options = {}) {
  const defaults = defaultGrokSubscriptionIngestPaths();
  const logPath = options.logPath || defaults.logPath;
  const cursorPath = options.cursorPath || defaults.cursorPath;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const recordFn = options.recordFn;
  if (typeof recordFn !== 'function') {
    throw new TypeError('createGrokSubscriptionTailer requires a recordFn function');
  }

  const cursorState = _readJsonSafe(cursorPath, { offset: 0 });
  let offset = _nonNegInt(cursorState.offset);

  // Last-seen model per session id, tracked forward while scanning. Not
  // persisted across restarts — a restart only means a handful of turns fall
  // back to GROK_DEFAULT_MODEL until their sid's "model changed" event is
  // re-observed (it lives earlier in the file, so a fresh scan from offset 0
  // would see it; a resumed scan from a non-zero cursor may not). This never
  // blocks or duplicates ingestion, only affects labeling for that window.
  const modelBySid = new Map();

  function _persistCursor() {
    _writeJsonAtomic(cursorPath, { offset, updatedAt: now() });
  }

  function _recordTurn(record) {
    const ctx = record.ctx && typeof record.ctx === 'object' ? record.ctx : {};
    const sid = _nonEmptyString(record.sid);
    const knownModel = sid ? modelBySid.get(sid) : null;
    const usedFallback = !knownModel;
    const model = knownModel || GROK_DEFAULT_MODEL;
    const tsMs = Date.parse(record.ts);
    const recordedTimestamp = Number.isFinite(tsMs) && tsMs > 0 ? tsMs : now();

    recordFn({
      billingSource: 'subscription',
      provider: 'xai',
      model,
      promptTokens: _nonNegInt(ctx.prompt_tokens),
      completionTokens: _nonNegInt(ctx.completion_tokens),
      cacheReadInputTokens: _nonNegInt(ctx.cached_prompt_tokens),
      callType: 'grok_subscription',
      agent: 'grok',
      usageSource: 'grok-unified-log',
      sessionId: sid,
      ttftMs: _finiteNumberOrNull(ctx.ttft_ms),
      tokensPerSec: _finiteNumberOrNull(ctx.tokens_per_sec),
      latencyMs: _finiteNumberOrNull(ctx.model_elapsed_ms),
      ts: recordedTimestamp,
      metadata: {
        subscription: {
          reasoningTokens: _nonNegInt(ctx.reasoning_tokens),
          attempts: _nonNegInt(ctx.attempts),
          loopIndex: _finiteNumberOrNull(ctx.loop_index),
          usedFallbackModel: usedFallback,
        },
      },
    });
    return usedFallback;
  }

  function _processRecord(record) {
    if (!record || typeof record !== 'object') return false;
    if (record.msg === 'model changed') {
      const sid = _nonEmptyString(record.sid);
      const ctx = record.ctx && typeof record.ctx === 'object' ? record.ctx : {};
      const model = _nonEmptyString(ctx.model);
      if (sid && model) modelBySid.set(sid, model);
      return false;
    }
    if (record.msg !== 'shell.turn.inference_done') return false;
    return _recordTurn(record);
  }

  function tick() {
    let size;
    try {
      size = fs.statSync(logPath).size;
    } catch (err) {
      if (err && err.code === 'ENOENT') return; // sink not yet created
      log(`[grok-subscription-ingest] stat failed for ${logPath}: ${err?.message || err}`);
      return;
    }

    // Truncation/rotation: file is shorter than our stored cursor. Reset to 0
    // and rescan rather than skipping the file forever.
    if (size < offset) {
      log(`[grok-subscription-ingest] ${logPath} shrank below cursor (${size} < ${offset}); resetting cursor to 0`);
      offset = 0;
    }
    if (size <= offset) return; // nothing new

    const bytesToRead = size - offset;
    const slice = Buffer.allocUnsafe(bytesToRead);
    let fd;
    let bytesRead = 0;
    try {
      fd = fs.openSync(logPath, 'r');
      bytesRead = fs.readSync(fd, slice, 0, bytesToRead, offset);
    } catch (err) {
      log(`[grok-subscription-ingest] read failed for ${logPath}: ${err?.message || err}`);
      return;
    } finally {
      if (fd != null) fs.closeSync(fd);
    }

    const readable = slice.subarray(0, bytesRead);
    let idx = 0;
    let consumed = 0;
    let fallbackCount = 0;
    while (true) {
      const nl = readable.indexOf(NEWLINE, idx);
      if (nl === -1) break; // incomplete trailing line — leave it for the next tick
      const lineEnd = nl > idx && readable[nl - 1] === 0x0d ? nl - 1 : nl;
      const lineStr = readable.subarray(idx, lineEnd).toString('utf8').trim();
      idx = nl + 1;
      consumed = idx; // a complete, newline-terminated line — safe to advance past
      if (lineStr.length === 0) continue;
      let record;
      try {
        record = JSON.parse(lineStr);
      } catch (err) {
        log(`[grok-subscription-ingest] skipping malformed line: ${err?.message || err}`);
        continue;
      }
      try {
        if (_processRecord(record)) fallbackCount += 1;
      } catch (err) {
        log(`[grok-subscription-ingest] recordFn failed: ${err?.message || err}`);
      }
    }

    if (consumed > 0) {
      // Rows are recorded synchronously via recordFn above, before the cursor
      // is ever persisted below — write the cursor only AFTER usage rows are
      // recorded, never before, so a crash mid-pass rescans instead of
      // silently dropping rows.
      offset += consumed;
      _persistCursor();
    }
    if (fallbackCount > 0) {
      log(`[grok-subscription-ingest] ${fallbackCount} turn(s) this pass used fallback model ${GROK_DEFAULT_MODEL} (no "model changed" event seen yet for their session)`);
    }
  }

  return {
    tick,
    stop() {
      /* tailer owns no timers */
    },
    _debug: {
      getOffset: () => offset,
      getModelBySid: () => modelBySid,
      paths: { logPath, cursorPath },
    },
  };
}

/**
 * Start the boot-time tailer. Idempotent: a module-level singleton ensures
 * restarts / hot flows can't start two intervals racing the cursor. Returns a
 * controller with stop(). Any read error logs and never crashes boot or stops
 * the interval.
 */
export function startGrokSubscriptionIngest(options = {}) {
  if (_activeController) return _activeController;

  const pollMs = Number.isFinite(Number(options.pollMs)) ? Number(options.pollMs) : DEFAULT_POLL_MS;
  const log = typeof options.log === 'function' ? options.log : () => {};

  let tailer;
  try {
    tailer = createGrokSubscriptionTailer(options);
  } catch (err) {
    log(`[grok-subscription-ingest] failed to construct tailer: ${err?.message || err}`);
    throw err;
  }

  const safeTick = () => {
    try {
      tailer.tick();
    } catch (err) {
      log(`[grok-subscription-ingest] tick failed: ${err?.message || err}`);
    }
  };

  // Defer the initial catch-up scan off the boot-critical path (mirrors the
  // codex/agy ingesters): this start fn runs inside createApp before
  // app.listen, and a synchronous first tick over a large on-disk backlog
  // could block the event loop past the startup window.
  const _initialKick = setTimeout(safeTick, 250);
  if (typeof _initialKick.unref === 'function') _initialKick.unref();

  const interval = setInterval(safeTick, pollMs);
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

// Test-only: reset the singleton so suites can exercise the guard repeatedly.
/** #8678 — ingest now (a benchmark run is about to be cleaned up). */
export async function tickGrokSubscriptionIngestNow() {
  if (!_activeController) return false;
  await _activeController.tick();
  return true;
}

export function _resetGrokSubscriptionIngestSingleton() {
  _activeController = null;
}
