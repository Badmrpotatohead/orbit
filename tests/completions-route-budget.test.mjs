// Performance recovery punch list #1: GET /completions/:project was 20 of 52
// >=1s event-loop blocks in a 30-minute endurance run (typical 1.0-1.4s),
// attributed to 'routing' — it is polled once per open project window/tab.
//
// Fix shape (server.js GET /completions/:project + new
// src/completions-projection-cache.js):
//   (a) bound the requested `count` — a non-positive/missing count used to
//       mean "unbounded" (no slice at all), so a caller passing count=0 forced
//       full per-entry enrichment over a project's entire completion history
//       on every poll.
//   (c) a per-project, per-query-shape cache of the exact pre-serialized JSON
//       body, invalidated by the same mutation signal that already drives
//       completion-projection invalidation (addProjectionInvalidationListener)
//       plus explicit bumps from the dismiss and manual-refresh routes. NOT a
//       wall-clock TTL.
//
// These tests exercise the cache module directly (functional, with call
// counters standing in for the real enrichment work) and assert the server.js
// wiring in source-shape (vm-free — server.js is not import-safe standalone),
// mirroring tests/status-projection-mutation-driven.test.mjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createCompletionsResponseCache } from '../src/completions-projection-cache.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverSource = readFileSync(path.join(root, 'src', 'server.js'), 'utf8');

// ── createCompletionsResponseCache: functional ──────────────────────────────

test('unchanged semantic key serves the cached body (no rebuild needed)', () => {
  const cache = createCompletionsResponseCache();
  let builds = 0;
  function serve(slug, key, semanticKey) {
    const hit = cache.get(slug, key, semanticKey);
    if (hit != null) return hit;
    builds += 1;
    const body = `body:${builds}`;
    cache.set(slug, key, semanticKey, body);
    return body;
  }
  const semanticKey = 'head:abc|db:xyz::rev:0:0';
  assert.equal(serve('orbit', '100||', semanticKey), 'body:1');
  // Ten more identical polls: zero additional builds.
  for (let i = 0; i < 10; i += 1) {
    assert.equal(serve('orbit', '100||', semanticKey), 'body:1');
  }
  assert.equal(builds, 1);
  assert.equal(cache.diagnostics().hits, 10);
  assert.equal(cache.diagnostics().misses, 1);
});

test('a per-project bump forces exactly one rebuild, then re-settles', () => {
  const cache = createCompletionsResponseCache();
  let builds = 0;
  function serve(slug, key, semanticKeyBase) {
    const semanticKey = `${semanticKeyBase}::rev:${cache.getRevision(slug)}`;
    const hit = cache.get(slug, key, semanticKey);
    if (hit != null) return hit;
    builds += 1;
    const body = `body:${builds}`;
    cache.set(slug, key, semanticKey, body);
    return body;
  }
  assert.equal(serve('orbit', '100||', 'head:abc'), 'body:1');
  assert.equal(serve('orbit', '100||', 'head:abc'), 'body:1');
  assert.equal(builds, 1);
  cache.bump('orbit'); // e.g. a queue-row terminal_reason write landed
  assert.equal(serve('orbit', '100||', 'head:abc'), 'body:2');
  assert.equal(builds, 2);
  // Settled again.
  assert.equal(serve('orbit', '100||', 'head:abc'), 'body:2');
  assert.equal(builds, 2);
});

test('a projection HEAD/state change (new commit or row edit) changes the signature and rebuilds', () => {
  const cache = createCompletionsResponseCache();
  let builds = 0;
  function serve(slug, key, semanticKey) {
    const hit = cache.get(slug, key, semanticKey);
    if (hit != null) return hit;
    builds += 1;
    const body = `body:${builds}`;
    cache.set(slug, key, semanticKey, body);
    return body;
  }
  assert.equal(serve('orbit', '100||', 'head:abc|state:s1'), 'body:1');
  assert.equal(serve('orbit', '100||', 'head:abc|state:s1'), 'body:1');
  assert.equal(builds, 1);
  // Projection rebuilt with a new commit/state — no explicit bump call
  // needed, the signature itself changed.
  assert.equal(serve('orbit', '100||', 'head:def|state:s2'), 'body:2');
  assert.equal(builds, 2);
});

test('bump is scoped per project — a busy project cannot thrash a quiet one', () => {
  const cache = createCompletionsResponseCache();
  cache.set('orbit', '100||', 'sig-a::rev:0:0', 'orbit-body');
  cache.set('quiet-project', '100||', 'sig-b::rev:0:0', 'quiet-body');
  cache.bump('orbit');
  assert.equal(cache.get('orbit', '100||', 'sig-a::rev:0:0'), null, 'bumped project cache entry is gone');
  assert.equal(cache.get('quiet-project', '100||', 'sig-b::rev:0:0'), 'quiet-body', 'unrelated project cache untouched');
});

test('different query shapes (count/search/number) are cached independently', () => {
  const cache = createCompletionsResponseCache();
  cache.set('orbit', '100||', 'sig', 'default-page');
  cache.set('orbit', '100|foo|', 'sig', 'search-foo');
  cache.set('orbit', '100||6600', 'sig', 'single-entry');
  assert.equal(cache.get('orbit', '100||', 'sig'), 'default-page');
  assert.equal(cache.get('orbit', '100|foo|', 'sig'), 'search-foo');
  assert.equal(cache.get('orbit', '100||6600', 'sig'), 'single-entry');
});

test('cache is bounded per project (does not grow without limit)', () => {
  const cache = createCompletionsResponseCache();
  for (let i = 0; i < 64; i += 1) {
    cache.set('orbit', `100|search-${i}|`, `sig-${i}`, `body-${i}`);
  }
  // Internal bound is 16 keys/project — confirm eviction actually happened
  // rather than asserting the private constant.
  const diag = cache.diagnostics();
  assert.ok(diag.evictions > 0, 'oldest entries must be evicted once the per-project bound is exceeded');
});

test('cached completion bodies expire within the poll freshness budget', () => {
  const cache = createCompletionsResponseCache();
  cache.set('orbit', '100||', 'sig', 'body');
  const realNow = Date.now;
  try {
    const createdAt = realNow();
    Date.now = () => createdAt + 5_001;
    assert.equal(cache.get('orbit', '100||', 'sig'), null);
  } finally {
    Date.now = realNow;
  }
});

test('bumpAll invalidates every project at once (global fallback)', () => {
  const cache = createCompletionsResponseCache();
  cache.set('orbit', '100||', 'sig::rev:0:0', 'orbit-body');
  cache.set('blc', '100||', 'sig::rev:0:0', 'blc-body');
  cache.bumpAll();
  assert.equal(cache.get('orbit', '100||', 'sig::rev:0:0'), null);
  assert.equal(cache.get('blc', '100||', 'sig::rev:0:0'), null);
});

// ── server.js wiring (source-shape) ─────────────────────────────────────────

function sliceRoute(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `route start marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `route end marker not found: ${endMarker}`);
  return source.slice(start, end);
}

test('GET /completions/:project checks the response cache before enrichment', () => {
  const route = sliceRoute(
    serverSource,
    "app.get('/completions/:project', requireLocalhostOrToken",
    "app.post('/completions/:project/refresh'",
  );
  assert.match(route, /_completionsResponseCache\.get\(/, 'route must probe the response cache');
  assert.match(route, /_completionsResponseCache\.set\(/, 'route must populate the response cache on a miss');
  // The cache probe/short-circuit must appear textually BEFORE the expensive
  // per-entry enrichment calls, not merely exist somewhere in the handler.
  const cacheProbeIdx = route.indexOf('_completionsResponseCache.get(');
  for (const fn of ['_enrichCompletionCards(', 'getQaBatchResults(']) {
    const idx = route.indexOf(fn);
    assert.ok(idx > cacheProbeIdx, `${fn} must run after the cache probe, not before`);
  }
  // A cache hit must return before running the enrichment pipeline.
  assert.match(route, /_cachedCompletionsBody[\s\S]{0,80}return res\.send/);
});

test('GET /completions/:project bounds the requested count (no unbounded path)', () => {
  const route = sliceRoute(
    serverSource,
    "app.get('/completions/:project', requireLocalhostOrToken",
    "app.post('/completions/:project/refresh'",
  );
  assert.match(route, /MAX_COMPLETIONS_COUNT/, 'route must reference a max-count bound');
  // A non-positive/non-finite requestedCount must fall back to the default
  // page size, not fall through to "no slice at all".
  assert.match(route, /requestedCount\s*>\s*0[\s\S]{0,40}Math\.min\(requestedCount,\s*MAX_COMPLETIONS_COUNT\)/);
});

test('the completions cache is invalidated via the existing projection mutation signal, not a timer', () => {
  const section = serverSource.slice(
    serverSource.indexOf('const _completionsResponseCache = createCompletionsResponseCache();'),
    serverSource.indexOf('app._completionsResponseCacheDiagnostics'),
  );
  assert.match(section, /addProjectionInvalidationListener\(descriptor => \{[\s\S]*?_completionsResponseCache\.bump\(descriptor\.project\)/);
  assert.doesNotMatch(section, /setInterval/, 'invalidation must be mutation-driven, never a wall-clock timer');
});

test('dismiss and manual-refresh routes explicitly bust the completions cache for their project', () => {
  const dismissRoute = sliceRoute(
    serverSource,
    "app.post('/api/queue/dismiss/:id'",
    "app.post('/api/queue/:id/confirm'",
  );
  assert.match(dismissRoute, /_completionsResponseCache\.bump\(row\.project\)/);

  const refreshRoute = sliceRoute(
    serverSource,
    "app.post('/completions/:project/refresh'",
    "app.get('/completions/:project/lean'",
  );
  assert.match(refreshRoute, /_completionsResponseCache\.bump\(slug\)/);
});

test('the response body sent on both cache-hit and cache-miss paths is JSON with a matching content type', () => {
  const route = sliceRoute(
    serverSource,
    "app.get('/completions/:project', requireLocalhostOrToken",
    "app.post('/completions/:project/refresh'",
  );
  // Cache hit path.
  assert.match(route, /res\.type\('json'\);\s*\n\s*return res\.send\(_cachedCompletionsBody\);/);
  // Cache miss / fresh-build path serializes once and stores exactly what it sends.
  assert.match(route, /const _responseBody = await serializeResponseJsonOffThread\(response\);/);
  assert.match(route, /_completionsResponseCache\.set\(slug, _completionsCacheKey, _completionsSemanticKey, _responseBody\);/);
  assert.match(route, /res\.end\(_responseBody\);/);
});
