import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// #4681 IO Governor Phase 4A — MEASUREMENT ONLY. These source-level assertions
// guard the FAILURE CONDITIONS: the /queue/all hot path must gain diagnostics
// WITHOUT governing any work, without changing response shape, and without
// changing projection-rebuild or completion-log parsing semantics.

const queueSource = readFileSync(resolve('src/routes/queue.js'), 'utf8');
const serverSource = readFileSync(resolve('src/server.js'), 'utf8');
const diagSource = readFileSync(resolve('src/queue-all-diagnostics.js'), 'utf8');

// Slice the GET /queue/all handler by stable textual markers (brace-matching a
// ~950-line handler full of template literals is unreliable; the next route is a
// dependable boundary).
function queueAllHandlerBody() {
  const start = queueSource.indexOf('const _queueAllWorkerHandler');
  assert.notEqual(start, -1, 'expected worker GET /queue/all handler');
  const end = queueSource.indexOf('// #5209 — the worker now owns', start);
  assert.notEqual(end, -1, 'expected the worker handler boundary');
  return queueSource.slice(start, end);
}

test('REGRESSION: cache-hit /queue/all path never admits work through the IO Governor', () => {
  const handler = queueAllHandlerBody();
  // The whole /queue/all request handler must contain NO governor admission call.
  // (The only ioGovernor use in this module is the background completion-ledger
  // refresh, defined above the handler — never on the request path.)
  assert.doesNotMatch(handler, /[Gg]overnor\.run\s*\(/, 'the /queue/all handler must not call ioGovernor.run()');
  // And it must positively record the cache-hit as the fast path.
  assert.match(handler, /category:\s*'CACHE_HIT'/);
  assert.match(handler, /queueAllDiagnostics\.record\(/);
});

test('REGRESSION: /queue/all response shape is unchanged and diagnostics stay out-of-band', () => {
  const builderSource = readFileSync(resolve('src/queue-all-builder.js'), 'utf8');
  const sendBody = builderSource.slice(builderSource.indexOf('const body = JSON.stringify'), builderSource.indexOf('const serialization ='));
  for (const key of ['items', 'capped', 'limit', 'total', 'activeOnly', 'deltaEntryCount']) {
    assert.match(sendBody, new RegExp(`\\b${key}\\b`), `response body must still include ${key}`);
  }
  assert.doesNotMatch(sendBody, /category|diagnostic|queueAllDiagnostics/, 'diagnostics must not leak into the wire body');
  const handler = queueAllHandlerBody();
  assert.match(handler, /res\.set\('Content-Type', 'application\/json; charset=utf-8'\)/);
  assert.match(handler, /res\.set\('Content-Length'/);
  assert.match(handler, /res\.end\(bodyBuffer\)/);
  assert.doesNotMatch(handler, /\.send\(result\.body\)|\.toString\(['"]utf8['"]\)/);
  assert.match(handler, /X-Queue-All-Worker-Ms/);
  assert.match(handler, /X-Queue-All-Transfer-Ms/);
  assert.match(handler, /X-Queue-All-Receipt-To-Send-Ms/);
});

test('the diagnostics module cannot govern work — it never imports, builds, or calls a governor', () => {
  // Prose in the module header intentionally references the IO Governor plan; the
  // guarantee we enforce is that no CODE path can admit work through it.
  assert.doesNotMatch(diagSource, /from\s+['"][^'"]*io-governor/i, 'must not import the IO Governor');
  assert.doesNotMatch(diagSource, /createIoGovernor|new\s+IoGovernor|\bioGovernor\s*\.\s*run\s*\(/, 'must not construct or invoke a governor');
});

test('completion-log reads retain no main-process body cache and diagnostics remain observation-only', () => {
  for (const event of ['completionLogWorkerParse', 'completionLogWorkerInFlight']) {
    assert.match(
      serverSource,
      new RegExp(`if \\(options\\.diag\\)(?: \\{| )\\s*options\\.diag\\('${event}'\\)`),
      `expected guarded diag('${event}') hook`,
    );
  }
  assert.doesNotMatch(serverSource, /_completionLogCache\.set\(/,
    'the main process must not retain a second parsed completion-log copy');
  assert.match(serverSource, /parseInWorker\(logPath, 0, undefined, \{ cache: false \}\)/,
    'completion workers must not retain parsed entries across requests');
});

test('projection cache-only overlay diag is guarded and rebuild scheduling is unchanged', () => {
  assert.match(serverSource, /function _projectionStatusEntriesCacheOnly\(slug, opts = \{\}\)/);
  assert.match(serverSource, /if \(opts\.diag\) opts\.diag\('projectionRebuildScheduled'\)/);
  assert.match(serverSource, /if \(opts\.diag\) opts\.diag\('projectionCacheHit'\)/);
  // The async rebuild schedule call itself must be untouched.
  assert.match(serverSource, /_scheduleProjectionRebuild\(slug, false\);/);
});

test('a bounded diagnostics endpoint exposes the recent sample (log/endpoint, not unbounded)', () => {
  assert.match(serverSource, /app\.get\('\/api\/diagnostics\/queue-all'/);
  assert.match(serverSource, /queueAllDiagnostics\.snapshot\(\)/);
});

test('terminal completion-log writers still bypass the IO Governor (unchanged by Phase 4A)', () => {
  // Guard against accidental scope creep into terminal writers during this phase.
  const marker = serverSource.indexOf('function _getCompletionEntries');
  assert.notEqual(marker, -1);
  // The Phase 4A hooks live only inside _getCompletionEntries / projection overlay,
  // not in the terminal writers — assert the diag tokens are scoped to reads.
  assert.doesNotMatch(serverSource, /options\.diag\('terminal/i);
});
