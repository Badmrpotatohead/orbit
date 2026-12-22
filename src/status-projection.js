// ── Mutation-driven /status projection ─────────────────────────────────────
// The five-second routine renderer path must never trigger full status
// construction. This module owns the semantic status revision and a cached,
// pre-serialized /status payload:
//
//   • bump(reason)     — called from real mutation choke points (queue data
//     invalidation, config cache invalidation, file-lock writes, queue pause
//     transitions). Never from a wall-clock timer.
//   • getRevision()    — constant-cost probe value for GET /status/revision.
//     This is the PUBLISHED revision: it advances only when a rebuild proves
//     the projected content semantically changed, so noisy writers (queue
//     maintenance heartbeats, periodic config persistence) cannot make every
//     idle probe look like a change.
//   • ensureVerified() — fire-and-forget hook for the probe route: when
//     mutations occurred since the last rebuild, kick ONE background
//     single-flight rebuild so the published revision stays truthful without
//     ever putting construction on the probe's request path.
//   • getPayload()     — serves the cached serialized body; rebuilds
//     (single-flight, generation-fenced) only when unverified mutations exist
//     or `fresh` is passed.
//   • onPublish        — invoked only when a rebuild adopts semantically new
//     content; the server broadcasts the SSE status-revision event from here,
//     so clients are nudged by real changes only.
//
// The revision seed is time-derived ONCE at construction so a server restart
// always presents a revision no client has seen — clients refetch after a
// restart without any epoch coordination.

export function createStatusProjection({ buildSnapshot, seed = Date.now(), onPublish = null } = {}) {
  if (typeof buildSnapshot !== 'function') {
    throw new Error('createStatusProjection requires a buildSnapshot() function');
  }
  let dirtyRevision = seed;      // moves on every mutation bump
  let publishedRevision = seed;  // moves only on semantic change (probe value)
  let verifiedRevision = null;   // dirtyRevision value covered by the last completed rebuild
  let lastSemanticKey = null;
  let cache = null;              // { revision, body }
  let inflight = null;           // Promise<{ revision, body }> — single-flight rebuild
  const counters = { bumps: 0, rebuilds: 0, cacheHits: 0, freshRequests: 0, publishes: 0, semanticNoops: 0 };

  function bump(reason = 'mutation') {
    dirtyRevision += 1;
    counters.bumps += 1;
    return dirtyRevision;
  }

  function getRevision() {
    return publishedRevision;
  }

  async function rebuild({ fresh = false } = {}) {
    const capturedDirty = dirtyRevision;
    counters.rebuilds += 1;
    const snapshot = await buildSnapshot();
    const body = typeof snapshot === 'string' ? snapshot : snapshot.body;
    const semanticKey = typeof snapshot === 'string' ? snapshot : (snapshot.semanticKey ?? snapshot.body);
    verifiedRevision = capturedDirty;
    if (lastSemanticKey !== null && semanticKey === lastSemanticKey && cache && !fresh) {
      // Semantically identical projection: keep the published revision AND the
      // previously served body stable so probing clients stay quiet.
      counters.semanticNoops += 1;
      return cache;
    }
    const changed = lastSemanticKey === null || semanticKey !== lastSemanticKey;
    lastSemanticKey = semanticKey;
    if (changed) {
      publishedRevision = capturedDirty;
      cache = { revision: publishedRevision, body };
      counters.publishes += 1;
      if (typeof onPublish === 'function') {
        try { onPublish(publishedRevision); } catch { /* notify must never throw */ }
      }
    } else if (fresh) {
      // fresh with unchanged semantics: serve the newly built body without
      // moving the published revision (explicit authority sees fresh data).
      cache = { revision: publishedRevision, body };
    }
    return cache;
  }

  function _needsRebuild() {
    return !cache || verifiedRevision !== dirtyRevision;
  }

  async function getPayload({ fresh = false, allowStale = false } = {}) {
    if (fresh) counters.freshRequests += 1;
    // Consumers which render advisory context (Apollo) must never rebuild the
    // world on a user turn. They can use the last verified dashboard snapshot
    // and let the normal background verification publish a newer revision.
    if (allowStale && cache) {
      counters.cacheHits += 1;
      ensureVerified();
      return cache;
    }
    if (!fresh && !_needsRebuild()) {
      counters.cacheHits += 1;
      return cache;
    }
    if (!inflight) {
      inflight = rebuild({ fresh }).finally(() => { inflight = null; });
    }
    return inflight;
  }

  // Probe-path hook: never awaited by the route. When unverified mutations
  // exist, run one background single-flight rebuild so noisy no-op writers get
  // re-verified off the request path and real changes publish promptly.
  function ensureVerified() {
    if (!_needsRebuild() || inflight) return;
    inflight = rebuild({}).finally(() => { inflight = null; });
    inflight.catch(() => { /* background verification failure is retried on the next probe */ });
  }

  function diagnostics() {
    return {
      publishedRevision,
      dirtyRevision,
      verifiedRevision,
      cachedRevision: cache ? cache.revision : null,
      rebuildInFlight: !!inflight,
      ...counters,
    };
  }

  return { bump, getRevision, getPayload, ensureVerified, diagnostics };
}
