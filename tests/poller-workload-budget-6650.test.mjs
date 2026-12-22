// Lane E guard (performance recovery): the idle dashboard poller fleet stays
// on a budget. Baseline before this prompt: 71 HTTP requests/15s while fully
// idle — /ui-actions every 2s (the largest single source), the Pipeline
// triple-fetch pinned fast by a 60s SSE-activity boost, duplicated
// coordinator/watchdog pollers whose SSE replacements already exist, and two
// 7s pressure pollers running hidden.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dashboardSource = readFileSync(path.join(root, 'src', 'dashboard.html'), 'utf8');
const coordinatorSource = readFileSync(path.join(root, 'src', 'modules', 'coordinator.js'), 'utf8');
const serverSource = readFileSync(path.join(root, 'src', 'server.js'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let cursor = open + 1;
  while (cursor < source.length && depth > 0) {
    if (source[cursor] === '{') depth += 1;
    if (source[cursor] === '}') depth -= 1;
    cursor += 1;
  }
  return source.slice(match.index, cursor);
}

test('ui-actions is push-driven: server notifies on enqueue, renderer drains on SSE, poll is a slow net', () => {
  // Server side: the queue's push is wrapped with a ui-action broadcast.
  const queueBlock = serverSource.slice(
    serverSource.indexOf('const _uiActionQueue = []'),
    serverSource.indexOf("app.get('/ui-actions'"),
  );
  assert.match(queueBlock, /_uiActionQueue\.push = /);
  assert.match(queueBlock, /type: 'ui-action'/);
  // Renderer side: SSE handler drains; the poll dropped from 2000ms.
  assert.match(dashboardSource, /_sseRouter\.on\('ui-action'/);
  assert.match(dashboardSource, /setInterval\(pollUiActions, 30000\)/);
  assert.doesNotMatch(dashboardSource, /setInterval\(pollUiActions, 2000\)/);
});

test('pipeline cadence: fast only while items are RUNNING — SSE activity alone must not pin 5s', () => {
  const context = {
    window: { _phase3Flags: {} },
    Date,
    _rpLastSseActivityAt: Date.now(),          // "recent SSE activity"
    _RP_SSE_ACTIVITY_BOOST_MS: 60_000,
    _rpPipelineData: [{ status: 'completed' }], // nothing running
  };
  vm.createContext(context);
  const script = [
    extractFunction(dashboardSource, '_rpPipelineHasRunningItems'),
    extractFunction(dashboardSource, '_rpPipelineDesiredIntervalMs'),
    'this._desired = _rpPipelineDesiredIntervalMs;',
  ].join('\n');
  vm.runInContext(script, context);
  assert.equal(context._desired(), 30000, 'idle + recent SSE activity must stay at the slow cadence');
  context._rpPipelineData = [{ status: 'running' }];
  assert.equal(context._desired(), 5000, 'running items keep the fast cadence');
});

test('pause reconciler is event-shaped, not per-tick (#C2 of the reconciliation)', () => {
  const pipelineSource = readFileSync(path.join(root, 'src', 'modules', 'pipeline.js'), 'utf8');
  // The authoritative read forces past the server-side projection cache (C1)…
  assert.match(pipelineSource, /safeFetch\('\/status\?fresh=1', 8_000/);
  // …and therefore may NOT run on every pipeline tick (C2): both refresh
  // branches gate it on a provided result, an explicit force, or the bounded
  // 60s ambient recovery net.
  assert.match(pipelineSource, /RP_QUEUE_PAUSE_RECONCILE_NET_MS = 60_000/);
  const gates = pipelineSource.match(/_pauseReconcileDue\s*\?/g) || [];
  assert.equal(gates.length, 2, 'both refresh branches must gate the reconciler');
  assert.doesNotMatch(pipelineSource, /queuePauseStatusResult \|\| _rpReconcileQueuePauseStatuses\(/);
});

test('coordinator/watchdog polls are slow safety nets and the dead poll pair is gone', () => {
  assert.match(dashboardSource, /WATCHDOG_COORD_BANNER_POLL_MS = 120000/);
  const ambient = extractFunction(coordinatorSource, '_coordAmbientStart');
  assert.match(ambient, /120000/);
  assert.doesNotMatch(coordinatorSource, /function startCoordPanelPolling|function stopCoordPanelPolling/);
});

test('pressure pollers: hidden documents skip fetches; widget-off drops to keep-warm cadence', () => {
  const sysSync = extractFunction(dashboardSource, 'systemPressureSync');
  assert.match(sysSync, /enabled \? 7000 : 60000/);
  assert.match(extractFunction(dashboardSource, 'systemPressureRefresh'), /document\.hidden/);
  assert.match(extractFunction(dashboardSource, 'machinePressureRefresh'), /document\.hidden/);
});

test('operator-error feed: hidden gate plus a 15s cadence', () => {
  assert.match(extractFunction(dashboardSource, '_refreshOperatorErrorFeed'), /document\.hidden/);
  assert.match(dashboardSource, /setInterval\(_refreshOperatorErrorFeed, 15000\)/);
});
