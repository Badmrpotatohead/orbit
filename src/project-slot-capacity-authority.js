import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { loadProjectSlotCapacity } from './project-slot-capacity.js';

const DEFAULT_MAX_ENTRIES = 32;
const DEFAULT_MAX_AGE_MS = 5_000;
const DEFAULT_STALE_AGE_MS = 30_000;
const DEFAULT_MAX_PAYLOAD_BYTES = 512 * 1024;
const DEFAULT_DEADLINE_MS = 5_000;
const DEFAULT_FAILURE_BACKOFF_MS = 1_000;

function enabled(value, fallback = true) {
  if (value === false || value === '0' || value === 'false') return false;
  if (value === true || value === '1' || value === 'true') return true;
  return fallback;
}

function boundedInt(value, fallback, minimum = 1, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(parsed)));
}

// ---------------------------------------------------------------------------
// Revision reads (#7215a)
//
// #7220 made the four aggregate terms index-only. Index-only is not free: they
// are still COUNT/MAX range scans whose cost grows with a project's RETAINED
// HISTORY, and get() ran all four synchronously before it was allowed to look
// at the cache. Measured 2026-09-12 on a temporary 12,000-prompt /
// 6,000-lifecycle-row / 30-project database, statements prepared once and
// projects polled in rotation (the real access pattern):
//
//   prompts term         65 us     lifecycle term     976 us (non-covering)
//   pool term            15 us     launch-attempt term 128 us
//   whole revision read           2,253 us  <- paid on EVERY cache hit
//
// Two changes remove that from the cache-hit path.
//
// 1. A database change tick. data_version, schema_version and total_changes()
//    are three O(1) counters that between them observe every change to the
//    file: total_changes() counts this connection's row writes, data_version
//    moves when ANY other connection commits, and schema_version moves on any
//    DDL from either side. Measured 8.1 us for all three in one statement.
//    While the tick is unchanged the database is byte-identical, so a project's
//    aggregate revision provably cannot have moved and is reused verbatim. This
//    is not a TTL: an ownership change is a row write, a row write moves the
//    tick, and a moved tick forces the aggregates to run.
// 2. Prepared statements are cached per connection instead of recompiled on
//    every term (measured ~15 us of compile per read).
//
// The tick is read BEFORE the aggregates and memoized with that pre-read value,
// never the post-read value. A commit that lands from another connection while
// the four terms are running therefore leaves the memo pointing at the older
// tick, and the next read re-runs the aggregates. The failure direction is a
// redundant scan, never a missed mutation.
// ---------------------------------------------------------------------------

const DEFAULT_REVISION_RECONCILE_MS = 30_000;

// One statement, three O(1) counters. pragma_data_version()/pragma_schema_version()
// are the table-valued forms, which is what lets them share a SELECT with
// total_changes(); a bare `PRAGMA` statement cannot be composed.
const DATABASE_CHANGE_TICK_SQL = `
  SELECT (SELECT data_version FROM pragma_data_version()) AS data_version,
         (SELECT schema_version FROM pragma_schema_version()) AS schema_version,
         total_changes() AS total_changes
`;

// Per-connection state: compiled statements plus the per-project revision memo.
// Keyed weakly on the database handle so a reopened connection starts cold — a
// fresh handle has total_changes() back at zero and must never inherit another
// handle's tick.
const REVISION_CONNECTION_STATE = new WeakMap();

function connectionState(db) {
  if (!db || (typeof db !== 'object' && typeof db !== 'function')) return null;
  let state = REVISION_CONNECTION_STATE.get(db);
  if (!state) {
    state = { statements: new Map(), projects: new Map() };
    REVISION_CONNECTION_STATE.set(db, state);
  }
  return state;
}

function preparedStatement(db, sql) {
  const state = connectionState(db);
  if (state?.statements.has(sql)) return state.statements.get(sql);
  let statement = null;
  try {
    statement = typeof db?.prepare === 'function' ? db.prepare(sql) : null;
  } catch {
    statement = null;
  }
  if (state) state.statements.set(sql, statement);
  return statement;
}

/**
 * An O(1) observation of "has anything at all changed in this database".
 * Returns null when the handle cannot answer, which callers must treat as
 * "unknown" — never as "unchanged".
 */
export function readDatabaseChangeTick(db) {
  const statement = preparedStatement(db, DATABASE_CHANGE_TICK_SQL);
  if (!statement) return null;
  try {
    const row = statement.get();
    if (!row) return null;
    const dataVersion = Number(row.data_version);
    const schemaVersion = Number(row.schema_version);
    const totalChanges = Number(row.total_changes);
    // A handle that answers this statement with something other than three
    // integers is not a SQLite connection — a stub, a proxy that ignores the
    // SQL, a future wrapper. Its answer is "unknown", never "unchanged": a
    // stable garbage tick would freeze the memo and hide every mutation.
    if (!Number.isFinite(dataVersion) || !Number.isFinite(schemaVersion) || !Number.isFinite(totalChanges)) return null;
    return `${dataVersion}.${schemaVersion}.${totalChanges}`;
  } catch {
    return null;
  }
}

function revisionRow(db, table, column, slug) {
  const statement = preparedStatement(
    db,
    `SELECT COUNT(*) AS row_count, COALESCE(MAX(updated_at), '') AS max_updated_at FROM ${table} WHERE ${column} = ?`,
  );
  if (!statement) return [0, 'missing'];
  try {
    const row = statement.get(String(slug));
    return [Number(row?.row_count || 0), String(row?.max_updated_at || '')];
  } catch {
    return [0, 'missing'];
  }
}

// Terminal queue statuses that do not occupy or alter slot capacity (#7600).
const TERMINAL_PROMPT_STATUSES_SQL = `
  'completed', 'complete', 'failed', 'partial', 'cancelled', 'canceled',
  'superseded', 'launch_failed', 'failed_setup', 'guard_dead',
  'evidence_incomplete', 'evidence_conflict', 'orphaned'
`;

const PROMPT_REVISION_SQL = `
  SELECT COUNT(*) AS row_count, COALESCE(MAX(updated_at), '') AS max_updated_at
    FROM prompts
   WHERE project = ?
     AND (status IS NULL OR status NOT IN (${TERMINAL_PROMPT_STATUSES_SQL}))
`;

function promptRevision(db, slug) {
  const statement = preparedStatement(db, PROMPT_REVISION_SQL);
  if (!statement) return [0, 'missing'];
  try {
    const row = statement.get(String(slug));
    return [Number(row?.row_count || 0), String(row?.max_updated_at || '')];
  } catch {
    return [0, 'missing'];
  }
}

const LAUNCH_ATTEMPT_REVISION_SQL = `
      SELECT COUNT(*) AS row_count, COALESCE(MAX(a.last_transition_at), '') AS max_updated_at
        FROM prompt_launch_attempts a
        JOIN prompts p ON p.id = a.queue_row_id
       WHERE p.project = ?
         AND (p.status IS NULL OR p.status NOT IN (${TERMINAL_PROMPT_STATUSES_SQL}))
    `;

function launchAttemptRevision(db, slug) {
  const statement = preparedStatement(db, LAUNCH_ATTEMPT_REVISION_SQL);
  if (!statement) return [0, 'missing'];
  try {
    const row = statement.get(String(slug));
    return [Number(row?.row_count || 0), String(row?.max_updated_at || '')];
  } catch {
    return [0, 'missing'];
  }
}

/**
 * Configuration is not in the queue database, so the change tick cannot see it.
 * It is read straight off the live project entry — no I/O — and compared on
 * every read, including the cheap ones.
 */
export function slotCapacityConfigRevisionTerm(projectEntry) {
  const worktree = projectEntry?.settings?.worktree || {};
  const dependencyMode = String(worktree.dependencyMode || '');
  const slotCount = Number(worktree.poolSize || worktree.slotCount || 0);
  return `${dependencyMode}|${Number.isFinite(slotCount) ? slotCount : 0}`;
}

/**
 * A cheap, bounded revision read. It deliberately avoids materializing slot,
 * lifecycle, prompt, or launch-attempt rows. Any relevant project mutation
 * invalidates the derived projection before another full scan can be reused.
 *
 * "Cheap" is only true with the additive indexes queue.js installs (#7220):
 * idx_prompts_project_updated(project, updated_at) covers the prompts term and
 * idx_prompts_id_project(id, project) covers the launch-attempt join's inner
 * lookup. Without them the prompts term is a full table SCAN on every request
 * and this read — not the projection — dominates the endpoint.
 * #7215a adds idx_worktree_run_lifecycle_slug_updated(slug, updated_at) for the
 * same reason: without it the lifecycle term pulled the wide ownership_json and
 * cleanup_observation_json columns off disk and cost 976 us of the 2,253 us.
 *
 * #7600: Filters prompts and prompt_launch_attempts to non-terminal statuses so
 * background terminal prompt writes (completions, failures, audits) do not
 * invalidate project slot capacity cache or force projection recomputations.
 *
 * This is the FULL read. It runs on a first observation, whenever the database
 * change tick has moved, and on the bounded reconciliation interval — never on
 * a cache hit. See createSlotCapacityRevisionReader.
 */
export function readProjectSlotCapacityRevision(db, slug, projectEntry = null) {
  const source = {
    // #7215a — the slug was not in the hash, so two projects whose retained
    // history happened to have the same shape produced the same revision
    // string. Harmless while the only consumer was a per-slug cache entry;
    // a latent trap now that the revision is memoised and published on
    // x-orbit-source-revision.
    project: String(slug),
    pool: revisionRow(db, 'worktree_dependency_pool', 'slug', slug),
    lifecycle: revisionRow(db, 'worktree_run_lifecycle', 'slug', slug),
    prompts: promptRevision(db, slug),
    launchAttempts: launchAttemptRevision(db, slug),
    config: {
      dependencyMode: String(projectEntry?.settings?.worktree?.dependencyMode || ''),
      slotCount: Number(projectEntry?.settings?.worktree?.poolSize || projectEntry?.settings?.worktree?.slotCount || 0),
    },
  };
  return createHash('sha256').update(JSON.stringify(source)).digest('hex').slice(0, 20);
}

/**
 * Wraps a full revision read in the database change tick, so a repeated read of
 * an unchanged database performs one O(1) statement instead of four
 * history-scaled aggregates.
 *
 * Coverage, source by source:
 *   pool / lifecycle / prompt / launch-attempt writes  -> total_changes() (this
 *     connection) or data_version (queue worker threads, other Orbit processes,
 *     an operator at a sqlite3 prompt — any other connection's commit).
 *   schema migrations                                  -> schema_version.
 *   configuration                                      -> compared directly on
 *     every read; it never lives in the database.
 *   process liveness                                   -> not a revision input.
 *     The authority's bounded liveness epoch owns it, unchanged.
 *   restart / reopened database                        -> the memo is per
 *     connection handle and weakly held, so a new handle has no memo and takes
 *     the full read.
 *   anything the three counters somehow cannot see     -> reconcileIntervalMs,
 *     a bounded full re-read that runs even when the tick has not moved.
 */
export function createSlotCapacityRevisionReader({
  readFullRevision = readProjectSlotCapacityRevision,
  readTick = readDatabaseChangeTick,
  reconcileIntervalMs = DEFAULT_REVISION_RECONCILE_MS,
  now = () => performance.now(),
  onObservation = null,
} = {}) {
  // Only used when the handle cannot key a WeakMap (a primitive stub in a test).
  const detachedProjects = new Map();

  function read(db, slug, projectEntry = null) {
    const startedMono = now();
    const key = String(slug);
    const state = connectionState(db);
    const projects = state ? state.projects : detachedProjects;
    const memo = projects.get(key);
    const configTerm = slotCapacityConfigRevisionTerm(projectEntry);
    const tick = readTick(db);

    const tickUnchanged = tick != null && memo?.tick === tick;
    const configUnchanged = memo?.configTerm === configTerm;
    const withinReconcileWindow = memo ? (startedMono - memo.computedMono) < reconcileIntervalMs : false;

    if (memo && tickUnchanged && configUnchanged && withinReconcileWindow) {
      onObservation?.({ mode: 'cheap', micros: (now() - startedMono) * 1000, statements: 1 });
      return memo.revision;
    }

    const revision = readFullRevision(db, key, projectEntry);
    // The PRE-read tick is what gets memoized. A commit that lands from another
    // connection during the aggregate pass leaves the memo behind the database,
    // and the next read re-runs the aggregates. Memoizing the post-read tick
    // would claim to have observed a write the aggregates may have missed.
    projects.set(key, { revision, tick, configTerm, computedMono: startedMono });
    const mode = tick == null
      ? 'unavailable'
      : (memo && tickUnchanged && configUnchanged ? 'reconcile' : 'full');
    onObservation?.({ mode, micros: (now() - startedMono) * 1000, statements: 5 });
    return revision;
  }

  read.forget = (db, slug) => {
    const state = connectionState(db);
    (state ? state.projects : detachedProjects).delete(String(slug));
  };
  read.clear = (db = null) => {
    detachedProjects.clear();
    connectionState(db)?.projects.clear();
  };
  return read;
}

function timeoutError(deadlineMs) {
  const error = new Error(`Slot capacity refresh exceeded its ${deadlineMs}ms deadline.`);
  error.code = 'SLOT_CAPACITY_TIMEOUT';
  return error;
}

function abortError() {
  const error = new Error('Slot capacity refresh was cancelled.');
  error.code = 'SLOT_CAPACITY_CANCELLED';
  return error;
}

function raceRequestWait(promise, { deadlineMs, signal }) {
  let timer = null;
  let abort = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeoutError(deadlineMs)), deadlineMs);
    timer.unref?.();
  });
  const cancellation = signal
    ? new Promise((_, reject) => {
      abort = () => reject(abortError());
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    })
    : null;
  return Promise.race(cancellation ? [promise, deadline, cancellation] : [promise, deadline])
    .finally(() => {
      clearTimeout(timer);
      if (abort) signal?.removeEventListener?.('abort', abort);
    });
}

function projectionNeedsLivenessRefresh(projection) {
  if (Number(projection?.occupancy?.occupied || 0) > 0) return true;
  return (projection?.slots || []).some((slot) => (
    slot?.occupiesSlot
    || slot?.currentOwner?.queueRowId
    || slot?.agentProcess?.pid
  ));
}

// #7220 — the liveness epoch below still forces a full projection rebuild every
// maxAgeMs while any slot is occupied. A targeted "re-inspect only the occupied
// slots' processes" refresh was considered and rejected: display state is not a
// pure function of process liveness. project-slot-capacity.js derives every
// slot's displayState, blockingReason, truthfulLaunchStageLabel, occupancy
// counters, and the cardMustNotSayAgentRunning admission guard from the joined
// pool/lifecycle/queue/launch-attempt facts, and a dead process reclassifies a
// slot through that whole chain (running -> stale -> possibly available).
// Patching liveness into a cached projection would have to reimplement that
// derivation outside its authority, which is precisely the class of bug the
// "capacity is never inferred piecemeal" rule exists to prevent. The rebuild is
// now bounded to one scan per epoch instead of up to three, and the revision
// read that precedes it is index-only, so the remaining cost is the scan alone.
function sourceRevisionFor(revisionBase, lastProjection, maxAgeMs) {
  if (!projectionNeedsLivenessRefresh(lastProjection)) return String(revisionBase);
  return `${revisionBase}:live:${Math.floor(Date.now() / maxAgeMs)}`;
}

export function createProjectSlotCapacityAuthority(options = {}) {
  const maxEntries = boundedInt(options.maxEntries ?? process.env.ORBIT_SLOT_CAPACITY_CACHE_ENTRIES, DEFAULT_MAX_ENTRIES, 1, 128);
  const maxAgeMs = boundedInt(options.maxAgeMs ?? process.env.ORBIT_SLOT_CAPACITY_CACHE_MAX_AGE_MS, DEFAULT_MAX_AGE_MS, 50, 60_000);
  const staleAgeMs = boundedInt(options.staleAgeMs ?? process.env.ORBIT_SLOT_CAPACITY_STALE_MAX_AGE_MS, DEFAULT_STALE_AGE_MS, maxAgeMs, 5 * 60_000);
  const maxPayloadBytes = boundedInt(options.maxPayloadBytes ?? process.env.ORBIT_SLOT_CAPACITY_MAX_PAYLOAD_BYTES, DEFAULT_MAX_PAYLOAD_BYTES, 1024, 2 * 1024 * 1024);
  const deadlineMs = boundedInt(options.deadlineMs ?? process.env.ORBIT_SLOT_CAPACITY_DEADLINE_MS, DEFAULT_DEADLINE_MS, 25, 60_000);
  const failureBackoffMs = boundedInt(options.failureBackoffMs, DEFAULT_FAILURE_BACKOFF_MS, 25, 30_000);
  const reuseEnabled = enabled(options.reuseEnabled ?? process.env.ORBIT_SLOT_CAPACITY_DERIVED_REUSE, true);
  const coalescingEnabled = enabled(options.coalescingEnabled ?? process.env.ORBIT_SLOT_CAPACITY_REQUEST_COALESCING, true);
  const reconcileIntervalMs = boundedInt(
    options.revisionReconcileMs ?? process.env.ORBIT_SLOT_CAPACITY_REVISION_RECONCILE_MS,
    DEFAULT_REVISION_RECONCILE_MS,
    maxAgeMs,
    10 * 60_000,
  );
  const revisionGateEnabled = enabled(options.revisionGateEnabled ?? process.env.ORBIT_SLOT_CAPACITY_REVISION_GATE, true);
  const loadProjection = options.loadProjection || loadProjectSlotCapacity;
  const cache = new Map();
  const metrics = {
    requests: 0,
    sourceRevisionReads: 0,
    computations: 0,
    serializations: 0,
    cacheHits: 0,
    coalescedRequests: 0,
    failures: 0,
    staleServed: 0,
    evictions: 0,
    responseBytes: 0,
    // #7215a — revision-read cost is instrumented separately from
    // projection-building cost. Before the gate these were indistinguishable:
    // one "source-revision" phase covered four history-scaled aggregates and a
    // profile could not tell a cache hit's scan from a real rebuild.
    revisionCheapReads: 0,
    revisionFullReads: 0,
    revisionReconciliations: 0,
    revisionTickUnavailableReads: 0,
    revisionStatements: 0,
    revisionCheapMicros: 0,
    revisionFullMicros: 0,
    projectionMicros: 0,
    serializationMicros: 0,
    staleWritesRejected: 0,
  };

  let lastRevisionObservation = null;
  const onRevisionObservation = ({ mode, micros, statements }) => {
    lastRevisionObservation = mode;
    metrics.revisionStatements += Number(statements || 0);
    if (mode === 'cheap') {
      metrics.revisionCheapReads += 1;
      metrics.revisionCheapMicros += micros;
      return;
    }
    metrics.revisionFullReads += 1;
    metrics.revisionFullMicros += micros;
    if (mode === 'reconcile') metrics.revisionReconciliations += 1;
    if (mode === 'unavailable') metrics.revisionTickUnavailableReads += 1;
  };

  // An explicit readRevision override stays the authority's full read; the gate
  // wraps it rather than replacing it, so a caller can substitute the aggregate
  // source without losing (or silently bypassing) change detection.
  const readFullRevision = options.readRevision || readProjectSlotCapacityRevision;
  const gatedRevisionReader = createSlotCapacityRevisionReader({
    readFullRevision,
    readTick: options.readDatabaseTick || readDatabaseChangeTick,
    reconcileIntervalMs,
    onObservation: onRevisionObservation,
  });
  const readRevision = revisionGateEnabled
    ? gatedRevisionReader
    : (db, slug, projectEntry) => {
      const startedMono = performance.now();
      const revision = readFullRevision(db, slug, projectEntry);
      onRevisionObservation({ mode: 'full', micros: (performance.now() - startedMono) * 1000, statements: 4 });
      return revision;
    };

  function touch(slug, entry) {
    cache.delete(slug);
    cache.set(slug, entry);
    while (cache.size > maxEntries) {
      const oldest = cache.keys().next().value;
      cache.delete(oldest);
      metrics.evictions += 1;
    }
  }

  function staleResult(entry, reason) {
    if (!entry?.lastValid || performance.now() - entry.lastValid.createdMono > staleAgeMs) return null;
    metrics.staleServed += 1;
    return { ...entry.lastValid, cacheStatus: 'stale', staleReason: String(reason?.code || 'refresh-failed') };
  }

  async function get({ db, slug, projectEntry = null, inspectProcess = null, signal = null, onPhase = () => {} } = {}) {
    const key = String(slug || '').trim();
    if (!key) throw new TypeError('Slot capacity authority requires a project slug.');
    metrics.requests += 1;
    onPhase('source-revision');
    metrics.sourceRevisionReads += 1;
    lastRevisionObservation = null;
    const revisionBase = readRevision(db, key, projectEntry);
    // Two distinct phases, so event-loop attribution and a CPU profile can tell
    // an O(1) tick apart from a history-scaled aggregate pass — and both apart
    // from the projection's own 'source-scan'. #7220 reported one phase for all
    // three, which is why the cache-hit scan stayed invisible for so long.
    const revisionRead = lastRevisionObservation === 'cheap' ? 'cheap' : (lastRevisionObservation || 'full');
    onPhase(revisionRead === 'cheap' ? 'source-revision-cheap' : 'source-revision-full');
    const nowMono = performance.now();
    let entry = cache.get(key) || { lastValid: null, inFlight: null, inFlightRevision: null, failureUntilMono: 0 };
    touch(key, entry);
    // Only an occupied slot has process liveness that can change without a
    // database mutation. Ownerless capacity is stable until its cheap database
    // revision changes; occupied capacity gets a bounded liveness epoch.
    const sourceRevision = sourceRevisionFor(revisionBase, entry.lastValid?.value, maxAgeMs);

    if (reuseEnabled && entry.lastValid?.sourceRevision === sourceRevision) {
      metrics.cacheHits += 1;
      return { ...entry.lastValid, cacheStatus: 'hit', revisionRead };
    }
    if (entry.failureUntilMono > nowMono) {
      const stale = staleResult(entry, { code: 'refresh-backoff' });
      if (stale) return stale;
      const error = new Error('Slot capacity refresh is in bounded failure backoff.');
      error.code = 'SLOT_CAPACITY_BACKOFF';
      throw error;
    }
    if (coalescingEnabled && entry.inFlight && entry.inFlightRevision === sourceRevision) {
      metrics.coalescedRequests += 1;
      onPhase('coalesced-wait');
      try {
        return await raceRequestWait(entry.inFlight, { deadlineMs, signal });
      } catch (error) {
        const stale = staleResult(entry, error);
        if (stale) return stale;
        throw error;
      }
    }
    if (coalescingEnabled && entry.inFlight) {
      // A newer source revision must not start a second refresh while the old
      // revision is still settling. Wait for the old work to fence itself, then
      // retry against the current revision. Caller timeouts/cancellation never
      // authorize a replacement refresh.
      metrics.coalescedRequests += 1;
      onPhase('coalesced-wait');
      try {
        await raceRequestWait(entry.inFlight, { deadlineMs, signal });
      } catch (error) {
        if (error?.code === 'SLOT_CAPACITY_TIMEOUT' || error?.code === 'SLOT_CAPACITY_CANCELLED') {
          const stale = staleResult(entry, error);
          if (stale) return stale;
          throw error;
        }
        // The previous revision can legitimately reject its final revision
        // fence. Its finally block has cleared the single-flight registration.
      }
      return get({ db, slug: key, projectEntry, inspectProcess, signal, onPhase });
    }

    let refresh;
    // When this refresh OBSERVED the source, not when it finished publishing.
    // Ordering by completion would let a slow scan of older facts overwrite a
    // fast scan of newer ones.
    const observedMono = performance.now();
    refresh = Promise.resolve().then(async () => {
      try {
        // One scan per refresh, always (#7220). The projection is expensive:
        // it materializes pool, lifecycle, prompt, and launch-attempt state and
        // inspects process liveness. #7094 re-ran it up to three times when the
        // source revision moved mid-scan, which under sustained churn — agents
        // writing lifecycle and prompt rows continuously — tripled the cost and
        // then threw SLOT_CAPACITY_STALE_RESULT anyway.
        //
        // The published value is tagged with the revision that was read BEFORE
        // the scan. That is exactly what it is: a valid snapshot as of that
        // revision. It can never satisfy a later read at a newer revision,
        // because the cache is keyed on the revision, so the next get() sees
        // the move and refreshes once. Re-reading the revision here would only
        // buy a label, at the price of an unbounded inline retry.
        onPhase('source-scan');
        metrics.computations += 1;
        const scanStartedMono = performance.now();
        const value = await loadProjection(db, { slug: key, projectEntry, inspectProcess });
        metrics.projectionMicros += (performance.now() - scanStartedMono) * 1000;
        onPhase('response-serialization');
        metrics.serializations += 1;
        const serializeStartedMono = performance.now();
        const serialized = JSON.stringify(value);
        metrics.serializationMicros += (performance.now() - serializeStartedMono) * 1000;
        const responseBytes = Buffer.byteLength(serialized);
        if (responseBytes > maxPayloadBytes) {
          const error = new Error(`Slot capacity payload exceeded ${maxPayloadBytes} bytes.`);
          error.code = 'SLOT_CAPACITY_PAYLOAD_LIMIT';
          throw error;
        }
        metrics.responseBytes += responseBytes;
        const publishedSourceRevision = sourceRevisionFor(revisionBase, value, maxAgeMs);
        const result = Object.freeze({ value, serialized, responseBytes, sourceRevision: publishedSourceRevision, observedMono, createdMono: performance.now(), cacheStatus: 'miss' });
        // Single-flight normally makes an out-of-order publish impossible, but
        // "normally" is not an invariant: coalescing can be switched off, and a
        // future change could relax it. Publication is ordered by when the
        // refresh OBSERVED the source. A slow scan of older facts finishing
        // after a fast scan of newer facts is exactly the shape that republishes
        // a freed slot as occupied — or an occupied slot as free.
        if (entry.lastValid && observedMono < entry.lastValid.observedMono) {
          metrics.staleWritesRejected += 1;
        } else {
          entry.lastValid = result;
        }
        entry.failureUntilMono = 0;
        return result;
      } catch (error) {
        metrics.failures += 1;
        entry.failureUntilMono = error?.code === 'SLOT_CAPACITY_STALE_RESULT'
          ? 0
          : performance.now() + failureBackoffMs;
        throw error;
      } finally {
        if (entry.inFlight === refresh) {
          entry.inFlight = null;
          entry.inFlightRevision = null;
        }
      }
    });
    entry.inFlight = refresh;
    entry.inFlightRevision = sourceRevision;

    try {
      return await raceRequestWait(refresh, { deadlineMs, signal });
    } catch (error) {
      const stale = staleResult(entry, error);
      if (stale) return stale;
      throw error;
    }
  }

  return Object.freeze({
    get,
    snapshot() {
      return Object.freeze({
        ...metrics,
        cacheEntries: cache.size,
        inFlight: [...cache.values()].filter(entry => entry.inFlight).length,
        switches: { reuseEnabled, coalescingEnabled, revisionGateEnabled },
        bounds: { maxEntries, maxAgeMs, staleAgeMs, maxPayloadBytes, deadlineMs, failureBackoffMs, reconcileIntervalMs },
      });
    },
    clear(db = null) {
      cache.clear();
      gatedRevisionReader.clear(db);
    },
  });
}
