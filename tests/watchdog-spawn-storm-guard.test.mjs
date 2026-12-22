// Regression guard for the 2026-07-21 boot spawn storm.
//
// Two independent intervals in server.js re-spawn an agent when a project has
// pending work and no running session: the 30s `watchdog` and the 60s
// `stale-watchdog`. A spawn
// takes seconds and does NOT register its session synchronously, so without a
// guard the next tick — from EITHER interval — still sees "no running session"
// and spawns the same slug again. Each spawn holds the event loop for seconds;
// at boot that starves the dashboard's own asset requests and the window never
// paints. The attribution chains in orbit.log read:
//   agent-spawn:orbit:stale-watchdog -> queue-watchdog-respawn:orbit -> agent-spawn:orbit:watchdog
//
// server.js cannot be imported in a test (it boots a live server), so this
// asserts the integration invariants structurally over the source. Runtime
// timeout/finalizer behavior lives in queue-spawn-watchdog-6288.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const src = readFileSync(fileURLToPath(new URL('../src/server.js', import.meta.url)), 'utf8');
const controller = readFileSync(fileURLToPath(new URL('../src/queue-spawn-watchdog.js', import.meta.url)), 'utf8');

/** Slice the setInterval body that ENCLOSES a marker line unique to that interval. */
function intervalBodyAround(marker, closer) {
  const at = src.indexOf(marker);
  assert.notEqual(at, -1, `marker not found in server.js: ${marker}`);
  const start = src.lastIndexOf('setInterval(', at);
  assert.notEqual(start, -1, `no enclosing setInterval for marker: ${marker}`);
  const end = src.indexOf(closer, at);
  assert.notEqual(end, -1, `no interval closer ${closer} after marker: ${marker}`);
  return src.slice(start, end);
}

/** assert.match, but without dumping the ~700KB haystack into the failure report. */
function contains(body, pattern, message) {
  assert.ok(pattern.test(body), message || `expected watchdog body to match ${pattern}`);
}

const watchdog = intervalBodyAround('[watchdog] ${slug}: pending prompts found', '}, 30000);');
const staleWatchdog = intervalBodyAround('[stale-watchdog] ${slug}: ${stale.length} stale pending', '}, 60000);');

// Guard the slicer itself — a bad slice would make every assertion below vacuous.
test('each interval body is sliced tightly around its own watchdog', () => {
  assert.ok(watchdog.length < 4000, `watchdog slice too large (${watchdog.length} chars) — slicer is off`);
  assert.ok(staleWatchdog.length < 4000, `stale-watchdog slice too large (${staleWatchdog.length} chars) — slicer is off`);
  assert.ok(!watchdog.includes('stale-watchdog'), 'watchdog slice bled into the stale-watchdog interval');
  assert.ok(!staleWatchdog.includes("spawnClaudeCode(slug, 'watchdog')"), 'stale-watchdog slice bled into the 30s watchdog');
});

test('exactly one bounded watchdog controller is shared by both intervals', () => {
  const declarations = src.match(/const\s+_queueSpawnWatchdog\s*=\s*createQueueSpawnWatchdog/g) || [];
  assert.equal(declarations.length, 1);
  contains(controller, /const flights = new Map\(\)/);
  contains(controller, /Promise\.race\(\[operation, deadline\]\)/);
  contains(controller, /\.finally\(\(\) =>/,
    'timeout and rejection must both cross the controller finalizer');
});

for (const [name, body] of [['watchdog', watchdog], ['stale-watchdog', staleWatchdog]]) {
  test(`${name} routes spawn ownership through the shared controller`, () => {
    contains(body, /_queueSpawnWatchdog\.(?:hasInFlight|attempt)\(slug|_queueSpawnWatchdog\.attempt\(\{/);
  });

  test(`${name} bails out while the event loop is degraded`, () => {
    contains(body, /_queueSpawnWatchdog\.deferIfDegraded\(/);
  });

  test(`${name} bails out while the queue is manually paused`, () => {
    contains(body, /_watchdogQueuePaused\(/,
      'pausing the queue blocks dispatch but NOT the spawn; without this check a paused queue ' +
      'still pays the multi-second spawn cost every tick, defeating the boot workaround',
    );
  });

  test(`${name} checks each project pause before launch preparation`, () => {
    contains(body, /_watchdogQueuePaused\('[^']+',\s*slug\)/,
      'a project pause must stop the watchdog before it enters Git or native-harness preflight',
    );
  });
}

test('the shared paused-queue helper reads the authoritative pause state', () => {
  const helper = src.slice(src.indexOf('function _watchdogQueuePaused'));
  contains(helper.slice(0, 600), /queueGetManualPauseState\(\)\?\.paused\s*===\s*true/);
  contains(helper.slice(0, 900), /queueGetProjectPauseState\(slug\)\?\.paused\s*===\s*true/);
});
