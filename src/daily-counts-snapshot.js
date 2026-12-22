// In-memory daily-completion-count snapshot.
//
// The Daily Summary endpoint reads the same completion projection as the
// Completions surface. This module keeps the data the endpoint needs resident
// in memory so the request path performs zero filesystem work:
//
//   1. A cold build at startup reads every project's cache-only projection in
//      the background, never on the server-start critical path.
//   2. The snapshot stays live: every published projection re-syncs the affected
//      project, so newly registered completions appear.
//   3. An hourly reconcile re-reads all projections to correct any drift.
//   4. Heavy per-entry data is evicted past RETENTION_DAYS; only tiny per-day
//      integer counts are kept longer (for all-time / 30-day highs), so memory
//      is bounded and does not grow with traffic.
//
// The request path reads `getDailySummary()` which aggregates purely from memory.

import { log } from './logger.js';
import {
  aggregateDailySummaryData,
  parseCompletionEntryTime,
  localDayKeyFromMs,
  uniqueDailySummaryEntries,
} from './routes/daily-summary.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// Heavy per-entry rows (used for sparkline/hourly/range/fail/milestones) are kept
// for this many days. The largest consumer is the 7d window plus its 7d "prev"
// comparison period (14 days); 35 days leaves comfortable margin.
const ENTRY_RETENTION_DAYS = 35;
// Per-day integer counts (used only for all-time / 30d / 7d highs) are cheap —
// one integer per calendar day — so they are retained much longer to keep the
// all-time high accurate without unbounded growth.
const COUNT_RETENTION_DAYS = 400;

const RECONCILE_INTERVAL_MS = 60 * 60 * 1000; // hourly drift reconcile
const EVENT_DEBOUNCE_MS = 1200;               // coalesce bursts of completion events
const RETRY_BASE_MS = 2000;
const MAX_RETRIES = 4;
const BUILD_RETRY_BASE_MS = 2000;
const BUILD_RETRY_MAX_MS = 30 * 1000;

// Lean projection of a completion entry — only the fields the daily-summary
// aggregator actually reads. Keeps per-entry memory tiny.
function toLeanEntry(e) {
  return {
    date: e?.date ?? null,
    timestamp: e?.timestamp ?? null,
    completedAt: e?.completedAt ?? e?.completed_at ?? null,
    updatedAt: e?.updatedAt ?? e?.updated_at ?? null,
    createdAt: e?.createdAt ?? e?.created_at ?? null,
    status: e?.status ?? null,
    prompt_number: e?.prompt_number ?? null,
    number: e?.number ?? null,
    queueRowId: e?.queueRowId ?? null,
    id: e?.id ?? null,
    description: e?.description ?? null,
    completionRegistration: e?.completionRegistration === true,
    completionLogSpine: e?.completionLogSpine === true,
    // Local/Fleet scoping (Prompt #7208a) needs to know which machine an entry
    // ran on even from the lean in-memory cache.
    sourceNode: e?.sourceNode ?? null,
    ranOnAnotherNode: e?.ranOnAnotherNode === true,
  };
}

export function createDailyCountsSnapshot({ config, getCompletionProjectionEntries, now = Date.now }) {
  if (!config) throw new Error('daily-counts-snapshot requires config');
  if (typeof getCompletionProjectionEntries !== 'function') {
    throw new Error('daily-counts-snapshot requires getCompletionProjectionEntries');
  }

  // slug -> lean entry[] (retained ENTRY_RETENTION_DAYS)
  const entriesBySlug = new Map();
  // slug -> Map<dateKey, count> (retained COUNT_RETENTION_DAYS)
  const countsBySlug = new Map();

  let ready = false;
  let failed = false;
  let stopped = false;
  let reconcileTimer = null;
  let _buildPromise = null;
  let buildFailureCount = 0;
  let lastBuildError = null;
  let nextBuildAttemptAt = 0;

  // Slugs whose completion events arrived before the cold build finished — applied
  // once the build completes.
  const pendingSlugs = new Set();
  // Per-slug debounce timers + in-flight guards so concurrent events for the same
  // project collapse into a single resync (no lost or double-counted updates).
  const debounceTimers = new Map();
  const inFlight = new Map();
  const dirtyWhileInFlight = new Set();
  const retryState = new Map();

  function cutoffMs(days, now) {
    // Local midnight, `days` ago — matches localDayKeyFromMs day boundaries.
    const d = new Date(now);
    const todayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return todayStart - (days - 1) * DAY_MS;
  }

  function pruneSlug(slug, now) {
    const entries = entriesBySlug.get(slug);
    if (entries && entries.length) {
      const entryCutoff = cutoffMs(ENTRY_RETENTION_DAYS, now);
      const kept = entries.filter((e) => {
        const t = parseCompletionEntryTime(e);
        return t != null && t >= entryCutoff;
      });
      entriesBySlug.set(slug, kept);
    }
    const counts = countsBySlug.get(slug);
    if (counts && counts.size) {
      const countCutoff = cutoffMs(COUNT_RETENTION_DAYS, now);
      for (const dateKey of [...counts.keys()]) {
        const ms = new Date(`${dateKey}T00:00:00`).getTime();
        if (Number.isNaN(ms) || ms < countCutoff) counts.delete(dateKey);
      }
    }
  }

  // Read one project's cache-only completion projection and rebuild its slice.
  async function resyncSlug(slug, now = Date.now()) {
    if (stopped) return;
    const proj = config.projects?.[slug];
    if (!proj) {
      entriesBySlug.delete(slug);
      countsBySlug.delete(slug);
      return;
    }
    let entries = [];
    try {
      entries = await getCompletionProjectionEntries(slug, config);
    } catch (err) {
      throw new Error(`resync ${slug} failed: ${err.message}`);
    }
    if (stopped) return;

    const counts = new Map();
    const lean = [];
    const entryCutoff = cutoffMs(ENTRY_RETENTION_DAYS, now);
    for (const { entry, entryTime: t } of uniqueDailySummaryEntries(entries, slug)) {
      const dayKey = localDayKeyFromMs(t);
      counts.set(dayKey, (counts.get(dayKey) || 0) + 1);
      if (t >= entryCutoff) lean.push(toLeanEntry(entry));
    }
    entriesBySlug.set(slug, lean);
    countsBySlug.set(slug, counts);
    pruneSlug(slug, now);
  }

  function scheduleResync(slug) {
    if (debounceTimers.has(slug)) return;
    const timer = setTimeout(() => {
      debounceTimers.delete(slug);
      runResync(slug);
    }, EVENT_DEBOUNCE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    debounceTimers.set(slug, timer);
  }

  async function runResync(slug) {
    if (stopped) return;
    if (inFlight.has(slug)) {
      // An event arrived mid-resync; remember to run again afterwards.
      dirtyWhileInFlight.add(slug);
      return;
    }
    const p = (async () => {
      try {
        await resyncSlug(slug);
        retryState.delete(slug);
      } catch (err) {
        const attempt = (retryState.get(slug) || 0) + 1;
        log(`[daily-counts] ${err.message} (attempt ${attempt})`);
        if (attempt <= MAX_RETRIES) {
          retryState.set(slug, attempt);
          const delay = RETRY_BASE_MS * attempt;
          const t = setTimeout(() => scheduleResync(slug), delay);
          if (typeof t.unref === 'function') t.unref();
        } else {
          retryState.delete(slug);
          log(`[daily-counts] giving up on ${slug} after ${MAX_RETRIES} retries`);
        }
      }
    })().finally(() => {
      inFlight.delete(slug);
      if (dirtyWhileInFlight.delete(slug)) scheduleResync(slug);
    });
    inFlight.set(slug, p);
    return p;
  }

  // ---- Public API ------------------------------------------------------------

  // Cold build: attempt every project once. Any missed project keeps the whole
  // snapshot non-authoritative and moves the lifecycle into retryable failure.
  async function buildSnapshotFromProjection(slugs) {
    if (stopped) return;
    const buildNow = now();
    const list = Array.isArray(slugs) && slugs.length
      ? slugs
      : Object.keys(config.projects || {});
    const errors = [];
    for (const slug of list) {
      if (stopped) return;
      try {
        await resyncSlug(slug, buildNow);
      } catch (err) {
        log(`[daily-counts] cold build skipped ${slug}: ${err.message}`);
        errors.push(err);
      }
      // Yield between projects so the build never blocks the event loop.
      await new Promise((r) => setImmediate(r));
    }
    if (stopped) return;
    if (errors.length) {
      throw new AggregateError(errors, `daily-counts build failed for ${errors.length} project(s)`);
    }
    ready = true;
    failed = false;
    buildFailureCount = 0;
    lastBuildError = null;
    nextBuildAttemptAt = 0;
    log(`[daily-counts] snapshot built for ${list.length} projects`);
    // Apply any completion events that arrived during the build.
    const drained = [...pendingSlugs];
    pendingSlugs.clear();
    for (const slug of drained) scheduleResync(slug);
  }

  // Called whenever a project's projection may have changed. Buffers until the
  // cold build is ready, then debounces bursty invalidations.
  function queueEvent(slug) {
    if (!slug) return;
    if (!ready) {
      pendingSlugs.add(slug);
      return;
    }
    scheduleResync(slug);
  }

  // Alias kept for the "increment on completion" naming in the spec. Re-deriving
  // the affected project from its projection is race-safe and drift-free, which
  // a blind +1 is not (completion events also fire on edits/dedupe/retries).
  function incrementToday(slug) {
    queueEvent(slug);
  }

  // Hourly drift reconcile — re-read every cache-only projection.
  async function reconcile() {
    if (stopped) return;
    const now = Date.now();
    for (const slug of Object.keys(config.projects || {})) {
      try {
        await resyncSlug(slug, now);
      } catch (err) {
        log(`[daily-counts] reconcile skipped ${slug}: ${err.message}`);
      }
      await new Promise((r) => setImmediate(r));
    }
  }

  function isSnapshotReady() {
    return ready;
  }

  // True when the cold build failed outright — the endpoint can report the
  // projection as temporarily unavailable rather than serving empty data.
  function hasFailed() {
    return failed;
  }

  function getBuildState() {
    if (stopped) return { state: 'stopped', inFlight: false, lastError: lastBuildError, nextAttemptAt: null };
    if (ready) return { state: 'ready', inFlight: false, lastError: null, nextAttemptAt: null };
    if (_buildPromise) return { state: 'building', inFlight: true, lastError: lastBuildError, nextAttemptAt: null };
    if (failed) {
      return {
        state: 'retryable-failure',
        inFlight: false,
        lastError: lastBuildError,
        nextAttemptAt: nextBuildAttemptAt,
      };
    }
    return { state: 'cold', inFlight: false, lastError: null, nextAttemptAt: null };
  }

  // The only entry point for a cold build. Assign the shared promise before
  // returning so simultaneous callers can never start duplicate builds.
  function beginBuildIfNeeded() {
    if (stopped || ready) return null;
    if (_buildPromise) return _buildPromise;
    if (failed && now() < nextBuildAttemptAt) return null;

    _buildPromise = buildSnapshotFromProjection().catch((err) => {
      if (!stopped) {
        ready = false;
        failed = true;
        buildFailureCount++;
        lastBuildError = {
          message: err?.message || String(err),
          at: now(),
        };
        const delay = Math.min(BUILD_RETRY_MAX_MS, BUILD_RETRY_BASE_MS * (2 ** (buildFailureCount - 1)));
        nextBuildAttemptAt = now() + delay;
        log(`[daily-counts] build failed; retry available in ${delay}ms: ${lastBuildError.message}`);
      }
      throw err;
    }).finally(() => { _buildPromise = null; });
    return _buildPromise;
  }

  function ensureBuilding() {
    return beginBuildIfNeeded();
  }

  // Merge per-slug daily counts into one all-projects map for highs computation.
  function getGlobalDailyCounts() {
    const merged = new Map();
    for (const counts of countsBySlug.values()) {
      for (const [dateKey, n] of counts.entries()) {
        merged.set(dateKey, (merged.get(dateKey) || 0) + n);
      }
    }
    return merged;
  }

  // Aggregate the daily-summary payload entirely from memory — no file I/O.
  // `scope` is 'fleet' (default, every machine) or 'local' (this machine only,
  // via each entry's ranOnAnotherNode flag). The fleet-wide all-time/30d/7d
  // highs only apply to the fleet scope — local highs must come from the
  // scope-filtered daily counts aggregateDailySummaryData computes itself.
  async function getDailySummary(winKey = 'day', now = Date.now(), scope = 'fleet') {
    const memEntries = async (slug) => entriesBySlug.get(slug) || [];
    const normalizedScope = scope === 'local' ? 'local' : 'fleet';
    return aggregateDailySummaryData({
      config,
      getCompletionProjectionEntries: memEntries,
      winKey,
      now,
      scope: normalizedScope,
      precomputedDailyCounts: normalizedScope === 'fleet' ? getGlobalDailyCounts() : null,
    });
  }

  // Start the background build + reconcile loop. Non-blocking.
  function start() {
    const build = beginBuildIfNeeded();
    if (build) build.catch(() => {});
    if (stopped || reconcileTimer) return;
    reconcileTimer = setInterval(() => {
      reconcile().catch((err) => log(`[daily-counts] reconcile failed: ${err.message}`));
    }, RECONCILE_INTERVAL_MS);
    if (reconcileTimer && typeof reconcileTimer.unref === 'function') reconcileTimer.unref();
  }

  function stop() {
    stopped = true;
    if (reconcileTimer) { clearInterval(reconcileTimer); reconcileTimer = null; }
    for (const t of debounceTimers.values()) clearTimeout(t);
    debounceTimers.clear();
  }

  return {
    start,
    stop,
    buildSnapshotFromProjection,
    ensureBuilding,
    getBuildState,
    reconcile,
    queueEvent,
    incrementToday,
    isSnapshotReady,
    hasFailed,
    getGlobalDailyCounts,
    getDailySummary,
    refreshProject: resyncSlug,
    // exposed for tests
    _resyncSlug: resyncSlug,
    _entriesBySlug: entriesBySlug,
    _countsBySlug: countsBySlug,
  };
}
