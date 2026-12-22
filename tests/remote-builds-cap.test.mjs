// Lane F guard (performance recovery): GET /release/remote-builds/:nodeId/:project
// let the REMOTE node dictate how many rows came back (uncapped), then ran a
// synchronous per-build enrichment loop and res.json over the whole array
// (measured 300-620ms response-flush event-loop blocks). This test asserts
// the cap constant exists, is applied before the enrichment loop and
// res.json, and that truncation is declared in-band per the repo's
// degradation-honesty convention (see getOpenIntegrityFlags in src/queue.js).

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const releaseSource = readFileSync(path.join(root, 'src', 'routes', 'release.js'), 'utf8');

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} must exist`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end >= 0, `${endMarker} must exist after ${startMarker}`);
  return source.slice(start, end);
}

test('remote-builds cap constant exists and is bounded', () => {
  assert.match(releaseSource, /const REMOTE_BUILDS_MAX_SHOWN = 50;/);
});

test('capRemoteBuilds shows newest N and reports an honest truncation marker', () => {
  const fn = sliceBetween(releaseSource, 'function capRemoteBuilds', 'function commandPreflightFailure');
  assert.match(fn, /all\.length <= maxShown/, 'must short-circuit when nothing needs shedding');
  assert.match(fn, /truncated:\s*\{\s*shown:\s*shown\.length,\s*total:\s*all\.length\s*\}/,
    'truncation marker must carry both shown and total counts, in-band');
});

test('the remote-builds handler applies the cap before the enrichment loop and res.json', () => {
  const handler = sliceBetween(
    releaseSource,
    "app.get('/release/remote-builds/:nodeId/:project'",
    "app.get('/release/remote-build/:nodeId/:buildId/tail'",
  );
  const capIndex = handler.indexOf('capRemoteBuilds(result.builds)');
  const loopIndex = handler.indexOf('for (const row of builds)');
  const jsonIndex = handler.indexOf('res.json({');
  assert.ok(capIndex >= 0, 'handler must call capRemoteBuilds');
  assert.ok(loopIndex > capIndex, 'enrichment loop must run on the capped list, not the raw remote array');
  assert.ok(jsonIndex > loopIndex, 'res.json must serialize the already-capped list');
  // Enrichment (ensureRemoteBuildTail) must iterate the destructured `builds`
  // binding produced by capRemoteBuilds, not result.builds directly.
  assert.match(handler, /const \{ shown: builds, truncated \} = capRemoteBuilds\(result\.builds\);/);
  // The truncation marker is declared in-band on the response, not swallowed.
  assert.match(handler, /\.\.\.\(truncated \? \{ truncated \} : \{\}\)/);
});

function extractFn(source, marker, endMarker) {
  const start = source.indexOf(marker);
  assert.ok(start >= 0, `${marker} must exist`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end >= 0, `${endMarker} must exist after ${marker}`);
  return source.slice(start, end);
}

function capHarness() {
  const context = { Infinity, Number, String, Date, Array };
  vm.createContext(context);
  const script = [
    extractFn(releaseSource, 'function _remoteBuildSortTimestamp', 'function capRemoteBuilds'),
    extractFn(releaseSource, 'function capRemoteBuilds', 'function commandPreflightFailure'),
    'this._cap = capRemoteBuilds;',
  ].join('\n');
  vm.runInContext(script, context);
  return (builds, maxShown) => context._cap(builds, maxShown);
}

test('capRemoteBuilds is identity when the remote array is already within the cap', () => {
  const cap = capHarness();
  const builds = Array.from({ length: 10 }, (_, i) => ({ id: i, started_at: `2026-08-${10 + i}T00:00:00Z` }));
  const result = cap(builds, 50);
  assert.equal(result.shown.length, 10);
  assert.equal(result.truncated, null);
  assert.deepEqual(result.shown.map(b => b.id), builds.map(b => b.id));
});

test('capRemoteBuilds keeps the newest N by timestamp and reports the true total when the remote over-returns', () => {
  const cap = capHarness();
  // 80 rows from an uncapped remote node, oldest first, id ascending with time.
  const base = Date.UTC(2026, 0, 1, 0, 0, 0);
  const builds = Array.from({ length: 80 }, (_, i) => ({
    id: i,
    started_at: new Date(base + i * 60_000).toISOString(),
  }));
  const result = cap(builds, 50);
  assert.equal(result.shown.length, 50);
  assert.ok(result.truncated, 'must declare truncation in-band');
  assert.equal(result.truncated.shown, 50);
  assert.equal(result.truncated.total, 80);
  // Newest-first: the highest ids/timestamps survive the cap, not an
  // arbitrary prefix of whatever order the remote node sent.
  const shownIds = result.shown.map(b => b.id).sort((a, b) => a - b);
  assert.deepEqual(shownIds, Array.from({ length: 50 }, (_, i) => 30 + i));
});

test('capRemoteBuilds falls back to id ordering when timestamps are missing/equal', () => {
  const cap = capHarness();
  const builds = Array.from({ length: 60 }, (_, i) => ({ id: i }));
  const result = cap(builds, 50);
  assert.equal(result.shown.length, 50);
  const shownIds = result.shown.map(b => b.id).sort((a, b) => a - b);
  assert.deepEqual(shownIds, Array.from({ length: 50 }, (_, i) => 10 + i));
});
