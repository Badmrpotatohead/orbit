// #4380 — Ingest the agy subscription status-line sink into Orbit's usage
// recorder under billing_source='subscription'.
//
// The sink (`~/.orbit/agy-subscription-usage.jsonl`, written by #4365) reports
// CUMULATIVE per-conversation token snapshots — not per-turn deltas. The status
// line fires many times per turn, including idle/zero snapshots; quota fractions
// only ever decrease; a conversation_id can be REUSED across turns; and agy
// compacts context (~135k tokens) which RESETS the cumulative counters
// mid-conversation. The dangerous failure mode is silent permanent UNDERCOUNT,
// so durability is prioritized accordingly:
//   - we never SUM tokens across snapshots (always take the per-conversation max),
//   - we persist pending aggregates to disk BEFORE advancing the byte cursor,
//   - emission deltas are anchored to a durable per-conversation ledger so a
//     crash/restart replay is idempotent.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_IDLE_MS = 90_000;
const DEFAULT_POLL_MS = 5_000;
const ONLY_PRODUCT = 'antigravity';
const NEWLINE = 0x0a;

// Module-level singleton guard. Restarts / hot flows must never start two
// intervals racing the cursor/ledger (see FAILURE CONDITIONS in #4380).
let _activeController = null;

function _homeOrbitDir() {
  return path.join(os.homedir(), '.orbit');
}

export function defaultAgySubscriptionPaths(dir = _homeOrbitDir()) {
  return {
    sinkPath: path.join(dir, 'agy-subscription-usage.jsonl'),
    cursorPath: path.join(dir, 'agy-subscription-cursor.json'),
    pendingPath: path.join(dir, 'agy-subscription-pending.json'),
    ledgerPath: path.join(dir, 'agy-subscription-ledger.json'),
    quotaLedgerPath: path.join(dir, 'agy-subscription-quota-ledger.json'),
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

function _finiteNumberOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function _nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}

function _nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function _quotaTelemetryEventsForAgg(agg, nowMs) {
  const events = [];
  const meters = new Set([
    ...Object.keys(agg.quotaFirst || {}),
    ...Object.keys(agg.quotaLast || {}),
  ]);
  for (const meter of meters) {
    const first = agg.quotaFirst?.[meter] || null;
    const last = agg.quotaLast?.[meter] || null;
    const firstFrac = first ? _finiteNumberOrNull(first.remaining_fraction) : null;
    const lastFrac = last ? _finiteNumberOrNull(last.remaining_fraction) : null;
    if (firstFrac == null || lastFrac == null || firstFrac === lastFrac) continue;
    events.push({
      meter,
      firstRemainingFraction: firstFrac,
      lastRemainingFraction: lastFrac,
      deltaRemainingFraction: firstFrac - lastFrac,
      resetTime: last?.reset_time ?? first?.reset_time ?? null,
      resetInSeconds:
        _finiteNumberOrNull(last?.reset_in_seconds) ??
        _finiteNumberOrNull(first?.reset_in_seconds),
      timestamp: agg.lastSnapshotTs != null ? new Date(agg.lastSnapshotTs).toISOString() : new Date(nowMs).toISOString(),
      timestampMs: agg.lastSnapshotTs ?? nowMs,
      conversationId: agg.conversationId,
      modelId: agg.modelId,
      source: 'agy-statusline',
    });
  }
  return events;
}

function _normalizeQuotaLedger(raw) {
  const ledger = raw && typeof raw === 'object' ? raw : {};
  const events = Array.isArray(ledger.events) ? ledger.events : [];
  const latestByMeter = ledger.latestByMeter && typeof ledger.latestByMeter === 'object'
    ? ledger.latestByMeter
    : {};
  return { events, latestByMeter, updatedAt: ledger.updatedAt || null };
}

export function readAgySubscriptionQuotaSnapshot(options = {}) {
  const defaults = defaultAgySubscriptionPaths();
  const quotaLedgerPath = options.quotaLedgerPath || defaults.quotaLedgerPath;
  const ledger = _normalizeQuotaLedger(_readJsonSafe(quotaLedgerPath, { events: [], latestByMeter: {} }));
  const latest = Object.values(ledger.latestByMeter || {})
    .filter(event => event && typeof event === 'object')
    .sort((a, b) => (_finiteNumberOrNull(b.timestampMs) ?? 0) - (_finiteNumberOrNull(a.timestampMs) ?? 0));
  if (!latest.length) return null;
  return {
    source: 'agy-statusline',
    lastUpdated: _finiteNumberOrNull(latest[0].timestampMs) ?? Date.parse(latest[0].timestamp) ?? null,
    updatedAt: ledger.updatedAt || null,
    meters: ledger.latestByMeter,
    events: ledger.events,
  };
}

/**
 * Build the camelCase recorder argument shape (#4380 item 5). The injected
 * recordFn is server.js's _recordApiUsage wrapper in production; tests inject a
 * fake that captures these args.
 */
function _buildRecordArgs(agg, deltaInput, deltaOutput) {
  const quotaDeltaByMeter = {};
  const meters = new Set([
    ...Object.keys(agg.quotaFirst || {}),
    ...Object.keys(agg.quotaLast || {}),
  ]);
  for (const meter of meters) {
    const first = agg.quotaFirst?.[meter] || null;
    const last = agg.quotaLast?.[meter] || null;
    const firstFrac = first ? _finiteNumberOrNull(first.remaining_fraction) : null;
    const lastFrac = last ? _finiteNumberOrNull(last.remaining_fraction) : null;
    const delta = firstFrac != null && lastFrac != null ? firstFrac - lastFrac : null;
    quotaDeltaByMeter[meter] = {
      firstRemainingFraction: firstFrac,
      lastRemainingFraction: lastFrac,
      deltaRemainingFraction: delta,
      resetTime: last?.reset_time ?? first?.reset_time ?? null,
      resetInSeconds:
        _finiteNumberOrNull(last?.reset_in_seconds) ??
        _finiteNumberOrNull(first?.reset_in_seconds),
    };
  }
  return {
    billingSource: 'subscription',
    provider: 'google',
    model: agg.modelId,
    promptTokens: deltaInput,
    completionTokens: deltaOutput,
    callType: 'agy_subscription',
    agent: 'agy',
    usageSource: 'agy-statusline',
    // Top-level sessionId is the conversation_id by design (item 5). The raw
    // session_id from the sink is preserved inside metadata.subscription.
    sessionId: agg.conversationId,
    ts: Number.isFinite(agg.lastSnapshotTs) && agg.lastSnapshotTs > 0 ? agg.lastSnapshotTs : null,
    metadata: {
      subscription: {
        product: agg.product,
        planTier: agg.planTier,
        agentState: agg.agentState,
        conversationId: agg.conversationId,
        sessionId: agg.sessionId,
        contextWindowSize: agg.contextWindowSize,
        quotaDeltaByMeter,
      },
    },
  };
}

/**
 * Construct a tailer over the agy subscription sink. The tailer is fully
 * synchronous and side-effect driven through tick(); it owns no timers so tests
 * can drive it with a fake clock and injected temp paths. startAgySubscriptionIngest
 * wraps this with a polling interval + the singleton guard.
 */
export function createAgySubscriptionTailer(options = {}) {
  const defaults = defaultAgySubscriptionPaths();
  const sinkPath = options.sinkPath || defaults.sinkPath;
  const cursorPath = options.cursorPath || defaults.cursorPath;
  const pendingPath = options.pendingPath || defaults.pendingPath;
  const ledgerPath = options.ledgerPath || defaults.ledgerPath;
  const quotaLedgerPath = options.quotaLedgerPath || defaults.quotaLedgerPath;
  const idleMs = Number.isFinite(Number(options.idleMs)) ? Number(options.idleMs) : DEFAULT_IDLE_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = typeof options.log === 'function' ? options.log : () => {};
  const recordFn = options.recordFn;
  if (typeof recordFn !== 'function') {
    throw new TypeError('createAgySubscriptionTailer requires a recordFn function');
  }

  // ── Durable state, loaded once on construction (startup recovery). ──
  const cursorState = _readJsonSafe(cursorPath, { offset: 0 });
  let offset = _nonNegInt(cursorState.offset);
  const pendingState = _readJsonSafe(pendingPath, { conversations: {} });
  const pending =
    pendingState.conversations && typeof pendingState.conversations === 'object'
      ? pendingState.conversations
      : {};
  const ledgerState = _readJsonSafe(ledgerPath, { conversations: {} });
  const ledger =
    ledgerState.conversations && typeof ledgerState.conversations === 'object'
      ? ledgerState.conversations
      : {};
  let quotaLedger = _normalizeQuotaLedger(_readJsonSafe(quotaLedgerPath, { events: [], latestByMeter: {} }));

  function _persistCursor() {
    _writeJsonAtomic(cursorPath, { offset, updatedAt: now() });
  }
  function _persistPending() {
    _writeJsonAtomic(pendingPath, { conversations: pending, updatedAt: now() });
  }
  function _persistLedger() {
    _writeJsonAtomic(ledgerPath, { conversations: ledger, updatedAt: now() });
  }
  function _persistQuotaLedger() {
    _writeJsonAtomic(quotaLedgerPath, {
      events: quotaLedger.events,
      latestByMeter: quotaLedger.latestByMeter,
      updatedAt: now(),
    });
  }

  function _recordQuotaTelemetry(agg) {
    const events = _quotaTelemetryEventsForAgg(agg, now());
    if (!events.length) return false;
    for (const event of events) {
      quotaLedger.events.push(event);
      quotaLedger.latestByMeter[event.meter] = event;
    }
    if (quotaLedger.events.length > 500) {
      quotaLedger.events = quotaLedger.events.slice(-500);
    }
    _persistQuotaLedger();
    return true;
  }

  function _mergeRecord(record) {
    if (!record || typeof record !== 'object') return false;
    const product = typeof record.product === 'string' ? record.product.trim().toLowerCase() : null;
    if (product !== ONLY_PRODUCT) return false; // only ingest antigravity rows
    const conversationId = _nonEmptyString(record.conversation_id);
    if (!conversationId) return false; // cannot aggregate without a conversation id

    const input = _nonNegInt(record.input_tokens);
    const output = _nonNegInt(record.output_tokens);
    const tsMs = (() => {
      const t = Date.parse(record.ts);
      return Number.isFinite(t) ? t : null;
    })();

    let agg = pending[conversationId];
    if (!agg) {
      agg = {
        conversationId,
        maxInput: 0,
        maxOutput: 0,
        modelId: null,
        planTier: null,
        product: record.product || ONLY_PRODUCT,
        agentState: null,
        sessionId: null,
        contextWindowSize: null,
        quotaFirst: {},
        quotaLast: {},
        lastSnapshotTs: null,
        lastSeenWallMs: now(),
      };
      pending[conversationId] = agg;
    }

    // NEVER sum — always take the per-conversation peak (#4380 item 2).
    agg.maxInput = Math.max(_nonNegInt(agg.maxInput), input);
    agg.maxOutput = Math.max(_nonNegInt(agg.maxOutput), output);
    if (record.model_id != null) agg.modelId = record.model_id;
    if (record.plan_tier != null) agg.planTier = record.plan_tier;
    if (record.product != null) agg.product = record.product;
    if (record.agent_state != null) agg.agentState = record.agent_state; // last wins
    if (record.session_id != null) agg.sessionId = record.session_id;
    const ctx = _finiteNumberOrNull(record.context_window_size);
    if (ctx != null) agg.contextWindowSize = ctx;

    const quota = record.quota && typeof record.quota === 'object' ? record.quota : {};
    for (const meter of Object.keys(quota)) {
      const entry = quota[meter] && typeof quota[meter] === 'object' ? quota[meter] : null;
      if (!entry) continue;
      const frac = _finiteNumberOrNull(entry.remaining_fraction);
      if (frac == null) continue;
      const snapshot = {
        remaining_fraction: frac,
        reset_time: entry.reset_time ?? null,
        reset_in_seconds: _finiteNumberOrNull(entry.reset_in_seconds),
      };
      if (agg.quotaFirst[meter] === undefined) agg.quotaFirst[meter] = snapshot;
      agg.quotaLast[meter] = snapshot; // quota fractions only decrease — last is lowest
    }

    if (tsMs != null) {
      agg.lastSnapshotTs = agg.lastSnapshotTs == null ? tsMs : Math.max(agg.lastSnapshotTs, tsMs);
    }
    // Wall-clock at read time — used ONLY for idle detection, never ordering.
    agg.lastSeenWallMs = now();
    return true;
  }

  function _processNewLines() {
    let buf;
    try {
      buf = fs.readFileSync(sinkPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return; // sink not yet created
      throw err;
    }
    if (buf.length < offset) {
      // File was truncated/rotated underneath us — restart from the top. The
      // ledger keeps re-emission idempotent, so reprocessing is safe.
      offset = 0;
    }
    if (buf.length <= offset) return; // nothing new

    const slice = buf.subarray(offset);
    let idx = 0;
    let consumed = 0;
    let merged = false;
    while (true) {
      const nl = slice.indexOf(NEWLINE, idx);
      if (nl === -1) break; // trailing bytes form an INCOMPLETE line — leave them
      const lineStr = slice.subarray(idx, nl).toString('utf8').trim();
      idx = nl + 1;
      consumed = idx; // a complete, newline-terminated line — safe to advance past
      if (lineStr.length === 0) continue; // blank complete line
      let record = null;
      try {
        record = JSON.parse(lineStr);
      } catch (err) {
        // Malformed COMPLETE line: log and skip past it. Never crash on bad input.
        log(`[agy-ingest] skipping malformed line: ${err?.message || err}`);
        continue;
      }
      if (_mergeRecord(record)) merged = true;
    }

    if (consumed > 0) {
      // WRITE ORDER: persist pending aggregates to disk BEFORE advancing the
      // cursor past those lines. Never advance past a line whose conversation
      // isn't yet captured in durable pending state.
      if (merged) _persistPending();
      offset += consumed;
      _persistCursor();
    }
  }

  function _finalizeConversation(conversationId, agg) {
    const prior =
      ledger[conversationId] && typeof ledger[conversationId] === 'object'
        ? ledger[conversationId]
        : { lastEmittedInput: 0, lastEmittedOutput: 0 };
    let baseInput = _nonNegInt(prior.lastEmittedInput);
    let baseOutput = _nonNegInt(prior.lastEmittedOutput);
    const maxInput = _nonNegInt(agg.maxInput);
    const maxOutput = _nonNegInt(agg.maxOutput);

    // RESET handling: compaction / a fresh context resets the cumulative
    // counter. A backwards counter means a new baseline, never a negative delta.
    if (maxInput < baseInput) baseInput = 0;
    if (maxOutput < baseOutput) baseOutput = 0;
    const deltaInput = Math.max(0, maxInput - baseInput);
    const deltaOutput = Math.max(0, maxOutput - baseOutput);

    if (deltaInput > 0 || deltaOutput > 0) {
      try {
        recordFn(_buildRecordArgs(agg, deltaInput, deltaOutput));
      } catch (err) {
        // finalize MUST NOT throw — an unpriced model or recorder hiccup can
        // never crash the tailer (#4380 FAILURE CONDITIONS).
        log(`[agy-ingest] recordFn failed for ${conversationId}: ${err?.message || err}`);
      }
    }
    _recordQuotaTelemetry(agg);

    // Emit → persist ledger → remove from pending + persist pending. The ledger
    // is the idempotency anchor: once persisted, these tokens never re-emit.
    ledger[conversationId] = { lastEmittedInput: maxInput, lastEmittedOutput: maxOutput };
    _persistLedger();
    delete pending[conversationId];
    _persistPending();
  }

  function _finalizeIdle() {
    const nowMs = now();
    for (const conversationId of Object.keys(pending)) {
      const agg = pending[conversationId];
      if (!agg) continue;
      const lastSeen = _finiteNumberOrNull(agg.lastSeenWallMs) ?? 0;
      // Idle-only finalize. A different conversation_id appearing must NEVER
      // trigger finalize — interleaved status lines would undercount.
      if (nowMs - lastSeen < idleMs) continue;
      _finalizeConversation(conversationId, agg);
    }
  }

  function tick() {
    try {
      _processNewLines();
    } catch (err) {
      log(`[agy-ingest] read error: ${err?.message || err}`);
    }
    try {
      _finalizeIdle();
    } catch (err) {
      log(`[agy-ingest] finalize error: ${err?.message || err}`);
    }
  }

  return {
    tick,
    stop() {
      /* tailer owns no timers */
    },
    // Exposed for tests / diagnostics only.
    _debug: {
      getOffset: () => offset,
      getPending: () => pending,
      getLedger: () => ledger,
      paths: { sinkPath, cursorPath, pendingPath, ledgerPath, quotaLedgerPath },
    },
  };
}

/**
 * Start the boot-time tailer. Idempotent: a module-level singleton ensures
 * restarts / hot flows can't start two intervals racing the cursor/ledger.
 * Returns a controller with stop(). Any sink-read error logs and never crashes
 * boot or stops the interval.
 */
export function startAgySubscriptionIngest(options = {}) {
  if (_activeController) return _activeController;

  const pollMs = Number.isFinite(Number(options.pollMs)) ? Number(options.pollMs) : DEFAULT_POLL_MS;
  const log = typeof options.log === 'function' ? options.log : () => {};

  let tailer;
  try {
    tailer = createAgySubscriptionTailer(options);
  } catch (err) {
    log(`[agy-ingest] failed to construct tailer: ${err?.message || err}`);
    throw err;
  }

  const safeTick = () => {
    try {
      tailer.tick();
    } catch (err) {
      log(`[agy-ingest] tick failed: ${err?.message || err}`);
    }
  };

  // #boot-unblock: defer the initial catch-up scan off the boot-critical path.
  // This start fn runs inside createApp before app.listen; a synchronous first
  // tick over a large on-disk backlog can block the event loop past the startup
  // window and get the server child killed before it binds. The deferred kick
  // runs once the event loop is free (after the server is listening).
  const _initialKick = setTimeout(safeTick, 250); // process anything already pending on disk at boot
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
export function _resetAgySubscriptionIngestSingleton() {
  _activeController = null;
}
