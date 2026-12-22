// #4382 — Ingest Claude Code JSONL session transcripts into Orbit's usage
// recorder under billing_source='subscription'.
//
// Claude Code transcripts are already per-turn usage records. Unlike the agy
// subscription lane, this tailer must never aggregate or delta counters: every
// assistant line with message.usage becomes exactly one usage row.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAsarPathSegment } from './no-asar-fs.js';

const DEFAULT_SCAN_INTERVAL_MS = 15_000;
const DEFAULT_UUID_LEDGER_CAP = 5_000;
// #boot-unblock: only ingest transcripts modified within this window. Older
// sessions were already recorded when they were fresh, so re-walking months of
// history on every pass is pure waste — and a stalled cursor over that backlog
// is what froze startup. Skipping stale files keeps each scan small.
const DEFAULT_MAX_FILE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const NEWLINE = 0x0a;
// A profile captured during a live /api/health timeout showed the recursive
// transcript discovery spending 773ms in fs.statSync. Keep discovery on the
// libuv filesystem pool and periodically return control while walking a large
// Claude projects tree so a full scan cannot monopolize the server thread.
const DISCOVERY_YIELD_EVERY = 64;

// #boot-unblock: process at most this many records between event-loop yields so
// a large initial backlog drains without starving the HTTP server (health
// checks, dashboard) and tripping the 30s startup-watchdog kill.
const YIELD_EVERY = 200;
function _yieldToEventLoop() {
  return new Promise((resolve) => setImmediate(resolve));
}

let _activeController = null;

function _defaultRootDir() {
  return path.join(os.homedir(), '.claude', 'projects');
}

function _defaultOrbitDir() {
  return path.join(os.homedir(), '.orbit');
}

export function defaultClaudeSubscriptionIngestPaths(dir = _defaultOrbitDir()) {
  return {
    rootDir: _defaultRootDir(),
    cursorPath: path.join(dir, 'claude-subscription-cursors.json'),
    uuidLedgerPath: path.join(dir, 'claude-subscription-uuid-ledger.json'),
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

function _sessionIdFromPath(filePath) {
  const base = path.basename(filePath);
  return base.toLowerCase().endsWith('.jsonl') ? base.slice(0, -6) : base;
}

async function _discoverJsonlFiles(rootDir, log, cutoffMs = 0) {
  const out = [];
  let visited = 0;
  async function yieldDuringDiscovery() {
    visited += 1;
    if (visited % DISCOVERY_YIELD_EVERY === 0) await _yieldToEventLoop();
  }
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return;
      log(`[claude-subscription-ingest] scan skipped for ${dir}: ${err?.message || err}`);
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory() && !isAsarPathSegment(fullPath)) {
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.jsonl')) {
        // #boot-unblock: skip transcripts older than the recency window so the
        // scan stays bounded to active sessions instead of all history.
        if (cutoffMs > 0) {
          let mtimeMs;
          try {
            mtimeMs = (await fs.promises.stat(fullPath)).mtimeMs;
          } catch {
            continue;
          }
          if (mtimeMs < cutoffMs) continue;
        }
        out.push(fullPath);
      }
      await yieldDuringDiscovery();
    }
  }
  await walk(rootDir);
  out.sort();
  return out;
}

function _normalizeLedgerOrder(value) {
  return Array.isArray(value) ? value.filter((id) => typeof id === 'string' && id.length > 0) : [];
}

function _buildLedgerSet(order) {
  return new Set(order);
}

function _addUuid(order, set, uuid, cap) {
  if (!uuid || set.has(uuid)) return false;
  order.push(uuid);
  set.add(uuid);
  while (order.length > cap) {
    const old = order.shift();
    if (old) set.delete(old);
  }
  return true;
}

function _buildRecordArgs(record, filePath) {
  const message = record?.message && typeof record.message === 'object' ? record.message : null;
  const usage = message?.usage && typeof message.usage === 'object' ? message.usage : null;
  if (!usage) return null;
  const model = _nonEmptyString(message.model);
  if (!model) return null;
  const sessionId = _nonEmptyString(record.sessionId) || _nonEmptyString(record.session_id) || _sessionIdFromPath(filePath);
  const timestamp = Date.parse(record.timestamp);
  return {
    billingSource: 'subscription',
    provider: 'anthropic',
    model,
    // #8678 — Anthropic reports input_tokens as only the uncached tail of the
    // prompt (often single digits); cache writes and reads are separate. The
    // api_usage contract (and calculateApiUsageCost) treats prompt_tokens as
    // the whole input with cache_read a subset, so sum all three. Before this,
    // cache writes were dropped and cache reads were clamped away in pricing.
    promptTokens: _nonNegInt(usage.input_tokens) + _nonNegInt(usage.cache_creation_input_tokens) + _nonNegInt(usage.cache_read_input_tokens),
    completionTokens: _nonNegInt(usage.output_tokens),
    cacheReadInputTokens: _nonNegInt(usage.cache_read_input_tokens),
    callType: 'claude_subscription',
    agent: 'claude-code',
    usageSource: 'claude-transcript',
    sessionId,
    // #8678 — the working folder lets a benchmark run claim its own rows.
    cwd: _nonEmptyString(record.cwd),
    ts: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : null,
    metadata: {
      subscription: {
        uncachedInputTokens: _nonNegInt(usage.input_tokens),
        cacheCreationInputTokens: _nonNegInt(usage.cache_creation_input_tokens),
        serviceTier: usage.service_tier ?? message.service_tier ?? null,
      },
    },
  };
}

export function createClaudeSubscriptionTailer(options = {}) {
  const defaults = defaultClaudeSubscriptionIngestPaths();
  const rootDir = options.rootDir || defaults.rootDir;
  const cursorPath = options.cursorPath || defaults.cursorPath;
  const uuidLedgerPath = options.uuidLedgerPath || defaults.uuidLedgerPath;
  const uuidLedgerCap = Number.isFinite(Number(options.uuidLedgerCap))
    ? Math.max(1, Math.floor(Number(options.uuidLedgerCap)))
    : DEFAULT_UUID_LEDGER_CAP;
  const maxFileAgeMs = Number.isFinite(Number(options.maxFileAgeMs))
    ? Math.max(0, Number(options.maxFileAgeMs))
    : DEFAULT_MAX_FILE_AGE_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const recordFn = options.recordFn;
  if (typeof recordFn !== 'function') {
    throw new TypeError('createClaudeSubscriptionTailer requires a recordFn function');
  }

  const cursorState = _readJsonSafe(cursorPath, { files: {} });
  const cursors = cursorState.files && typeof cursorState.files === 'object' ? cursorState.files : {};
  for (const filePath of Object.keys(cursors)) {
    cursors[filePath] = _nonNegInt(cursors[filePath]);
  }

  const ledgerState = _readJsonSafe(uuidLedgerPath, { uuids: [] });
  const uuidOrder = _normalizeLedgerOrder(ledgerState.uuids);
  const uuidSet = _buildLedgerSet(uuidOrder);

  let _ledgerDirty = false; // pending ledger additions not yet flushed to disk
  let _ticking = null;      // in-flight tick; overlapping callers wait on it instead of double-scanning

  function _persistCursors() {
    _writeJsonAtomic(cursorPath, { files: cursors, updatedAt: now() });
  }

  function _persistLedger() {
    _writeJsonAtomic(uuidLedgerPath, { uuids: uuidOrder, updatedAt: now() });
  }

  function _processRecord(record, filePath) {
    if (!record || typeof record !== 'object') return true;
    if (record.type !== 'assistant') return true;
    const usage = record.message?.usage;
    if (!usage || typeof usage !== 'object') return true;
    const uuid = _nonEmptyString(record.uuid) || _nonEmptyString(record.id);
    if (uuid && uuidSet.has(uuid)) return true;

    const args = _buildRecordArgs(record, filePath);
    if (!args) return true;
    try {
      recordFn(args);
    } catch (err) {
      log(`[claude-subscription-ingest] recordFn failed for ${uuid || filePath}: ${err?.message || err}`);
      return false;
    }
    // #boot-unblock: do NOT rewrite the (hundreds-of-KB) uuid ledger to disk on
    // every record — that per-record atomic write over a large transcript
    // backlog pinned the event loop for 30s+ and starved /api/health. Just mark
    // the ledger dirty; _processFile flushes it (with the cursor) at each yield
    // boundary and at end-of-file.
    if (uuid && _addUuid(uuidOrder, uuidSet, uuid, uuidLedgerCap)) {
      _ledgerDirty = true;
    }
    return true;
  }

  // Flush pending ledger additions and (optionally) advance the persisted cursor
  // together. Cursor and ledger move in lockstep so an unclean crash resumes
  // from the last flushed offset instead of re-recording already-ingested rows.
  function _flushProgress(filePath, newCursor) {
    if (_ledgerDirty) {
      _persistLedger();
      _ledgerDirty = false;
    }
    if (newCursor != null && newCursor !== cursors[filePath]) {
      cursors[filePath] = newCursor;
      _persistCursors();
    }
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
      if (bytesRead < bytesToRead) {
        // The file changed while we were reading. Process only the stable bytes
        // actually read; the next scan will pick up any remainder.
        size = offset + bytesRead;
      }
    } finally {
      if (fd != null) fs.closeSync(fd);
    }
    const readable = slice.subarray(0, size - offset);
    let idx = 0;
    let consumed = 0;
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
          log(`[claude-subscription-ingest] skipping malformed line in ${filePath}: ${err?.message || err}`);
          idx = nextIdx;
          consumed = nextIdx;
          continue;
        }
        const ok = _processRecord(record, filePath);
        if (!ok) break;
      }
      idx = nextIdx;
      consumed = nextIdx;
      // #boot-unblock: hand the event loop back every YIELD_EVERY records so the
      // HTTP server stays responsive while a large backlog drains. Flush
      // ledger+cursor at the boundary so the work just done is durable.
      if (++sinceYield >= YIELD_EVERY) {
        sinceYield = 0;
        _flushProgress(filePath, offset + consumed);
        await _yieldToEventLoop();
      }
    }

    if (consumed > 0 || offset !== cursors[filePath]) {
      _flushProgress(filePath, offset + consumed);
    } else {
      _flushProgress(filePath, null);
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
        files = await _discoverJsonlFiles(rootDir, log, cutoffMs);
      } catch (err) {
        log(`[claude-subscription-ingest] scan failed: ${err?.message || err}`);
        return;
      }
      for (const filePath of files) {
        try {
          await _processFile(filePath);
        } catch (err) {
          log(`[claude-subscription-ingest] read failed for ${filePath}: ${err?.message || err}`);
        }
        // #boot-unblock: yield between files too — many small transcripts would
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
      getUuidOrder: () => uuidOrder,
      paths: { rootDir, cursorPath, uuidLedgerPath },
    },
  };
}

export function startClaudeSubscriptionIngest(options = {}) {
  if (_activeController) return _activeController;

  const scanIntervalMs = Number.isFinite(Number(options.scanIntervalMs))
    ? Number(options.scanIntervalMs)
    : DEFAULT_SCAN_INTERVAL_MS;
  const log = typeof options.log === 'function' ? options.log : () => {};

  let tailer;
  try {
    tailer = createClaudeSubscriptionTailer(options);
  } catch (err) {
    log(`[claude-subscription-ingest] failed to construct tailer: ${err?.message || err}`);
    throw err;
  }

  const safeTick = () => {
    Promise.resolve()
      .then(() => tailer.tick())
      .catch((err) => log(`[claude-subscription-ingest] tick failed: ${err?.message || err}`));
  };

  // #boot-unblock: the initial catch-up scan can churn a large transcript
  // backlog — every new record triggers a full atomic rewrite of the uuid
  // ledger — for tens of seconds. startClaudeSubscriptionIngest() runs inside
  // createApp on the boot-critical path (before app.listen), so a synchronous
  // first tick here blocked the event loop past the 30s startup window and the
  // parent killed the server child before it could bind its port. Defer the
  // first scan off the boot path; it runs once the event loop is free (after
  // the HTTP server is listening), and the recurring interval covers the rest.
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
export async function tickClaudeSubscriptionIngestNow() {
  if (!_activeController) return false;
  await _activeController.tick();
  return true;
}

export function _resetClaudeSubscriptionIngestSingleton() {
  _activeController = null;
}
