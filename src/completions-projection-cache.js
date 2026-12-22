// ── Mutation-driven /completions/:project response cache ───────────────────
// GET /completions/:project is polled once per open project window/tab. In the
// steady state (no query-shape change, nothing shipped/changed since the last
// poll) the route was re-running the FULL per-entry enrichment pipeline
// (_attachTerminalReasons, _attachTerminalCardEvidence, _attachCompletionChecks,
// the QA batch lookup, the completionListEntry map, and JSON.stringify of the
// whole body) on every single poll — the dominant main-loop cost identified in
// the endurance-run event-loop audit (server.js GET /completions/:project).
//
// This module is the completions analogue of status-projection.js's mutation-
// driven /status cache: it stores the exact pre-serialized JSON body Express
// would have sent, keyed by (project, query-shape) and a cheap SEMANTIC
// signature. A poll whose signature still matches the last-served signature
// for that key gets the identical bytes back with none of the enrichment work
// re-run. A poll after a real change (new commit landed, a queue row's
// terminal_reason/report_status/commit changed, a dismiss/suppress mutation)
// sees a different signature and falls through to a full rebuild exactly as
// before.
//
// Signals feeding the signature come from call sites that already exist:
//   • the completion projection payload's own `head` / `builtAt` /
//     `projectionStateKey` (the projection cache already hashes git HEAD, the
//     completion-log content, and the tracked DB row fields into this key —
//     see completion-projection-cache.js `projectionStateKey`).
//   • the prompt-number correction/suppression ledger signature.
//   • an explicit per-project revision bumped by `bump(slug)`, wired to the
//     existing `addProjectionInvalidationListener` (queue-row mutation) hook
//     and the pipeline dismiss/suppress and manual-refresh routes.
// A short five-second TTL bounds freshness if a producer misses every mutation
// signal; normal queue/deploy broadcasts still invalidate immediately.

import { ByteBudgetLruCache, estimateRetainedBytes } from './byte-budget-lru.js';

const MAX_PROJECTS = 64;
const MAX_KEYS_PER_PROJECT = 16;
export const COMPLETIONS_RESPONSE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
export const COMPLETIONS_RESPONSE_CACHE_TTL_MS = 5_000;

export function createCompletionsResponseCache() {
  const revisions = new Map();  // slug -> per-project revision counter
  const bodies = new ByteBudgetLruCache({
    maxBytes: COMPLETIONS_RESPONSE_CACHE_MAX_BYTES,
    maxEntries: MAX_PROJECTS,
  });
  let globalRevision = 0;       // bumped only for a project-agnostic invalidation
  const counters = { hits: 0, misses: 0, bumps: 0, globalBumps: 0, sets: 0, evictions: 0 };

  function getRevision(slug) {
    return `${globalRevision}:${revisions.get(slug) || 0}`;
  }

  function bump(slug) {
    if (!slug) return;
    revisions.set(slug, (revisions.get(slug) || 0) + 1);
    counters.bumps += 1;
    // The stored bodies for this project are now stale by definition — drop
    // them eagerly rather than waiting for a signature mismatch to evict them.
    bodies.delete(slug);
  }

  function bumpAll(reason = 'global') {
    globalRevision += 1;
    counters.globalBumps += 1;
    bodies.clear();
  }

  function get(slug, cacheKey, semanticKey) {
    const perSlug = bodies.get(slug);
    const hit = perSlug ? perSlug.get(cacheKey) : null;
    if (hit && hit.semanticKey === semanticKey && hit.expiresAt > Date.now()) {
      counters.hits += 1;
      return hit.body;
    }
    counters.misses += 1;
    return null;
  }

  function set(slug, cacheKey, semanticKey, body) {
    let perSlug = bodies.get(slug);
    if (!perSlug) {
      perSlug = new ByteBudgetLruCache({
        maxBytes: Math.max(64 * 1024, Math.floor(COMPLETIONS_RESPONSE_CACHE_MAX_BYTES / 8)),
        maxEntries: MAX_KEYS_PER_PROJECT,
        sizeOf: estimateRetainedBytes,
      });
      bodies.set(slug, perSlug);
      if (bodies.size > MAX_PROJECTS) {
        const oldestSlug = bodies.keys().next().value;
        if (oldestSlug !== undefined) { bodies.delete(oldestSlug); counters.evictions += 1; }
      }
    }
    const evictionsBefore = perSlug.evictions;
    perSlug.set(cacheKey, {
      semanticKey,
      body,
      at: Date.now(),
      expiresAt: Date.now() + COMPLETIONS_RESPONSE_CACHE_TTL_MS,
    });
    // Re-account the mutated per-project cache against the global byte cap.
    bodies.set(slug, perSlug);
    counters.evictions += perSlug.evictions - evictionsBefore;
    counters.sets += 1;
  }

  function diagnostics() {
    return {
      projects: bodies.size,
      retainedBytes: bodies.retainedBytes,
      maxBytes: bodies.maxBytes,
      ...counters,
    };
  }

  return { getRevision, bump, bumpAll, get, set, diagnostics };
}
