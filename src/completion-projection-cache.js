// ============================================================
// Orbit — Completion Projection Cache
// ============================================================
// Persists the git+DB completion projection to a JSON file per project so the
// Completions view can serve from disk WITHOUT running `git log` on every
// render. The cache also records the git HEAD it was built from, which feeds
// the Phase-3 incremental path (rebuild only commits newer than cached HEAD).
//
// File: ~/.orbit/completion-projection/<slug>.json
//   { schema, slug, head, builtAt, count, entries: [...projection entries...] }
//
// This module never opens its own native SQLite driver — DB rows arrive via the
// injected `getPromptRows(slug)` callback, which the server backs with its
// existing better-sqlite3 handle (queue.js getDb). Keeping the driver out of
// here preserves the dual-runtime invariant (node:sqlite/better-sqlite3 must
// not be top-level imported in server-loaded modules — see project memory).
// ============================================================

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { orbitDir } from './paths.js';
import { getCachedGitFact, runGitInWorker } from './git-executor.js';
import { evictMapToSize, memoryPressureMaxEntries, touchMapEntry } from './memory-pressure-bounds.js';
import { readCompletionLog } from './completion-log.js';
import { applyRenumber, fetchGitCommitsAsync, isBookkeepingCommit, parsePromptNumber, PROJECTION_COMMIT_WINDOW, PROJECTION_ROW_WINDOW, takeSubstantiveCommitWindow } from './completion-projection.js';
import { indexRunIds, resolveRunAttribution } from './orbit-run-trailer.js';
import { buildProjectionOffThread, mergeCompletionLogProjectionOffThread } from './completion-projection-worker-client.js';
import { withHeavyOp } from './heavy-op-breadcrumb.js';
import { resolveQueueFinalizationEvidence } from './queue-finalization.js';
import { readProjectionCacheJson, writeProjectionCacheJson } from './projection-cache-io.js';
import { realCompletionNote } from './completion-summary-resolver.js';
import { ByteBudgetLruCache } from './byte-budget-lru.js';

const CACHE_SCHEMA = 10; // v10: active rows/commits are windowed and projection construction runs in a worker
const CACHE_SUBDIR = 'completion-projection';
// Upper bound on commits retained per project so the projection build is always
// CPU-bounded (well under the 500ms event-loop budget), never the full 3000+ history.
const MAX_COMMITS = PROJECTION_COMMIT_WINDOW;

// TTL cache for gitHead results — avoids sync git spawns on every hot-path
// cache-validation call. 10s TTL: commits happen much less frequently than
// the 2-3s /queue/all poll interval.
const _headCheckTTL = 10_000;
const _HEAD_CACHE_MAX = 64;
const _headCache = new Map(); // projectPath → { head, checkedAt }
const _ROW_FACTS_MAX = 48;
export const PROJECTION_ROW_FACTS_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const _rowFactsByHead = new ByteBudgetLruCache({
  maxBytes: PROJECTION_ROW_FACTS_CACHE_MAX_BYTES,
  maxEntries: _ROW_FACTS_MAX,
});

function _trimHeadCache() {
  evictMapToSize(_headCache, memoryPressureMaxEntries(_HEAD_CACHE_MAX));
}

function _rememberHead(projectPath, head) {
  if (!projectPath || !head) return;
  touchMapEntry(_headCache, projectPath, { head, checkedAt: Date.now() });
  _trimHeadCache();
}

function _cachedGitHead(projectPath) {
  const now = Date.now();
  const entry = _headCache.get(projectPath);
  if (entry && (now - entry.checkedAt) < _headCheckTTL) {
    touchMapEntry(_headCache, projectPath, entry);
    return entry.head;
  }
  const head = gitHead(projectPath) || entry?.head || null;
  if (head) _rememberHead(projectPath, head);
  gitHeadAsync(projectPath).then((next) => {
    if (next) _rememberHead(projectPath, next);
  }).catch(() => {});
  return head;
}

export function projectionRowFactsCacheKey(slug, head) {
  return `${String(slug || '')}@${String(head || '')}`;
}

export function rememberProjectionRowFacts(slug, head, facts) {
  if (!slug || !head || !facts) return facts;
  invalidateProjectionRowFacts(slug, { exceptHead: head });
  touchMapEntry(_rowFactsByHead, projectionRowFactsCacheKey(slug, head), facts);
  evictMapToSize(_rowFactsByHead, memoryPressureMaxEntries(_ROW_FACTS_MAX));
  return facts;
}

export function getProjectionRowFacts(slug, head) {
  if (!slug || !head) return null;
  const key = projectionRowFactsCacheKey(slug, head);
  const facts = _rowFactsByHead.get(key);
  if (!facts) return null;
  touchMapEntry(_rowFactsByHead, key, facts);
  return facts;
}

export function invalidateProjectionRowFacts(slug, { exceptHead = null } = {}) {
  const prefix = `${String(slug || '')}@`;
  const keep = exceptHead ? projectionRowFactsCacheKey(slug, exceptHead) : null;
  for (const key of [..._rowFactsByHead.keys()]) {
    if (key.startsWith(prefix) && key !== keep) _rowFactsByHead.delete(key);
  }
}

// ---------------------------------------------------------------------------
// Terminal-reason enrichment (steps 1–3 from #3421)
// ---------------------------------------------------------------------------

// A recorded completion result is already the canonical projection verdict.
// Keep it out of the legacy git-evidence normalizer, which may otherwise promote
// a recorded Failed/Partial result merely because the projection sees a commit.
export function applyCompletionLogAuthorityToProjectionEntry(entry, reason) {
  const source = String(entry?.verdictSource || entry?.verdict_source || reason?.evidence?.source || '').toLowerCase();
  if (source !== 'completion_log' || !reason?.state) return false;
  const alreadyDone = String(reason.state || '').toUpperCase() === 'ALREADY_DONE'
    && reason?.evidence?.authoritativeNoChange?.authoritative === true;
  entry.status = alreadyDone ? 'completed' : (reason?.evidence?.queueStatus || entry.status);
  entry.finalState = reason.state;
  entry.terminalReason = reason;
  entry.verdictSource = 'completion_log';
  if (alreadyDone) {
    entry.commit = null;
    entry.shortCommit = null;
    entry.retryable = false;
    entry.authoritativeNoChange = true;
  }
  return true;
}

// Per-entry core (#3523): attach the persisted terminal_reason and, when SHIPPED,
// promote a still-partial DB row to completed. Returns true ONLY when it actually
// re-stamped a row (an observable state CHANGE), false otherwise. The boolean is
// what lets callers count rows-touched and — critically — STOP re-stamping rows
// that are already completed (the whole-queue re-stamp storm: every projection
// pass called setRowStatusFn on every SHIPPED entry, firing a queue:changed/
// suppressed-emit per already-completed row).
function _enrichOneEntryWithTerminalReason(entry, getTerminalReasonFn, setRowStatusFn, getRowStatusFn) {
  if (entry.queueRowId == null) return false;
  let reason = null;
  try { reason = getTerminalReasonFn(entry.queueRowId); } catch { return false; }
  if (!reason?.state) return false;
  if (applyCompletionLogAuthorityToProjectionEntry(entry, reason)) return false;
  // #4676 — a persisted SHIPPED verdict from the runner's terminal-reason resolver
  // IS the "work shipped" evidence (it only writes SHIPPED for a reachable commit).
  // Feed it as hasImplementationCommit so the shared resolver returns a CONSISTENT
  // completed / finalState=SHIPPED / terminalReason=SHIPPED triple. Previously this
  // promoted entry.status to 'completed' off the SHIPPED reason but left the resolver's
  // finalState='FAILED' in place — the self-contradictory card that surfaced for
  // #4658/#4643/#4644/#4666 (status=completed, finalState=FAILED, terminalReason=SHIPPED).
  const reasonIsShipped = String(reason.state || '').toUpperCase() === 'SHIPPED';
  const normalized = resolveQueueFinalizationEvidence({
    row: entry,
    status: entry.status,
    terminalReason: reason,
    commit: entry.commit || null,
    commitRecord: { shortHash: entry.shortCommit || null, message: entry.description || '' },
    expectedOutcome: entry.expectedOutcome || 'commit',
    hasImplementationCommit: entry.hasImplementationCommit === true || reasonIsShipped,
    evidenceSource: 'projection-cache-terminal-reason',
    source: 'projection-cache',
  });
  entry.status = normalized.status || entry.status;
  entry.finalState = normalized.finalState || entry.finalState || null;
  entry.terminalReason = normalized.terminalReason;
  if (normalized.originalTerminalReason) entry.originalTerminalReason = normalized.originalTerminalReason;
  if (normalized.repaired) {
    entry.finalizationRepair = {
      source: normalized.repairSource,
      originalTerminalReason: normalized.originalTerminalReason,
    };
  }
  // Gate on the RESOLVED finalState, not the raw reason: the resolver is the single
  // authority, and it only yields SHIPPED when the verdict is truly a ship.
  if (normalized.finalState !== 'SHIPPED') return false;
  // PROMOTE (#3424): a SHIPPED terminal_reason whose DB ROW is still 'partial'
  // must flip the row to 'completed'. Gate on the DB ROW status read live, NOT
  // entry.status — the git-derived entry is already 'completed', so the prior
  // `entry.status !== 'completed'` guard never fired and the row stayed partial
  // forever (e.g. Orbit #3417 q6173: cache completed/SHIPPED while queue.db partial).
  entry.status = 'completed';
  let _rowStatus;
  try { _rowStatus = typeof getRowStatusFn === 'function' ? getRowStatusFn(entry.queueRowId) : undefined; }
  catch { _rowStatus = undefined; }
  // Reader wired → promote only a still-partial row (the row's state is actually
  // changing). No reader (older call site) → preserve the prior promote-on-SHIPPED
  // behavior. #3523: ALWAYS wire the reader on the async incremental paths so an
  // already-completed row is NOT re-stamped — that was the storm.
  const _shouldPromote = _rowStatus === undefined ? true : _rowStatus === 'partial';
  if (_shouldPromote && typeof setRowStatusFn === 'function') {
    try { setRowStatusFn(entry.queueRowId); return true; } catch { /* best-effort */ }
  }
  return false;
}

// Sync: attach the persisted terminal_reason from the DB to each projection
// entry that has a queueRowId. Also promotes partial→completed when the state
// is SHIPPED (step 3: present the entry as completed and persist the status so
// it leaves the partial wall and stays gone). Called in the SYNC hot/lazy build
// path (getOrBuildProjection). Returns the count of rows actually re-stamped.
function _enrichEntriesWithTerminalReasons(entries, getTerminalReasonFn, setRowStatusFn, getRowStatusFn) {
  if (typeof getTerminalReasonFn !== 'function') return 0;
  let stamped = 0;
  for (const entry of entries) {
    if (_enrichOneEntryWithTerminalReason(entry, getTerminalReasonFn, setRowStatusFn, getRowStatusFn)) stamped++;
  }
  return stamped;
}

// Async, chunked (#3523): same enrichment as above but yields to the event loop
// between batches (and whenever a slice exceeds the time budget) so the
// synchronous slice never blocks the loop for more than ~budgetMs. Used by the
// async incremental path, which can touch the whole active queue. Returns the
// count of rows actually re-stamped.
async function _enrichEntriesWithTerminalReasonsChunked(entries, getTerminalReasonFn, setRowStatusFn, getRowStatusFn, { batchSize = 100, budgetMs = 400 } = {}) {
  if (typeof getTerminalReasonFn !== 'function') return 0;
  let stamped = 0;
  let processed = 0;
  let sliceStart = Date.now();
  for (const entry of entries) {
    if (_enrichOneEntryWithTerminalReason(entry, getTerminalReasonFn, setRowStatusFn, getRowStatusFn)) stamped++;
    processed++;
    if (processed % batchSize === 0 || (Date.now() - sliceStart) >= budgetMs) {
      await new Promise((r) => setImmediate(r)); // yield: keep each sync slice small
      sliceStart = Date.now();
    }
  }
  return stamped;
}

// Async: for partial entries whose terminal_reason is NULL in the DB, call the
// injected resolver once, persist the result, and promote if SHIPPED. Only
// runs on the async incremental path (updateProjectionCacheIncremental). Rows
// that went through the no-commit park path have no verdict yet — this fills it.
// #freeze-fix — remembers null-partial entries already resolved to NO verdict for a
// given (queueRowId, commit-state). A null-partial (a `partial` row with no persisted
// terminal reason) that resolves to no-state cannot newly resolve until a commit gets
// attributed to it — yet the old code re-resolved every such entry on EVERY head-change,
// and even one qualifying entry forces the full shared git/FS context rebuild
// (rev-list HEAD + 1000-commit fetch + per-entry result-file reads + git status). On the
// project that is actively committing this was the dominant per-rebuild cost (~2-3s for
// imagestudio, ~30s for a 900-entry project). This bounded process-level memo lets the
// backfill skip an already-attempted null-partial until its commit-state changes; when a
// real ship lands, entry.commit flips → new key → re-resolve → promote (the #3424 heal is
// preserved). Cleared on restart, so a booted process re-attempts each once (harmless).
const _nullPartialAttempted = new Map();
const _NULL_PARTIAL_ATTEMPTED_MAX = 5000;
function _rememberNullPartialAttempt(key) {
  if (!key) return;
  if (_nullPartialAttempted.size >= _NULL_PARTIAL_ATTEMPTED_MAX) {
    let drop = Math.ceil(_NULL_PARTIAL_ATTEMPTED_MAX * 0.1);
    for (const k of _nullPartialAttempted.keys()) { _nullPartialAttempted.delete(k); if (--drop <= 0) break; }
  }
  _nullPartialAttempted.set(key, Date.now());
}

async function _backfillNullTerminalReasons(entries, resolveTerminalReasonFn, setTerminalReasonFn, setRowStatusFn, getRowStatusFn, prepareSharedResolveContextFn = null, setReportSummaryFn = null) {
  if (typeof resolveTerminalReasonFn !== 'function') return;
  // ── Phase 1 — select the qualifying entries (pure, in-memory) ─────────────
  // Case (a) null-partial: a partial row with NO persisted reason yet (rows that
  //   went through the no-commit park path have no verdict).
  // Case (b) stale-negative (#3424 git-over-scrape re-judge): a persisted FAILED /
  //   WORK_NOT_COMMITTED verdict on an entry the projection now attributes a real
  //   commit to. The negative verdict was frozen at finalize (~16s after the
  //   completion signal), before the commit landed minutes later. The attributed
  //   commit IS the "projection holds a commit newer than the row's completed_at"
  //   signal (the projection only attributes substantive, non-chore commits). The
  //   injected resolver re-judges against current git and is authoritative — for a
  //   genuinely-failed row with no real ship it re-derives FAILED, so last-write-wins
  //   is idempotent-safe.
  const qualifying = [];
  for (const entry of entries) {
    if (entry.queueRowId == null) continue;
    const _persisted = entry.terminalReason;
    const _persistedState = _persisted?.state || null;
    const _isNullPartial = entry.status === 'partial' && !_persisted;
    const _hasAttributedCommit = !!(entry.commit && /^[0-9a-f]{7,40}$/i.test(String(entry.commit).trim()));
    const _isStaleNegative = _hasAttributedCommit &&
      (_persistedState === 'FAILED' || _persistedState === 'WORK_NOT_COMMITTED');
    if (!_isNullPartial && !_isStaleNegative) continue;
    // #4699 — skip re-resolving a stale-negative whose attributed commit is UNCHANGED
    // since it was last resolved. Re-resolving a genuinely-failed row reproduces the
    // same negative verdict, so it never leaves the qualifying set. The `resolvedForCommit`
    // marker is stamped below onto the persisted terminalReason and round-trips through
    // the DB terminal_reason column. The #3424 heal is PRESERVED: a NEW commit attributed
    // to the row (resolvedForCommit absent or different from entry.commit) still falls
    // through to re-resolve — that is the case that legitimately flips FAILED /
    // WORK_NOT_COMMITTED → SHIPPED once the commit lands. Null-partials never enter
    // this branch (they have no persisted reason, so _isStaleNegative is false).
    if (_isStaleNegative) {
      const _resolvedForCommit = _persisted?.resolvedForCommit
        ? String(_persisted.resolvedForCommit).trim() : null;
      if (_resolvedForCommit && _resolvedForCommit === String(entry.commit).trim()) continue;
    }
    // #freeze-fix — skip a null-partial we already attempted for its current commit-state.
    // It can only newly resolve when a commit is attributed to it (entry.commit changes) or
    // the row itself changes; re-running it on unrelated head-moves just rebuilds the shared
    // git/FS context for nothing. Stale-negatives are unaffected (they keep the #4699 guard).
    const _npKey = _isNullPartial
      ? `${entry.queueRowId}::${entry.commit ? String(entry.commit).trim() : 'none'}`
      : null;
    if (_npKey && _nullPartialAttempted.has(_npKey)) continue;
    qualifying.push({ entry, isStaleNegative: _isStaleNegative, npKey: _npKey });
  }
  if (!qualifying.length) return;

  // ── Phase 2 — SHARED async git/FS collection, ONCE per rebuild (#4726) ────
  // The per-entry resolver used to spawn git (log -n1000, status --porcelain) and
  // read the completion log / run-window result files SYNCHRONOUSLY per entry,
  // blocking the event loop 40–80s per rebuild. When a shared-context preparer is
  // wired, gather every distinct input the resolver needs ONCE here (async), then
  // the per-entry loop below consumes ONLY that in-memory snapshot — no per-entry
  // git PROCESS SPAWN (sync OR async) and no per-entry sync FS. If the shared
  // context cannot be built (e.g. `git rev-list HEAD` failed → no reachability set),
  // skip this pass rather than fall back to per-entry git spawns; the next rebuild
  // retries. When NO preparer is wired (legacy/tests), the per-entry resolver runs
  // exactly as before.
  let sharedCtx = null;
  if (typeof prepareSharedResolveContextFn === 'function') {
    try { sharedCtx = await prepareSharedResolveContextFn(qualifying.map((q) => q.entry)); }
    catch { sharedCtx = null; }
    if (!sharedCtx) return;
  }

  // ── Phase 3 — per-entry resolve, in-memory/shared data only ───────────────
  let _scanned = 0; // #3523: yield periodically so a large qualifying set can never
                    // build into a long synchronous slice.
  for (const { entry, isStaleNegative: _isStaleNegative, npKey: _npKey } of qualifying) {
    if ((++_scanned % 200) === 0) await new Promise((r) => setImmediate(r));
    // #5055 — carry the captured run-result agentSummary (gathered ONCE in the
    // shared context) onto the entry so a real run summary can outrank the
    // commit-subject/title fallback in resolveCompletionSummary. Placeholder /
    // title-equivalence filtering is applied at resolve time via realCompletionNote,
    // so the raw value is safe to attach here.
    const _agentSummary = sharedCtx?.agentSummaryByRowId?.get?.(entry.queueRowId);
    if (_agentSummary && !entry.agentSummary) entry.agentSummary = _agentSummary;
    let reason = null;
    try { reason = await resolveTerminalReasonFn(entry, sharedCtx); } catch { continue; }
    // #freeze-fix — record that this null-partial was resolved for its current commit-state,
    // whether or not it yielded a verdict. A no-state result now skips re-resolution next
    // rebuild (until entry.commit changes); a real verdict promotes the row and it stops
    // qualifying anyway. Only stamped after a completed attempt (a thrown resolver retries).
    if (_npKey) _rememberNullPartialAttempt(_npKey);
    if (!reason?.state) continue;
    if (applyCompletionLogAuthorityToProjectionEntry(entry, reason)) {
      if (typeof setTerminalReasonFn === 'function') {
        try { setTerminalReasonFn(entry.queueRowId, reason); } catch { /* best-effort */ }
      }
      continue;
    }
    // #4676 — same SHIPPED-as-evidence rule as the sync enrich path, so a re-resolved
    // SHIPPED verdict promotes to a consistent completed/finalState=SHIPPED triple.
    const reasonIsShipped = String(reason.state || '').toUpperCase() === 'SHIPPED';
    const normalized = resolveQueueFinalizationEvidence({
      row: entry,
      status: entry.status,
      terminalReason: reason,
      commit: entry.commit || null,
      commitRecord: { shortHash: entry.shortCommit || null, message: entry.description || '' },
      expectedOutcome: entry.expectedOutcome || 'commit',
      hasImplementationCommit: entry.hasImplementationCommit === true || reasonIsShipped,
      evidenceSource: 'projection-cache-backfill',
      source: 'projection-cache-backfill',
    });
    entry.status = normalized.status || entry.status;
    entry.finalState = normalized.finalState || entry.finalState || null;
    entry.terminalReason = normalized.terminalReason;
    if (normalized.originalTerminalReason) entry.originalTerminalReason = normalized.originalTerminalReason;
    if (normalized.repaired) {
      entry.finalizationRepair = {
        source: normalized.repairSource,
        originalTerminalReason: normalized.originalTerminalReason,
      };
    }
    // #4699 — stamp the attributed commit we just resolved against so the NEXT rebuild
    // can short-circuit an unchanged stale-negative (guard above). Only meaningful for a
    // stale-negative (an attributed hex commit exists); a genuinely-failed re-resolve keeps
    // its FAILED/WORK_NOT_COMMITTED object identity through normalize/reconcile, so this
    // nested marker survives the DB terminal_reason JSON round-trip and reappears on
    // entry.terminalReason next build. Harmless on the SHIPPED-flip path (that entry stops
    // qualifying as a stale-negative anyway).
    if (_isStaleNegative && entry.terminalReason && typeof entry.terminalReason === 'object') {
      entry.terminalReason.resolvedForCommit = String(entry.commit).trim();
      entry.terminalReason.resolvedAt = new Date().toISOString();
    }
    if (typeof setTerminalReasonFn === 'function') {
      try { setTerminalReasonFn(entry.queueRowId, entry.terminalReason); } catch { /* best-effort */ } // last-write-wins
    }
    // PROMOTE: SHIPPED → completed (flip a still-partial/failed DB row).
    if (normalized.finalState === 'SHIPPED') {
      entry.status = 'completed';
      let _rowStatus;
      try { _rowStatus = typeof getRowStatusFn === 'function' ? getRowStatusFn(entry.queueRowId) : undefined; }
      catch { _rowStatus = undefined; }
      if ((_rowStatus === undefined || _rowStatus === 'partial' || _rowStatus === 'failed') &&
          typeof setRowStatusFn === 'function') {
        try { setRowStatusFn(entry.queueRowId); } catch { /* best-effort */ }
      }
      // #5055 — persist-forward on the backfill-promote path: a null-partial that
      // the projection just re-resolved to SHIPPED is another "finalize" moment.
      // If its run-result agentSummary is real (post-filter) and report_summary is
      // still empty, write it so all consumers get it — not only the standalone
      // backfill script. Additive: setReportSummaryFn never overwrites.
      if (_agentSummary && typeof setReportSummaryFn === 'function') {
        const _realSummary = realCompletionNote(_agentSummary, { title: entry.description || null });
        if (_realSummary) { try { setReportSummaryFn(entry.queueRowId, _realSummary); } catch { /* best-effort */ } }
      }
    }
  }
}

export function projectionCacheDir(baseDir = orbitDir) {
  return join(baseDir, CACHE_SUBDIR);
}

export function projectionCachePath(slug, baseDir = orbitDir) {
  return join(projectionCacheDir(baseDir), `${slug}.json`);
}

/** Current HEAD from the worker-backed git fact cache. Never spawns sync git. */
export function gitHead(projectPath) {
  return getCachedGitFact(projectPath, 'head') || null;
}

// mtime-gated in-memory parse cache. readProjectionCache used to readFileSync +
// JSON.parse a per-project (often multi-MB) cache file on EVERY /queue/all poll ×22
// projects — a large recurring chunk of the ~800ms "dedupeSort" event-loop block. The
// file is rewritten only via atomicWriteJson (rename → mtime changes), so a cheap
// statSync tells us when the parse is stale; otherwise we hand back the already-parsed
// payload. Callers treat the result as read-only (existing getOrBuildProjection already
// returns the shared cached ref), so sharing the reference is safe.
const _parseCache = new Map(); // path → { mtimeMs, payload }
// A cache miss or structural rebuild can be requested concurrently by the
// dashboard, MCP, and queue surfaces.  They all want the same immutable
// projection snapshot, so one project may have only one full history build at a
// time.  Without this registry every poll launched its own `git log -n800`.
const _fullBuildInFlight = new Map(); // cache path → Promise<payload>

/** Read and validate the cache. Returns the payload object or null. */
export function readProjectionCache(slug, baseDir = orbitDir) {
  const path = projectionCachePath(slug, baseDir);
  const pending = _parseCache.get(path);
  if (pending && pending.mtimeMs == null) return pending.payload;
  try {
    const mtimeMs = statSync(path).mtimeMs;
    const hit = _parseCache.get(path);
    if (hit && hit.mtimeMs === mtimeMs) return hit.payload;
    const j = JSON.parse(readFileSync(path, 'utf8'));
    if (j && j.schema === CACHE_SCHEMA && Array.isArray(j.entries)) {
      _parseCache.set(path, { mtimeMs, payload: j });
      return j;
    }
  } catch { /* missing or corrupt → null */ }
  return null;
}

/** Async worker-backed cache read for rebuild paths that can await an I/O boundary. */
export async function readProjectionCacheAsync(slug, baseDir = orbitDir) {
  const path = projectionCachePath(slug, baseDir);
  const pending = _parseCache.get(path);
  if (pending && pending.mtimeMs == null) return pending.payload;
  try {
    const mtimeMs = statSync(path).mtimeMs;
    const hit = _parseCache.get(path);
    if (hit && hit.mtimeMs === mtimeMs) return hit.payload;
    const result = await readProjectionCacheJson(path);
    const j = result.payload;
    if (j && j.schema === CACHE_SCHEMA && Array.isArray(j.entries)) {
      _parseCache.set(path, { mtimeMs: result.mtimeMs ?? mtimeMs, payload: j });
      return j;
    }
  } catch { /* missing or corrupt → null */ }
  return null;
}

/** Cache-only projection reader for hot request paths. Never validates via git or rebuilds. */
export function readProjectionCacheOnly(slug, { baseDir = orbitDir, expectedHead = null } = {}) {
  const cached = readProjectionCache(slug, baseDir);
  if (!cached) return null;
  if (expectedHead && cached.head !== expectedHead) return null;
  // An empty array is a valid substantive window for a bookkeeping-only repo;
  // HEAD still provides freshness and DB-only projection entries remain usable.
  const commitsMissing = !Array.isArray(cached.commits);
  // "Commits but no entries" is a corruption signal ONLY for the full projection,
  // which derives entries from git and should therefore produce some. The v11
  // incremental path derives entries from THIS NODE's queue.db while commits still
  // come from git, so on a multi-node setup a node that did not run the work
  // legitimately has hundreds of commits and zero rows. Rejecting that shape as
  // corrupt returns null, the caller falls to the bounded provisional fast path, and
  // the Completions view is pinned to "Resolving…" permanently — not for a moment
  // after restart, but for as long as the work lives on another machine.
  // Observed: blc.json at count=0 / commits=500 / source=queue.db.
  const incrementalFromQueueDb = String(cached.incrementalProjection?.source || '').startsWith('queue.db');
  const suspiciousEmpty = !incrementalFromQueueDb
    && Array.isArray(cached.commits) && cached.commits.length > 0
    && (!Array.isArray(cached.entries) || cached.entries.length === 0);
  if (!cached.head || commitsMissing || suspiciousEmpty) return null;
  return cached;
}

/**
 * Read the projection used by completion surfaces. A paused project keeps an
 * existing cache frozen, but a missing cache is bootstrapped once so pausing a
 * queue cannot permanently hide that project's completion history.
 */
export async function getProjectionForReadAsync(slug, opts = {}) {
  const { pauseRebuild = false, baseDir = orbitDir } = opts;
  if (pauseRebuild) {
    const cached = readProjectionCacheOnly(slug, { baseDir });
    if (cached) return cached;
  }
  return getOrBuildProjectionAsync(slug, opts);
}

/** Atomic JSON write: temp file + rename, so a reader never sees a partial file. */
async function atomicWriteJson(filePath, obj) {
  try {
    const result = await writeProjectionCacheJson(filePath, obj);
    if (result?.mtimeMs) _parseCache.set(filePath, { mtimeMs: result.mtimeMs, payload: obj });
    return result;
  } catch (err) {
    console.warn(`[projection-cache] worker write failed; cache will rebuild on next request (${err?.message || err})`);
    throw err;
  }
}

function atomicWriteJsonInBackground(filePath, obj) {
  // Publish the freshly-built result to in-process readers immediately. Disk is
  // only a restart cache; its best-effort write must never gate the rebuild.
  _parseCache.set(filePath, { mtimeMs: null, payload: obj });
  evictMapToSize(_parseCache, memoryPressureMaxEntries(64));
  if (obj?.slug && obj?.head) rememberProjectionRowFacts(obj.slug, obj.head, obj);
  // Freeze the top-level disk shape now: callers attach transient rebuildStats
  // immediately after scheduling, and queued writes may not post to the worker
  // until later.
  atomicWriteJson(filePath, { ...obj }).catch(() => {});
}

function completionLogContentKey(completionLogPath) {
  if (!completionLogPath) return 'none';
  try {
    const snapshot = readCompletionLog(completionLogPath);
    if (snapshot.existingFiles.length === 0) return 'missing';
    const { content } = snapshot;
    return `${content.length}:${createHash('sha1').update(content).digest('hex')}`;
  } catch {
    return 'missing';
  }
}

// The exact set of DB-row fields that can change a projection entry. Used by BOTH the
// aggregate state-key AND the per-row signature so they can never drift out of sync (a
// drift would let a per-row delta miss a real change and leave a stale entry).
function _projectionRowFields(row) {
  return {
    id: row?.id ?? null,
    prompt_number: row?.prompt_number ?? null,
    launch_attempt_id: row?.launch_attempt_id ?? null,
    launch_attempt_ids: row?.launch_attempt_ids ?? null,
    status: row?.status ?? null,
    model: row?.model ?? null,
    metadata: row?.metadata ?? null,
    report_summary: row?.report_summary ?? null,
    report_status: row?.report_status ?? null,
    implementation_completeness: row?.implementation_completeness ?? null,
    verification_status: row?.verification_status ?? null,
    missing_scope: row?.missing_scope ?? null,
    delivery_status: row?.delivery_status ?? null,
    content: row?.content ?? null,
    started_at: row?.started_at ?? null,
    completed_at: row?.completed_at ?? null,
    updated_at: row?.updated_at ?? null,
    expected_outcome: row?.expected_outcome ?? null,
    outcome_paths: row?.outcome_paths ?? null,
    error: row?.error ?? null,
    terminal_reason: row?.terminal_reason ?? null,
    reported_commit_hash: row?.reported_commit_hash ?? null,
    commit_verified_hash: row?.commit_verified_hash ?? null,
    has_verified_owned_task_commit: row?.has_verified_owned_task_commit ?? null,
    sandbox_session_id: row?.sandbox_session_id ?? null,
  };
}

function promptRowsStateKey(promptRows) {
  const hash = createHash('sha1');
  const rows = Array.isArray(promptRows) ? promptRows : [];
  hash.update(String(rows.length));
  for (const row of rows) {
    hash.update('\n');
    hash.update(JSON.stringify(_projectionRowFields(row)));
  }
  return hash.digest('hex');
}

// Single-row signature over the same fields as the aggregate state-key.
function _projectionRowSig(row) {
  return createHash('sha1').update(JSON.stringify(_projectionRowFields(row))).digest('hex');
}

// Above this many changed rows, a full rebuild is simpler and safer than a delta patch.
const SAME_HEAD_PATCH_MAX = 40;
// Reserved key: folds all rows that have no prompt number into one aggregate signature, so
// a change among them is still detected (and forces a safe full rebuild) without disabling
// the delta for every keyable row. Zero byte keeps it out of the real-number keyspace.
const _NUMBERLESS_SIG_KEY = ' numberless';

// Signatures keyed by normalized prompt number, over the same fields as the aggregate
// state-key. Robust to real-world data: COLLISIONS (several rows sharing a number) fold into
// one combined signature so a change to any of them is seen and re-patches all rows for that
// number; NUMBERLESS rows fold into the reserved aggregate key. Never all-or-nothing — a
// single odd row no longer disables the delta for a whole 5,000-entry project.
function _computeRowSignatures(promptRows, renumberMap) {
  const perNumber = {};                    // number -> [rowSig, ...] (collisions collect many)
  const numberlessHash = createHash('sha1');
  let numberlessCount = 0;
  for (const row of Array.isArray(promptRows) ? promptRows : []) {
    const number = normalizedProjectionNumber(row?.prompt_number, renumberMap);
    const sig = _projectionRowSig(row);
    if (!number) { numberlessCount++; numberlessHash.update(sig); continue; }
    (perNumber[number] = perNumber[number] || []).push(sig);
  }
  const sigs = {};
  for (const number of Object.keys(perNumber)) {
    const parts = perNumber[number];
    // Sort so the combined signature is order-independent (DB row order is not guaranteed).
    sigs[number] = parts.length === 1 ? parts[0] : createHash('sha1').update(parts.slice().sort().join('|')).digest('hex');
  }
  sigs[_NUMBERLESS_SIG_KEY] = numberlessCount ? `${numberlessCount}:${numberlessHash.digest('hex')}` : '';
  return { sigs, keyable: true };
}

// Diff current per-row signatures against a prior cache's signatures. Returns the set of
// changed (added / modified / removed) numbers, or null when a safe delta is not possible:
// no prior signatures (old cache), any change among numberless rows (can't map to one
// entry), zero changes, or more than SAME_HEAD_PATCH_MAX changes → caller full-rebuilds.
function _sameHeadChangedNumbers(prev, promptRows, renumberMap) {
  const prevSigs = prev?.rowSignatures;
  if (!prevSigs || typeof prevSigs !== 'object') return null;
  const { sigs } = _computeRowSignatures(promptRows, renumberMap);
  if (sigs[_NUMBERLESS_SIG_KEY] !== (prevSigs[_NUMBERLESS_SIG_KEY] || '')) return null;
  const changed = new Set();
  for (const key of Object.keys(sigs)) {
    if (key === _NUMBERLESS_SIG_KEY) continue;
    if (sigs[key] !== prevSigs[key]) changed.add(key); // added or modified
  }
  for (const key of Object.keys(prevSigs)) {
    if (key === _NUMBERLESS_SIG_KEY) continue;
    if (!Object.prototype.hasOwnProperty.call(sigs, key)) changed.add(key); // removed
  }
  if (changed.size === 0 || changed.size > SAME_HEAD_PATCH_MAX) return null;
  return { changed, sigs };
}

function normalizedProjectionNumber(value, renumberMap) {
  if (value == null || value === '') return null;
  const number = applyRenumber(String(value || '').replace(/^#/, '').toLowerCase(), renumberMap);
  return number ? String(number).toLowerCase() : null;
}

function projectionRunIndex(rows, renumberMap) {
  return indexRunIds(rows, row => normalizedProjectionNumber(row.authoritative_prompt_number ?? row.prompt_number, renumberMap));
}

function projectionNumberFromCommit(commit, renumberMap, runIndex) {
  const subjectNumber = normalizedProjectionNumber(parsePromptNumber(commit?.message), renumberMap);
  return resolveRunAttribution(commit?.runIds, runIndex, subjectNumber).number || null;
}

async function projectionBuildSlice(label, args) {
  // CPU work is isolated in completion-projection-worker. Do not leave a
  // main-thread heavy-op marker open while awaiting the worker.
  return buildProjectionOffThread(args);
}

async function mergeProjectionWithLogSpine(entries, completionLogPath) {
  if (!completionLogPath) return entries;
  return mergeCompletionLogProjectionOffThread(entries, completionLogPath);
}

function mergeProjectionEntries(prevEntries, patchEntries, impactedNumbers) {
  const impacted = new Set([...impactedNumbers].map((n) => String(n || '').toLowerCase()).filter(Boolean));
  const out = [];
  for (const entry of Array.isArray(prevEntries) ? prevEntries : []) {
    const number = entry?.number == null ? null : String(entry.number).toLowerCase();
    const base = entry?.collisionBaseNumber == null ? null : String(entry.collisionBaseNumber).toLowerCase();
    if ((number && impacted.has(number)) || (base && impacted.has(base))) continue;
    out.push(entry);
  }
  out.push(...(Array.isArray(patchEntries) ? patchEntries : []));
  out.sort((a, b) => {
    const bt = Date.parse(b?.date || b?.completedAt || b?.createdAt || '') || 0;
    const at = Date.parse(a?.date || a?.completedAt || a?.createdAt || '') || 0;
    if (bt !== at) return bt - at;
    return String(b?.number ?? '').localeCompare(String(a?.number ?? ''));
  });
  return out;
}

function projectionStateKey({ head, completionLogPath, promptRows }) {
  return [
    `head:${head || 'null'}`,
    `log:${completionLogContentKey(completionLogPath)}`,
    `db:${promptRowsStateKey(promptRows)}`,
  ].join('|');
}

function projectionStateKeyPart(stateKey, part) {
  const match = String(stateKey || '').match(new RegExp(`(?:^|\\|)${part}:([^|]*)`));
  return match ? match[1] : null;
}

function replaceProjectionLogStateKey(stateKey, completionLogPath) {
  if (!stateKey) return stateKey;
  return String(stateKey).replace(/(^|\|)log:[^|]*/, `$1log:${completionLogContentKey(completionLogPath)}`);
}

function projectionCacheRejectReason(cached, currentHead) {
  if (!cached) return 'cache-missing';
  if (currentHead && cached.head && cached.head !== currentHead) return 'head-change';
  if (!cached.head) return 'head-missing';
  const commitsMissing = !Array.isArray(cached.commits);
  if (commitsMissing) return 'commits-missing';
  const suspiciousEmpty = Array.isArray(cached.commits) && cached.commits.length > 0
    && (!Array.isArray(cached.entries) || cached.entries.length === 0);
  if (suspiciousEmpty) return 'suspicious-empty';
  return 'stateKey-mismatch';
}

export async function stampProjectionCacheLogState(slug, { completionLogPath, baseDir = orbitDir } = {}) {
  const payload = readProjectionCache(slug, baseDir);
  if (!payload?.projectionStateKey || !completionLogPath) return payload;
  const nextStateKey = replaceProjectionLogStateKey(payload.projectionStateKey, completionLogPath);
  if (nextStateKey === payload.projectionStateKey) return payload;
  const next = {
    ...payload,
    projectionStateKey: nextStateKey,
    duplicateTagStateKey: payload.duplicateTagStateKey
      ? replaceProjectionLogStateKey(payload.duplicateTagStateKey, completionLogPath)
      : nextStateKey,
  };
  atomicWriteJsonInBackground(projectionCachePath(slug, baseDir), next);
  return next;
}

export function normalizeProjectionRebuildFingerprint(value = {}) {
  const rowCount = Number(value?.rowCount);
  const head = String(value?.head || '').trim().toLowerCase();
  return {
    rowCount: Number.isSafeInteger(rowCount) && rowCount >= 0 ? rowCount : 0,
    maxUpdatedAt: String(value?.maxUpdatedAt || ''),
    head: /^[a-f0-9]{7,64}$/i.test(head) ? head : null,
  };
}

export function projectionRebuildFingerprintMatches(left, right) {
  const a = normalizeProjectionRebuildFingerprint(left);
  const b = normalizeProjectionRebuildFingerprint(right);
  // A failed HEAD read must fail open and rebuild. HEAD is the part that keeps a
  // post-commit projection refresh from being mistaken for an unchanged DB.
  return !!a.head && !!b.head
    && a.head === b.head
    && a.rowCount === b.rowCount
    && a.maxUpdatedAt === b.maxUpdatedAt;
}

export function stampProjectionCacheRebuildFingerprint(slug, { fingerprint, baseDir = orbitDir } = {}) {
  const payload = readProjectionCache(slug, baseDir);
  if (!payload) return null;
  const normalized = normalizeProjectionRebuildFingerprint(fingerprint);
  const next = { ...payload, rebuildFingerprint: normalized };
  atomicWriteJsonInBackground(projectionCachePath(slug, baseDir), next);
  return next;
}

/**
 * Rebuild the projection from scratch and persist it. Phase 2 uses the full
 * rebuild on manual refresh / lazy first build; Phase 3 adds the incremental
 * path (commits since cached HEAD) on triggers + startup.
 *
 * @param {string} slug
 * @param {object} opts
 * @param {string} opts.projectPath
 * @param {(slug:string)=>Array<object>} opts.getPromptRows  DB read (injected)
 * @param {number} [opts.limit=500]
 * @param {string} [opts.baseDir]  cache root (override for tests)
 * @returns {object} the persisted payload
 */
async function _buildProjectionCachePayloadAsync(slug, { projectPath, getPromptRows, displayName = null, suppressedRanges = null, renumberMap = null, foreignCommitHashes = null, limit = MAX_COMMITS, completionLogPath = null, getTerminalReasonFn = null, setRowStatusFn = null, getRowStatusFn = null } = {}) {
  const commits = (await fetchGitCommitsAsync(projectPath, { limit, label: `projection-full:${slug}` })).slice(0, MAX_COMMITS);
  const promptRows = typeof getPromptRows === 'function' ? (getPromptRows(slug) || []) : [];
  const head = await gitHeadAsync(projectPath);
  const stateKey = projectionStateKey({ head, completionLogPath, promptRows });
  let entries = await projectionBuildSlice(`projection-build:${slug}:full`, { commits, promptRows, slug, displayName, suppressedRanges, renumberMap, foreignCommitHashes });
  entries = await mergeProjectionWithLogSpine(entries, completionLogPath);
  _enrichEntriesWithTerminalReasons(entries, getTerminalReasonFn, setRowStatusFn, getRowStatusFn);
  const payload = {
    schema: CACHE_SCHEMA,
    slug,
    head,
    projectionStateKey: stateKey,
    duplicateTagStateKey: stateKey,
    builtAt: new Date().toISOString(),
    count: entries.length,
    commits,
    entries,
  };
  const _sigs = _computeRowSignatures(promptRows, renumberMap);
  if (_sigs.keyable) payload.rowSignatures = _sigs.sigs; // enables same-head delta on next update
  return payload;
}

/**
 * Full rebuild (manual-refresh / full path). Async because — when the resolver
 * fns are supplied — it ALSO runs the NULL / FAILED / WORK_NOT_COMMITTED re-resolve
 * (#3426) that the incremental path runs via _backfillNullTerminalReasons. Without
 * it a manual refresh only re-ATTACHED existing reasons, so a frozen negative
 * verdict whose tagged commit has since landed never healed on refresh (e.g.
 * #3372a tr NULL, #402a tr WORK_NOT_COMMITTED). With no resolver fns supplied it is
 * exactly the sync attach + persist.
 * @returns {Promise<object>} the persisted payload
 */
export async function regenerateProjectionCache(slug, opts = {}) {
  const { baseDir = orbitDir } = opts;
  const payload = await _buildProjectionCachePayloadAsync(slug, opts);
  atomicWriteJsonInBackground(projectionCachePath(slug, baseDir), payload);
  const { resolveTerminalReasonFn = null, setTerminalReasonFn = null, setRowStatusFn = null, getRowStatusFn = null, prepareSharedResolveContextFn = null, setReportSummaryFn = null } = opts;
  if (typeof resolveTerminalReasonFn === 'function') {
    await _backfillNullTerminalReasons(payload.entries, resolveTerminalReasonFn, setTerminalReasonFn, setRowStatusFn, getRowStatusFn, prepareSharedResolveContextFn, setReportSummaryFn);
    payload.count = payload.entries.length;
    payload.builtAt = new Date().toISOString();
    atomicWriteJsonInBackground(projectionCachePath(slug, baseDir), payload);
  }
  return payload;
}

/**
 * Read the cache, lazily building it once if absent. Validates cache freshness
 * by comparing the stored HEAD to the repo's current HEAD — rebuilds whenever
 * they differ or the cache is structurally suspect (null head, missing commit
 * array, or zero entries despite recorded commits). A matching HEAD is served from
 * disk with no git work (hot path).
 */
export function getOrBuildProjection(slug, { projectPath, getPromptRows, displayName = null, suppressedRanges = null, renumberMap = null, foreignCommitHashes = null, baseDir = orbitDir, completionLogPath = null, getTerminalReasonFn = null, setRowStatusFn = null, getRowStatusFn = null, preferCache = false } = {}) {
  return withHeavyOp(`projection-get-or-build:${slug}`, () => {
  const cached = readProjectionCache(slug, baseDir);
  // Hot badge-overlay path (/queue/all status overlay, ×22 projects every poll): when
  // a cache exists, trust it and SKIP the per-project `git rev-parse HEAD` validation.
  // That sync git spawn ×22-per-poll was the bulk of the recurring event-loop stall.
  // The cache is kept current by the incremental-update path on commit/queue events;
  // a few seconds of HEAD-staleness on a status badge that re-polls anyway is fine.
  if (cached && preferCache) return cached;
  if (cached) {
    const currentHead = _cachedGitHead(projectPath);
    if (currentHead) {
      // Repo has a real HEAD — validate cache before trusting it.
      const headMissing  = !cached.head;
      const headMismatch = cached.head !== currentHead;
      const commitsMissing = !Array.isArray(cached.commits);
      // Entries empty while commits recorded = parse failure / corrupt cache.
      const suspiciousEmpty = Array.isArray(cached.commits) && cached.commits.length > 0
        && (!Array.isArray(cached.entries) || cached.entries.length === 0);
      if (!headMissing && !headMismatch && !commitsMissing && !suspiciousEmpty) {
        return cached; // hot path: head matches, cache is valid
      }
      // else: fall through to rebuild
    } else {
      return cached; // git unreachable — serve stale rather than error
    }
  }
  // Sync readers are cache-only; async callers use getOrBuildProjectionAsync so a
  // cache miss never runs git log on the event-loop thread. A STALE cache is still
  // real data: when HEAD has merely moved (every [orbit-auto] completion-log chore
  // commit does this), serving an empty projection made orbit_get_completions report
  // "0 entries / nextNumber:1" — indistinguishable from an empty project, which sent
  // prompt numbering back to #1. Serve the stale payload instead and let the async
  // incremental path refresh it; this matches the git-unreachable branch above, which
  // already prefers stale over empty. Only a genuinely absent cache yields empty.
  if (cached) return cached;
  return { schema: CACHE_SCHEMA, slug, head: null, builtAt: null, count: 0, entries: [] };
  });
}

export async function getOrBuildProjectionAsync(slug, { projectPath, getPromptRows, displayName = null, suppressedRanges = null, renumberMap = null, foreignCommitHashes = null, baseDir = orbitDir, completionLogPath = null, getTerminalReasonFn = null, setRowStatusFn = null, getRowStatusFn = null, preferCache = false, logFn = null } = {}) {
  const cached = await readProjectionCacheAsync(slug, baseDir);
  if (cached && preferCache) return cached;
  let currentHead = null;
  if (cached) {
    currentHead = await gitHeadAsync(projectPath);
    if (currentHead) {
      const headMissing = !cached.head;
      const headMismatch = cached.head !== currentHead;
      const commitsMissing = !Array.isArray(cached.commits);
      const suspiciousEmpty = Array.isArray(cached.commits) && cached.commits.length > 0
        && (!Array.isArray(cached.entries) || cached.entries.length === 0);
      if (!headMissing && !headMismatch && !commitsMissing && !suspiciousEmpty) {
        rememberProjectionRowFacts(slug, currentHead, cached);
        return cached;
      }
    } else {
      return cached;
    }
  }
  try {
    if (typeof logFn === 'function') {
      logFn(`[completion-projection] ${slug}: rebuild triggered reason=${projectionCacheRejectReason(cached, currentHead)}`);
    }
    const buildKey = projectionCachePath(slug, baseDir);
    const existingBuild = _fullBuildInFlight.get(buildKey);
    if (existingBuild) return await existingBuild;
    const build = regenerateProjectionCache(slug, {
      projectPath,
      getPromptRows,
      displayName,
      suppressedRanges,
      renumberMap,
      foreignCommitHashes,
      baseDir,
      completionLogPath,
      getTerminalReasonFn,
      setRowStatusFn,
      getRowStatusFn,
    }).finally(() => {
      if (_fullBuildInFlight.get(buildKey) === build) _fullBuildInFlight.delete(buildKey);
    });
    _fullBuildInFlight.set(buildKey, build);
    return await build;
  } catch (err) {
    // A FAILED REBUILD IS NOT AN EMPTY PROJECT. Returning {entries: []} here is the
    // same blind-numbering bug as the sync path: the caller cannot tell "could not
    // build" from "nothing to show", so nextNumber computes to 1 and numbering restarts.
    // Stale real data beats a false empty.
    if (cached) return cached;
    // No cache to fall back on. Keep the shape so existing callers are unaffected, but
    // mark the payload UNAVAILABLE so absence is representable rather than forged.
    return {
      schema: CACHE_SCHEMA, slug, head: null, builtAt: null, count: 0, entries: [],
      unavailable: true,
      unavailableReason: String(err?.message || err),
    };
  }
}

// ---------------------------------------------------------------------------
// Incremental, non-blocking update (Phase 3 trigger/startup path)
// ---------------------------------------------------------------------------

/** Async HEAD lookup via the git worker pool (does not block the event loop). */
export async function gitHeadAsync(projectPath) {
  try {
    const result = await runGitInWorker(projectPath, ['rev-parse', 'HEAD'], {
      encoding: 'utf8', timeout: 8000, label: 'projection-head',
      ...(process.platform === 'win32' && { windowsHide: true }),
    });
    if (result?.status !== 0) return null;
    const head = String(result.stdout || '').trim() || null;
    if (head) _rememberHead(projectPath, head);
    return head;
  } catch {
    return null;
  }
}

/**
 * Read the projection's DB rows in bounded pages, yielding to the event loop
 * between pages. Replaces the single large synchronous SELECT that caused the
 * ~5.9s post-restart SQLite stall under agent-spawn contention.
 */
export async function readProjectionPromptRowsWindowed(slug, getPromptRowsPaged, pageSize) {
  if (typeof getPromptRowsPaged !== 'function') return [];
  const rows = [];
  let offset = 0;
  // Bound at the injected SELECT: the final page requests only the remaining
  // window, so SQLite never materializes the project's full prompt history.
  while (offset < PROJECTION_ROW_WINDOW) {
    let page = [];
    const queryLimit = Math.min(pageSize, PROJECTION_ROW_WINDOW - offset);
    try { page = getPromptRowsPaged(slug, queryLimit, offset) || []; } catch { page = []; }
    if (!page.length) break;
    rows.push(...page);
    offset += page.length;
    if (page.length < queryLimit) break;
    await new Promise((r) => setImmediate(r)); // yield between pages
  }
  return rows;
}

/**
 * Incrementally rebuild and persist the projection cache. Git is read async
 * (execFile) and only for commits NEWER than the cached HEAD; the DB join is
 * read in paged chunks. Both halves stay off the synchronous hot path so the
 * event-loop block stays small even under load. Falls back to a full (bounded)
 * scan when there is no usable prior cache.
 *
 * @param {string} slug
 * @param {object} opts
 * @param {string} opts.projectPath
 * @param {(slug:string,limit:number,offset:number)=>Array<object>} opts.getPromptRowsPaged
 * @param {number} [opts.pageSize=500]
 * @param {number} [opts.limit=500]  full-scan bound when no prior cache
 * @param {string} [opts.baseDir]
 * @returns {Promise<object>} the persisted payload
 */
const _incrementalInFlight = new Map(); // slug -> Promise<payload> currently rebuilding
const _incrementalPending = new Map();  // slug -> latest opts awaiting a trailing rebuild

/**
 * Live hot-fix (2026-07-09): serialize + coalesce incremental rebuilds per project.
 * Concurrent prompt finalizations (multiple agents shipping at once) each launched a
 * full same-head rebuild over thousands of entries; overlapping rebuilds contended for
 * CPU and turned a ~2s rebuild into 18-90s synchronous event-loop wedges. We now run at
 * most one rebuild per project at a time and collapse a burst into the in-flight run plus
 * a single trailing run that captures everything that arrived mid-flight, so the cache
 * still converges to fresh state without the pile-up. Mid-burst callers receive the
 * in-flight payload (at worst one finalization stale; the trailing run + next poll heal it).
 * Pairs with the same-head per-row delta below (see _sameHeadChangedNumbers): coalescing
 * bounds how OFTEN a rebuild runs; the delta bounds how MUCH each same-head rebuild does.
 */
export function updateProjectionCacheIncremental(slug, opts = {}) {
  const inFlight = _incrementalInFlight.get(slug);
  if (inFlight) {
    _incrementalPending.set(slug, opts);
    return inFlight;
  }
  const tracked = _updateProjectionCacheIncrementalImpl(slug, opts).finally(() => {
    _incrementalInFlight.delete(slug);
    if (_incrementalPending.has(slug)) {
      const nextOpts = _incrementalPending.get(slug);
      _incrementalPending.delete(slug);
      // Fire-and-forget trailing rebuild; it self-persists the cache. Swallow errors so
      // a failed trailing run never rejects an unrelated caller's promise chain.
      Promise.resolve().then(() => updateProjectionCacheIncremental(slug, nextOpts)).catch(() => {});
    }
  });
  _incrementalInFlight.set(slug, tracked);
  return tracked;
}

async function _updateProjectionCacheIncrementalImpl(slug, { projectPath, getPromptRowsPaged, displayName = null, suppressedRanges = null, renumberMap = null, foreignCommitHashes = null, pageSize = 500, limit = MAX_COMMITS, baseDir = orbitDir, completionLogPath = null, getTerminalReasonFn = null, setRowStatusFn = null, resolveTerminalReasonFn = null, setTerminalReasonFn = null, getRowStatusFn = null, prepareSharedResolveContextFn = null, setReportSummaryFn = null } = {}) {
  const prev = await readProjectionCacheAsync(slug, baseDir);
  const head = await gitHeadAsync(projectPath);
  const canIncrement = !!(prev && prev.head && Array.isArray(prev.commits));

  // If git is unchanged but the DB may have moved (status/notes), still re-join
  // the existing commit set with fresh DB rows — cheap, no git work.
  if (head && canIncrement && prev.head === head) {
    const promptRows = await readProjectionPromptRowsWindowed(slug, getPromptRowsPaged, pageSize);
    const stateKey = projectionStateKey({ head, completionLogPath, promptRows });
    if (prev.projectionStateKey === stateKey && Array.isArray(prev.entries)) {
      return {
        ...prev,
        rebuildStats: { path: 'state-unchanged', entries: prev.entries.length, rowsRestamped: 0 },
      };
    }
    const prevDbState = projectionStateKeyPart(prev.projectionStateKey, 'db');
    const nextDbState = projectionStateKeyPart(stateKey, 'db');
    if (prevDbState && nextDbState && prevDbState === nextDbState && Array.isArray(prev.entries)) {
      const entries = await mergeProjectionWithLogSpine(prev.entries, completionLogPath);
      const payload = { ...prev, projectionStateKey: stateKey, duplicateTagStateKey: stateKey, builtAt: new Date().toISOString(), count: entries.length, entries };
      atomicWriteJsonInBackground(projectionCachePath(slug, baseDir), payload);
      payload.rebuildStats = { path: 'log-state-only', entries: entries.length, rowsRestamped: 0 };
      return payload;
    }
    // db changed on same HEAD: try a per-row delta (patch only the changed prompt
    // numbers) before falling back to the full O(n) rebuild. This is what makes a
    // routine finalize cheap on a large project — patch ~1-3 entries, not ~5,500.
    // _sameHeadChangedNumbers returns null (→ full rebuild) for old caches, unkeyable
    // rows, or bulk changes, so the fallback preserves exact prior behavior.
    const delta = _sameHeadChangedNumbers(prev, promptRows, renumberMap);
    if (delta && !prev.entries?.some(entry => entry.number == null && entry.flags?.includes('projection-conflict'))) {
      const changed = delta.changed;
      const runIndex = projectionRunIndex(promptRows, renumberMap);
      const impactedCommits = (Array.isArray(prev.commits) ? prev.commits : []).filter((commit) => {
        const number = projectionNumberFromCommit(commit, renumberMap, runIndex);
        return number && changed.has(number);
      });
      const impactedRows = promptRows.filter((row) => {
        const number = normalizedProjectionNumber(row?.prompt_number, renumberMap);
        return number && changed.has(number);
      });
      const patchEntries = await projectionBuildSlice(`projection-build:${slug}:same-head-patch`, {
        commits: impactedCommits, promptRows: impactedRows, slug, displayName, suppressedRanges, renumberMap, foreignCommitHashes,
      });
      // Enrich only the freshly-built patch entries; prev.entries were already enriched
      // and, with HEAD unchanged, unchanged rows' terminal reasons cannot have moved.
      const stampedPatch = await _enrichEntriesWithTerminalReasonsChunked(patchEntries, getTerminalReasonFn, setRowStatusFn, getRowStatusFn);
      await _backfillNullTerminalReasons(patchEntries, resolveTerminalReasonFn, setTerminalReasonFn, setRowStatusFn, getRowStatusFn, prepareSharedResolveContextFn, setReportSummaryFn);
      let merged = mergeProjectionEntries(prev.entries, patchEntries, changed);
      merged = await mergeProjectionWithLogSpine(merged, completionLogPath);
      const payload = { ...prev, projectionStateKey: stateKey, duplicateTagStateKey: stateKey, builtAt: new Date().toISOString(), count: merged.length, entries: merged, rowSignatures: delta.sigs };
      atomicWriteJsonInBackground(projectionCachePath(slug, baseDir), payload);
      payload.rebuildStats = { path: 'same-head-patch', entries: merged.length, rowsRestamped: stampedPatch, patched: changed.size, workerBuildMs: patchEntries._workerStats?.workerMs || 0, mainThreadHandoffMs: patchEntries._workerStats?.handoffMs || 0 };
      return payload;
    }

    let entries = await projectionBuildSlice(`projection-build:${slug}:same-head`, { commits: prev.commits, promptRows, slug, displayName, suppressedRanges, renumberMap, foreignCommitHashes });
    entries = await mergeProjectionWithLogSpine(entries, completionLogPath);
    const stamped = await _enrichEntriesWithTerminalReasonsChunked(entries, getTerminalReasonFn, setRowStatusFn, getRowStatusFn);
    await _backfillNullTerminalReasons(entries, resolveTerminalReasonFn, setTerminalReasonFn, setRowStatusFn, getRowStatusFn, prepareSharedResolveContextFn, setReportSummaryFn);
    const payload = { ...prev, projectionStateKey: stateKey, duplicateTagStateKey: stateKey, builtAt: new Date().toISOString(), count: entries.length, entries };
    const _shSigs = _computeRowSignatures(promptRows, renumberMap);
    if (_shSigs.keyable) payload.rowSignatures = _shSigs.sigs; else delete payload.rowSignatures;
    atomicWriteJsonInBackground(projectionCachePath(slug, baseDir), payload);
    // #3523: instrumentation only — attached AFTER the write so it is never
    // persisted to the cache file. path=same-head means git did not move.
    payload.rebuildStats = { path: 'same-head', entries: entries.length, rowsRestamped: stamped, workerBuildMs: entries._workerStats?.workerMs || 0, mainThreadHandoffMs: entries._workerStats?.handoffMs || 0 };
    return payload;
  }

  const newCommits = canIncrement
    ? await fetchGitCommitsAsync(projectPath, { sinceRef: prev.head, limit, label: `projection-incremental:${slug}` })
    : await fetchGitCommitsAsync(projectPath, { limit, label: `projection-incremental-full:${slug}` });

  // #freeze-fix: a HEAD move composed ENTIRELY of bookkeeping commits (auto chore
  // / COMPLETION_LOG-only) cannot change any prompt's ship status, so the
  // rebuilt projection is identical to the cached one. Rebuilding it anyway —
  // buildProjection over thousands of entries — synchronously blocked the event
  // loop for 1.4–7.5s on every auto-commit (the constant rows_restamped=0 freeze
  // that made the server "degraded"). Skip the rebuild: advance the head pointer
  // and fold the new commits into the cached set so future increments resume from
  // here, but reuse the prior entries untouched. Real prompt commits (anything
  // not bookkeeping) still fall through to a full rebuild below.
  if (canIncrement && Array.isArray(prev.entries) && prev.entries.length
      && head && head !== prev.head && !newCommits.fetchFailed
      && newCommits.every((c) => isBookkeepingCommit(c))) {
    const mergedSkip = takeSubstantiveCommitWindow(prev.commits, MAX_COMMITS);
    const entries = await mergeProjectionWithLogSpine(prev.entries, completionLogPath);
    const payload = { ...prev, head: head || prev.head, builtAt: new Date().toISOString(), commits: mergedSkip, count: entries.length, entries };
    atomicWriteJsonInBackground(projectionCachePath(slug, baseDir), payload);
    payload.rebuildStats = { path: 'chore-skip', entries: prev.entries.length, rowsRestamped: 0 };
    return payload;
  }

  // Merge new (newest) + prior commits, dedup by hash, newest-first, bounded.
  const seen = new Set();
  const candidates = [];
  for (const c of [...newCommits, ...(canIncrement ? prev.commits : [])]) {
    if (!c || !c.hash || seen.has(c.hash)) continue;
    seen.add(c.hash);
    candidates.push(c);
  }
  const merged = takeSubstantiveCommitWindow(candidates, MAX_COMMITS);

  const promptRows = await readProjectionPromptRowsWindowed(slug, getPromptRowsPaged, pageSize);
  const stateKey = projectionStateKey({ head: head || (prev && prev.head) || null, completionLogPath, promptRows });
  if (prev?.projectionStateKey === stateKey && Array.isArray(prev.entries)) {
    return {
      ...prev,
      rebuildStats: { path: 'state-unchanged', entries: prev.entries.length, rowsRestamped: 0 },
    };
  }
  let entries;
  let buildWorkerStats = null;
  let path = canIncrement ? 'new-commits' : 'full';
  if (canIncrement && Array.isArray(prev.entries) && newCommits.length) {
    const runIndex = projectionRunIndex(promptRows, renumberMap);
    const impactedNumbers = new Set();
    let canPatch = true;
    for (const commit of newCommits) {
      if (isBookkeepingCommit(commit)) continue;
      const number = projectionNumberFromCommit(commit, renumberMap, runIndex);
      if (!number) {
        canPatch = false;
        break;
      }
      impactedNumbers.add(number);
    }
    if (canPatch && impactedNumbers.size > 0) {
      const impactedCommits = merged.filter((commit) => {
        const number = projectionNumberFromCommit(commit, renumberMap, runIndex);
        return number && impactedNumbers.has(number);
      });
      const impactedRows = promptRows.filter((row) => {
        const number = normalizedProjectionNumber(row?.prompt_number, renumberMap);
        return number && impactedNumbers.has(number);
      });
      const patchEntries = await projectionBuildSlice(`projection-build:${slug}:patch`, {
        commits: impactedCommits,
        promptRows: impactedRows,
        slug,
        displayName,
        suppressedRanges,
        renumberMap,
        foreignCommitHashes,
      });
      buildWorkerStats = patchEntries._workerStats || null;
      entries = mergeProjectionEntries(prev.entries, patchEntries, impactedNumbers);
      path = 'patch';
    }
  }
  if (!entries) {
    entries = await projectionBuildSlice(`projection-build:${slug}:${path}`, { commits: merged, promptRows, slug, displayName, suppressedRanges, renumberMap, foreignCommitHashes });
    buildWorkerStats = entries._workerStats || null;
  }
  entries = await mergeProjectionWithLogSpine(entries, completionLogPath);
  // #3523: wire getRowStatusFn here too (was omitted) so already-completed rows
  // are NOT re-stamped on every HEAD move — the whole-queue re-stamp storm. And
  // use the chunked enrich so the slice stays under the event-loop budget.
  const stamped = await _enrichEntriesWithTerminalReasonsChunked(entries, getTerminalReasonFn, setRowStatusFn, getRowStatusFn);
  await _backfillNullTerminalReasons(entries, resolveTerminalReasonFn, setTerminalReasonFn, setRowStatusFn, getRowStatusFn, prepareSharedResolveContextFn, setReportSummaryFn);
  const payload = {
    schema: CACHE_SCHEMA,
    slug,
    head: head || (prev && prev.head) || null,
    projectionStateKey: stateKey,
    duplicateTagStateKey: stateKey,
    builtAt: new Date().toISOString(),
    count: entries.length,
    commits: merged,
    entries,
  };
  const _sigs = _computeRowSignatures(promptRows, renumberMap);
  if (_sigs.keyable) payload.rowSignatures = _sigs.sigs; // enables same-head delta on next update
  atomicWriteJsonInBackground(projectionCachePath(slug, baseDir), payload);
  // #3523: instrumentation only — attached AFTER the write (not persisted).
  payload.rebuildStats = { path, entries: entries.length, rowsRestamped: stamped, workerBuildMs: buildWorkerStats?.workerMs || 0, mainThreadHandoffMs: buildWorkerStats?.handoffMs || 0 };
  return payload;
}
