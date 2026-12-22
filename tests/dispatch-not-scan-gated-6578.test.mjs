import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Measured 8/22: the orbit project sat idle for over an hour while two approved
// rows waited. Every dispatch tick logged
//   dispatch declined reason=conflict_scan_interval counted=0 max_parallel=3 sessions=[]
// Three slots free, nothing running, and dispatch declined anyway -- because a
// 30-second cadence for a merge-marker MAINTENANCE scan was being used as
// permission to launch. The scan it was throttling already throttles itself:
// getQueueMergeMarkerScanForPoll returns a cached result and refreshes
// asynchronously on its own TTL, so the gate saved nothing and cost every launch
// in the window. The check also stamps its own timer as a side effect of being
// asked, so an extra caller within one interval could starve dispatch outright.
//
// Meanwhile the held rows displayed "no execution slot (project: 3/3)" -- a note
// snapshotted at approval time and never refreshed -- so the surfaced reason and
// the surfaced numbers were both wrong, and the rows sat in Needs You.

const SERVER = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
const PIPELINE_STORE = readFileSync(join(process.cwd(), 'src', 'modules', 'pipeline-store.js'), 'utf8');

test('dispatch is never declined for the merge-marker scan cadence', () => {
  assert.doesNotMatch(SERVER, /_declineDispatch\(\s*'conflict_scan_interval'/,
    'a maintenance scan cadence must not decide whether a prompt may launch');
});

test('the scan cadence is still tracked, so the throttle intent is not simply deleted', () => {
  assert.match(SERVER, /shouldRunConflictScan\(slug\)/,
    'the cadence check must still be consulted for the scan itself');
  assert.match(SERVER, /markerScanDue/,
    'the tick must record whether the scan was due rather than dropping the concept');
});

test('the marker scan it was throttling is genuinely self-throttling', () => {
  // If this ever stops being true, removing the gate would start costing real
  // work per tick and this decision needs revisiting.
  const scanFn = SERVER.slice(SERVER.indexOf('function getQueueMergeMarkerScanForPoll'));
  const body = scanFn.slice(0, scanFn.indexOf('\n  }\n') + 4);
  assert.match(body, /_queueMarkerScanCache/, 'the scan must read from a cache');
  assert.match(body, /QUEUE_MARKER_SCAN_CACHE_MS/, 'the cache must have its own TTL');
  assert.match(body, /void _refreshQueueMergeMarkerScan/,
    'the refresh must be asynchronous, so the poll path does not pay for it');
});

test('a capacity wait is not treated as a hold that needs a person', () => {
  const holdFn = PIPELINE_STORE.slice(PIPELINE_STORE.indexOf('function gateHoldInfo'));
  const body = holdFn.slice(0, holdFn.indexOf('\n  }\n') + 4);

  const gateHoldLine = body.match(/const hasGateHold =[\s\S]*?;/);
  assert.ok(gateHoldLine, 'gateHoldInfo must still compute hasGateHold');
  assert.doesNotMatch(gateHoldLine[0], /hasCapacityHold/,
    'queue position behind the parallelism cap is not something a person can clear');

  // The genuine holds must all survive.
  for (const genuine of ['preLaunchHold', 'pause', 'prePullStaleness']) {
    assert.match(gateHoldLine[0], new RegExp(genuine),
      `${genuine} is a real gate hold and must still surface`);
  }
});

test('proof: the pre-fix shape is what these guards reject', () => {
  const preFix = "const hasGateHold = !!preLaunchHold || !!pause || hasCapacityHold || other;";
  assert.match(preFix, /hasCapacityHold/,
    'sanity: the guard above is checking for exactly this, so it cannot pass vacuously');
});
