// Performance recovery punch list: GET /api/memtrace/cleanup-tools blocked the
// event loop 10.2s during a 30-minute endurance run, and the memtrace
// status/logs/db-size routes recurred at 1.4-1.6s — all four are polled
// admin/panel routes hit repeatedly by src/modules/memtrace-panel.js
// (/api/memtrace/logs every 5s; status/db-size/cleanup-tools together on the
// panel's 60s status-poll cadence).
//
// Root causes and fixes (server.js memtrace route region only):
//   (a) GET /api/memtrace/logs and _memtraceStatusSnapshot (used by
//       GET /api/memtrace/status) each did their own synchronous
//       readFileSync + JSON.parse of memtrace-daemon-output.json on every
//       request. Replaced with a shared _readMemtraceDaemonOutputLog()
//       helper: fs.promises-based (never blocks the event loop) and cached
//       for MEMTRACE_DAEMON_LOG_CACHE_TTL_MS so back-to-back polls of either
//       route don't re-parse the same bytes.
//   (b) GET /api/memtrace/cleanup-tools called memtraceProxy.ready() +
//       refreshTools() (up to 3 sequential HTTP round trips against the
//       daemon) on every single request — the "heavy scan" that produced the
//       10.2s spike. Replaced with _loadMemtraceCleanupToolsInfo(), a TTL
//       cache (MEMTRACE_CLEANUP_TOOLS_CACHE_TTL_MS) so the daemon probe runs
//       at most once per window, never per-request.
//   (c) GET /api/memtrace/db-size already only reads the in-memory
//       memtraceDbSizeState (the .memdb tree walk itself, _calculateMemtraceDbSize,
//       already runs off the request path on its own async interval timer —
//       see _startMemtraceDbSizePolling/_pollMemtraceDbSize) — this suite
//       pins that shape so it cannot regress back to a request-time walk.
//
// These tests assert the server.js wiring in source-shape (vm-free —
// server.js is not import-safe standalone), mirroring
// tests/completions-route-budget.test.mjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverSource = readFileSync(path.join(root, 'src', 'server.js'), 'utf8');

function sliceRoute(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `route start marker not found: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `route end marker not found: ${endMarker}`);
  return source.slice(start, end);
}

function sliceFunction(source, startMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `function start marker not found: ${startMarker}`);
  // Skip past the parameter list (which may itself contain destructuring
  // braces, e.g. `({ force = false } = {})`) by balancing parens first, then
  // brace-match the actual function body starting at the next '{'.
  const parenOpen = source.indexOf('(', start);
  assert.ok(parenOpen >= 0, `no opening paren found after: ${startMarker}`);
  let parenDepth = 0;
  let j = parenOpen;
  for (; j < source.length; j += 1) {
    if (source[j] === '(') parenDepth += 1;
    else if (source[j] === ')') {
      parenDepth -= 1;
      if (parenDepth === 0) { j += 1; break; }
    }
  }
  const braceOpen = source.indexOf('{', j);
  assert.ok(braceOpen >= 0, `no function-body opening brace found after: ${startMarker}`);
  let depth = 0;
  let i = braceOpen;
  for (; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) { i += 1; break; }
    }
  }
  return source.slice(start, i);
}

// ── shared daemon-log reader: async, cached, never a blind readFileSync ────

test('_readMemtraceDaemonOutputLog is async (fs.promises) and TTL-cached, not a synchronous read', () => {
  const helper = sliceFunction(serverSource, 'async function _readMemtraceDaemonOutputLog(');
  assert.match(helper, /fsp\.readFile\(/, 'must read the daemon output file asynchronously');
  assert.doesNotMatch(helper, /readFileSync\(/, 'must never fall back to a synchronous whole-file read');
  assert.match(helper, /_memtraceDaemonLogCache/, 'must consult/populate the shared cache');
});

test('a cache-hit within the TTL window returns the cached value without re-reading the file', () => {
  const section = serverSource.slice(
    serverSource.indexOf('const MEMTRACE_DAEMON_LOG_CACHE_TTL_MS'),
    serverSource.indexOf('async function _readMemtraceDaemonOutputLog(') + 2000,
  );
  assert.match(section, /_memtraceDaemonLogCache\.at\s*&&\s*\(now\s*-\s*_memtraceDaemonLogCache\.at\)\s*<\s*MEMTRACE_DAEMON_LOG_CACHE_TTL_MS/);
});

// ── GET /api/memtrace/logs ───────────────────────────────────────────────

test('GET /api/memtrace/logs is async and delegates to the shared cached reader (no unbounded readFileSync in the handler)', () => {
  const route = sliceRoute(
    serverSource,
    "app.get('/api/memtrace/logs', requireLocalhost,",
    "app.get('/api/memtrace/db-size', requireLocalhost,",
  );
  assert.match(route, /async \(_req, res\) => \{/, 'handler must be async so it can await the non-blocking reader');
  assert.match(route, /await _readMemtraceDaemonOutputLog\(\)/);
  assert.doesNotMatch(route, /readFileSync\(/, 'the route handler itself must not do a synchronous file read');
});

// ── GET /api/memtrace/status (_memtraceStatusSnapshot) ──────────────────

test('_memtraceStatusSnapshot reads the daemon log via the shared async cache, not readFileSync', () => {
  const fn = sliceFunction(serverSource, 'async function _memtraceStatusSnapshot(');
  assert.match(fn, /await _readMemtraceDaemonOutputLog\(\)/);
  assert.doesNotMatch(fn, /readFileSync\(\s*join\(buildTmpDir,\s*'memtrace-daemon-output\.json'\)/, 'must not re-introduce a direct sync read of the daemon output file');
});

// ── GET /api/memtrace/cleanup-tools ──────────────────────────────────────

test('GET /api/memtrace/cleanup-tools cannot run its daemon tool-scan per request — it is TTL-cached', () => {
  const route = sliceRoute(
    serverSource,
    "app.get('/api/memtrace/cleanup-tools', requireLocalhost,",
    "app.post('/api/memtrace/register', requireLocalhost,",
  );
  assert.doesNotMatch(route, /memtraceProxy\.ready\(\)/, 'the route itself must not call the daemon directly — that belongs in the cached loader');
  assert.doesNotMatch(route, /refreshTools/, 'the route itself must not trigger tool refresh directly — that belongs in the cached loader');
  assert.match(route, /await _loadMemtraceCleanupToolsInfo\(\)/, 'route must go through the cached loader');
});

test('_loadMemtraceCleanupToolsInfo probes the daemon at most once per TTL window (not per call)', () => {
  const fn = sliceFunction(serverSource, 'async function _loadMemtraceCleanupToolsInfo(');
  assert.match(fn, /_memtraceCleanupToolsCache\.at\s*&&\s*\(now\s*-\s*_memtraceCleanupToolsCache\.at\)\s*<\s*MEMTRACE_CLEANUP_TOOLS_CACHE_TTL_MS/, 'must short-circuit on a fresh cache entry before touching the daemon');
  assert.match(fn, /_memtraceCleanupToolsCache\.inflight/, 'concurrent callers during a cache miss must share one in-flight probe, not fan out N daemon calls');
  assert.match(fn, /memtraceProxy\.ready\(\)/);
  assert.match(fn, /refreshTools/);
});

// ── GET /api/memtrace/db-size (walk must stay off the request path) ─────

test('GET /api/memtrace/db-size only reads in-memory state — the .memdb walk is not reachable from the request handler', () => {
  const route = sliceRoute(
    serverSource,
    "app.get('/api/memtrace/db-size', requireLocalhost,",
    "app.get('/api/memtrace/cleanup-tools', requireLocalhost,",
  );
  assert.doesNotMatch(route, /_calculateMemtraceDbSize/, 'the directory walk must never be invoked from the request path');
  assert.doesNotMatch(route, /_pollMemtraceDbSize/, 'the poll trigger must never be invoked from the request path');
  assert.doesNotMatch(route, /readdir|readdirSync/i, 'no directory listing belongs in this handler');
  assert.match(route, /\.\.\.memtraceDbSizeState/, 'must serve the cached snapshot object');
});

test('the .memdb size walk itself is async, yields periodically, and runs off an interval timer rather than inline in any route', () => {
  const walkFn = sliceFunction(serverSource, 'async function _calculateMemtraceDbSize(');
  assert.match(walkFn, /await fs\.readdir\(/, 'walk must use the async readdir, not a sync directory listing');
  assert.doesNotMatch(walkFn, /readdirSync|statSync/, 'walk must not fall back to synchronous fs calls');
  assert.match(walkFn, /setImmediate/, 'walk must yield back to the event loop periodically over a large tree');

  // The walk must only ever be reachable via the background poller, never
  // synchronously inside an Express route handler.
  const pollFn = sliceFunction(serverSource, 'async function _pollMemtraceDbSize(');
  assert.match(pollFn, /_calculateMemtraceDbSize\(/);
  assert.match(serverSource, /_startMemtraceDbSizePolling\(\)/, 'the poller must be started at server startup, independent of any request');
  assert.match(serverSource, /setInterval\(\(\) => \{[\s\S]{0,200}void _pollMemtraceDbSize\(\);/, 'recurring scans must be interval-driven, not per-request');
});
