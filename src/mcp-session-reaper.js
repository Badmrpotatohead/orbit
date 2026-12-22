// MCP sessions were removed ONLY on an explicit HTTP DELETE from the client.
//
// There is exactly one sessions.delete() in the MCP server, in the DELETE handler. Any
// client that goes away without a clean disconnect — closed tab, network drop, a
// Claude.ai reconnect that mints a new id — leaves its session in the Map forever. There
// is no idle TTL and no reaper, so the count only ever grows.
//
// Observed 2026-07-26 on a server up 10 hours: 60 "active" sessions, peak 101, while
// getMcpActivitySnapshot reported just 4 used in the previous five minutes. Roughly 56
// were corpses. The count had gone 37 → 60 in four hours, and was at 47-49 during the
// launch-stage timeouts that killed BLC #1024.
//
// Evicting is safe because the POST handler already re-admits unknown ids:
//   const stale = sessionId && !isKnown && !isInitRequest;   → logged "(stale→re-admit)"
// A client that returns after eviction is re-admitted rather than rejected, so reaping
// cannot break a live-but-quiet connection.
//
// Two deliberate conservatisms, because eviction is not entirely free — a re-admitted
// session loses clientInfo and the geminiSanitized flag until the client re-initializes:
//   1. The TTL is hours, not minutes. Only clearly-dead sessions are collected.
//   2. A session with no usable lastUsed is KEPT, never evicted on unknown age.

export const MCP_SESSION_IDLE_TTL_MS = 2 * 60 * 60_000;   // 2 hours idle
export const MCP_SESSION_SWEEP_INTERVAL_MS = 10 * 60_000; // sweep every 10 minutes
export const MCP_SESSION_MAX_TRACKED = 128;

/**
 * Session ids that have been idle longer than the TTL and are safe to drop.
 * Pure: it selects, the caller deletes.
 *
 * @param {Map<string, {lastUsed?: number}>} sessions
 * @param {Set<string>} busySessionIds  ids with an in-flight tool call — never evicted
 * @param {number} now
 * @param {number} idleTtlMs
 * @returns {string[]}
 */
export function selectExpiredMcpSessions({
  sessions,
  busySessionIds = new Set(),
  now = Date.now(),
  idleTtlMs = MCP_SESSION_IDLE_TTL_MS,
} = {}) {
  const expired = [];
  if (!sessions || typeof sessions.entries !== 'function') return expired;
  const ttl = Number.isFinite(Number(idleTtlMs)) && Number(idleTtlMs) > 0
    ? Number(idleTtlMs)
    : MCP_SESSION_IDLE_TTL_MS;
  const busy = new Set(busySessionIds || []);

  for (const [id, session] of sessions.entries()) {
    // An in-flight tool call may run for minutes (the handler sets a 5-minute request
    // timeout). Dropping its session mid-call would be the one way reaping could hurt.
    if (busy.has(id)) continue;
    // Only a real number counts as a timestamp. Coercing first would be a trap:
    // Number(null), Number('') and Number(false) are all 0, i.e. the epoch, which is
    // "infinitely idle" and would evict on the very first sweep — the exact opposite of
    // the rule that unknown age is not evidence of death.
    const lastUsed = session?.lastUsed;
    if (typeof lastUsed !== 'number' || !Number.isFinite(lastUsed)) continue;
    if (now - lastUsed > ttl) expired.push(id);
  }
  return expired;
}

/**
 * Bound abandoned-client growth even when clients mint session IDs faster
 * than the conservative idle TTL. Expired sessions go first, then the oldest
 * non-busy sessions until the map is within budget. A currently handled
 * session can be included in busySessionIds and is never selected.
 */
export function selectMcpSessionsForReaping({
  sessions,
  busySessionIds = new Set(),
  connectedSessionIds = new Set(),
  now = Date.now(),
  idleTtlMs = MCP_SESSION_IDLE_TTL_MS,
  maxTracked = MCP_SESSION_MAX_TRACKED,
} = {}) {
  if (!sessions || typeof sessions.entries !== 'function') return [];
  const busy = new Set(busySessionIds || []);
  for (const id of connectedSessionIds || []) busy.add(id);
  const expired = selectExpiredMcpSessions({ sessions, busySessionIds: busy, now, idleTtlMs });
  const selected = new Set(expired);
  const limit = Number.isFinite(Number(maxTracked)) && Number(maxTracked) > 0
    ? Math.floor(Number(maxTracked))
    : MCP_SESSION_MAX_TRACKED;
  const remainingAfterExpiry = Math.max(0, sessions.size - selected.size);
  let overflow = Math.max(0, remainingAfterExpiry - limit);
  if (!overflow) return expired;

  const candidates = [];
  let insertionOrder = 0;
  for (const [id, session] of sessions.entries()) {
    if (selected.has(id) || busy.has(id)) continue;
    const lastUsed = session?.lastUsed;
    candidates.push({
      id,
      lastUsed: typeof lastUsed === 'number' && Number.isFinite(lastUsed)
        ? lastUsed
        : Number.POSITIVE_INFINITY,
      insertionOrder,
    });
    insertionOrder += 1;
  }
  candidates.sort((left, right) => left.lastUsed - right.lastUsed
    || left.insertionOrder - right.insertionOrder);
  for (const candidate of candidates) {
    if (overflow <= 0) break;
    selected.add(candidate.id);
    overflow -= 1;
  }
  return [...selected];
}

/**
 * Delayed worktree cleanup must not act on an id that became live again after
 * it was evicted. Re-admission is an intentional MCP compatibility path, and
 * cleanup queues can be minutes behind under a large stale-session backlog.
 */
export function isMcpSessionCleanupSafe({
  sessionId,
  sessions,
  busySessionIds = new Set(),
  connectedSessionIds = new Set(),
} = {}) {
  const id = String(sessionId || '');
  if (!id) return false;
  if (sessions?.has?.(id)) return false;
  const busy = busySessionIds instanceof Set ? busySessionIds : new Set(busySessionIds || []);
  if (busy.has(id)) return false;
  const connected = connectedSessionIds instanceof Set
    ? connectedSessionIds
    : new Set(connectedSessionIds || []);
  return !connected.has(id);
}

/**
 * Per-session activity barrier used by explicit MCP deletion. DELETE acquires
 * its eviction lease first, then waits here for calls which were already
 * running. New calls cannot enter because POST admission waits on that lease.
 */
export function createMcpSessionToolCallBarrier() {
  let activeCount = 0;
  const activeCountBySession = new Map();
  const drainWaitersBySession = new Map();

  function normalizeId(value) {
    return String(value || 'unknown');
  }

  function begin(sessionId) {
    const id = normalizeId(sessionId);
    activeCount += 1;
    activeCountBySession.set(id, (activeCountBySession.get(id) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeCount = Math.max(0, activeCount - 1);
      const remaining = Math.max(0, (activeCountBySession.get(id) || 1) - 1);
      if (remaining > 0) {
        activeCountBySession.set(id, remaining);
        return;
      }
      activeCountBySession.delete(id);
      const waiters = drainWaitersBySession.get(id) || [];
      drainWaitersBySession.delete(id);
      for (const resolveWaiter of waiters) resolveWaiter();
    };
  }

  function waitForDrain(sessionId) {
    const id = normalizeId(sessionId);
    if (!activeCountBySession.has(id)) return Promise.resolve();
    return new Promise(resolveWaiter => {
      const waiters = drainWaitersBySession.get(id) || [];
      waiters.push(resolveWaiter);
      drainWaitersBySession.set(id, waiters);
    });
  }

  return Object.freeze({
    begin,
    waitForDrain,
    activeCount: () => activeCount,
    activeSessionIds: () => new Set(activeCountBySession.keys()),
  });
}

/**
 * Generation fence between MCP re-admission and delayed session-worktree
 * cleanup. A request invalidates queued/pre-destructive cleanup immediately.
 * If removal has already entered its destructive critical section, the request
 * waits for that cleanup to finish before it may start session work.
 */
export function createMcpSessionEvictionFence() {
  let nextGeneration = 0;
  const liveGenerationBySession = new Map();
  const activeCleanupBySession = new Map();
  const pendingReleaseBySession = new Map();

  function normalizeId(value) {
    return String(value || '').trim();
  }

  function markLive(sessionId) {
    const id = normalizeId(sessionId);
    if (!id) return { generation: null, waitForCleanup: Promise.resolve(), release: () => false };
    const generation = ++nextGeneration;
    liveGenerationBySession.set(id, generation);
    pendingReleaseBySession.delete(id);
    const cleanup = activeCleanupBySession.get(id) || null;
    if (cleanup && cleanup.removalCommitted !== true) cleanup.invalidated = true;
    let released = false;
    return {
      generation,
      // A committed removal cannot safely be cancelled after Git has begun.
      // Admission waits, then provisions/reuses against the settled filesystem.
      waitForCleanup: cleanup?.done || Promise.resolve(),
      // Admissions are short-lived. Keep only the newest generation, and never
      // erase the generation owned by a cleanup lease which is waiting for this
      // admission's real tool execution to drain.
      release() {
        if (released) return false;
        released = true;
        if ((liveGenerationBySession.get(id) || 0) !== generation) return false;
        if (activeCleanupBySession.has(id)) {
          pendingReleaseBySession.set(id, generation);
          return false;
        }
        liveGenerationBySession.delete(id);
        pendingReleaseBySession.delete(id);
        return true;
      },
    };
  }

  function captureEviction(sessionId) {
    const id = normalizeId(sessionId);
    if (!id) return null;
    return Object.freeze({
      sessionId: id,
      generation: liveGenerationBySession.get(id) || 0,
    });
  }

  function beginCleanup(token) {
    const id = normalizeId(token?.sessionId);
    const generation = Number(token?.generation);
    if (!id || !Number.isFinite(generation)) return null;
    if ((liveGenerationBySession.get(id) || 0) !== generation) return null;
    if (activeCleanupBySession.has(id)) return null;
    let resolveDone;
    const done = new Promise(resolve => { resolveDone = resolve; });
    const state = {
      id,
      generation,
      invalidated: false,
      removalCommitted: false,
      done,
      resolveDone,
      finished: false,
    };
    activeCleanupBySession.set(id, state);

    const currentBeforeRemoval = () => state.finished !== true
      && state.invalidated !== true
      && (liveGenerationBySession.get(id) || 0) === generation;
    return Object.freeze({
      token,
      isCurrent() {
        return state.removalCommitted === true || currentBeforeRemoval();
      },
      isDestructive() {
        return state.removalCommitted === true;
      },
      enterDestructive() {
        if (state.removalCommitted === true) return true;
        if (!currentBeforeRemoval()) return false;
        state.removalCommitted = true;
        return true;
      },
      finish() {
        if (state.finished) return;
        state.finished = true;
        if (activeCleanupBySession.get(id) === state) activeCleanupBySession.delete(id);
        if ((liveGenerationBySession.get(id) || 0) === generation) {
          liveGenerationBySession.delete(id);
          pendingReleaseBySession.delete(id);
        } else {
          const liveGeneration = liveGenerationBySession.get(id) || 0;
          if (liveGeneration && pendingReleaseBySession.get(id) === liveGeneration) {
            liveGenerationBySession.delete(id);
            pendingReleaseBySession.delete(id);
          }
        }
        resolveDone();
      },
    });
  }

  return Object.freeze({
    beginCleanup,
    captureEviction,
    markLive,
    trackedGenerationCount: () => liveGenerationBySession.size,
  });
}
