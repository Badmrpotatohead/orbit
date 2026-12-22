import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createBackgroundWorkPressureGovernor } from '../src/background-work-pressure-governor.js';
import { createNeedsYouRemoteCache } from '../src/needs-you-remote-cache.js';
import { createNeedsYouSalvageCache } from '../src/needs-you-salvage-cache.js';
import { NEEDS_YOU_SUMMARY_CACHE_MS } from '../src/needs-you-summary-cache.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const electronSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const ptyManagerSource = readFileSync(new URL('../electron/pty-manager.cjs', import.meta.url), 'utf8');
const throttlingControllerSource = readFileSync(new URL('../electron/live-session-background-throttling.cjs', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const salvageWorkerSource = readFileSync(new URL('../src/needs-you-salvage-inspection-worker.js', import.meta.url), 'utf8');
const memtracePanelSource = readFileSync(new URL('../src/modules/memtrace-panel.js', import.meta.url), 'utf8');

test('critical responsiveness releases optional work at the bounded starvation ceiling', () => {
  let currentMs = 0;
  const governor = createBackgroundWorkPressureGovernor({
    now: () => currentMs,
    getPressureSnapshot: () => ({ responsiveness: { status: 'critical' } }),
    entrySamples: 1,
    maxDeferralMs: 10,
    maxDeferrals: 2,
    maxPendingPerProject: 1,
  });
  assert.equal(governor.decide({ project: 'orbit', kind: 'projection', workId: 'same-work' }).run, false);
  currentMs += 100;
  const decision = governor.decide({ project: 'orbit', kind: 'projection', workId: 'same-work' });
  assert.equal(decision.run, true);
  assert.equal(decision.forced, true);
  assert.equal(decision.reason, 'max-deferral-expired');
});

test('desktop lifecycle preserves Page Visibility and background pause gates', () => {
  assert.doesNotMatch(electronSource, /backgroundThrottling\s*:\s*false/);
  assert.match(electronSource, /Keep Electron's default background throttling/);
  assert.match(electronSource, /createLiveSessionBackgroundThrottlingController/);
  assert.match(throttlingControllerSource, /setBackgroundThrottling\(enabled\)/);
  assert.match(electronSource, /window:operator-visibility-changed/);
  assert.match(ptyManagerSource, /onSessionActivityChange/);
  // #7910d — the operator visibility helper is authoritative when present; a
  // stale document.hidden must not veto a visible operator. The conflicting
  // dual check (`document.hidden || !_rpOperatorCanSeeWindow()`) is the defect
  // this replaces.
  const pipelinePollingSource = dashboardSource.slice(
    dashboardSource.indexOf('function startRpPipelinePolling('),
    dashboardSource.indexOf('function _isQueueLedgerOpen('),
  );
  assert.match(pipelinePollingSource, /reason: 'hidden-poll', backgroundOnly: true/);
  assert.doesNotMatch(pipelinePollingSource, /if \(!_rpOperatorCanSeeWindow\(\)\) return;/);
});

test('combined cold Needs You inspection never exceeds two workers', async t => {
  let active = 0;
  let peak = 0;
  const inspectProject = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 3));
    active -= 1;
    return [];
  };
  const salvage = createNeedsYouSalvageCache({ inspectProject });
  const remote = createNeedsYouRemoteCache({
    inspectProject: async (...args) => { await inspectProject(...args); return { state: 'no-commit' }; },
    signatureForProject: () => 'stable',
  });
  t.after(() => { salvage.dispose(); remote.dispose(); });
  const projects = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [
    `project-${index}`, { path: `fixture-${index}` },
  ]));
  salvage.inspectProjects(projects);
  remote.inspectProjects(projects);
  await Promise.all([salvage.waitForIdle(), remote.waitForIdle()]);
  assert.ok(peak <= 2, `expected at most two combined inspection workers, saw ${peak}`);
});

test('Needs You summary cache outlives the closed-panel poll cadence', () => {
  assert.ok(NEEDS_YOU_SUMMARY_CACHE_MS > 30_000);
  assert.match(serverSource, /_needsYouSummaryRefreshInFlight/);
});

test('request hot paths use bounded asynchronous authorities', () => {
  assert.match(salvageWorkerSource, /listSalvageRefsSummary/);
  assert.doesNotMatch(salvageWorkerSource, /\blistSalvageRefs\b/);
  assert.match(serverSource, /STALE_STASH_CONCERN_RECHECK_COOLDOWN_MS\s*=\s*5 \* 60 \* 1000/);
  assert.match(serverSource, /linuxReadiness:\s*await readWindowsWslReadinessAsync\(\)/);
  assert.match(serverSource, /_dashboardHtmlPromise = fsp\.readFile/);
  assert.doesNotMatch(
    serverSource.slice(serverSource.indexOf("app.get('/',"), serverSource.indexOf("app.get('/mobile/version'")),
    /readFileSync/,
  );
  assert.match(memtracePanelSource, /!_memtraceStatusActivationStarted\s*&&\s*drawer\?\.classList\.contains\('open'\)/);
  const init = memtracePanelSource.slice(memtracePanelSource.indexOf('function initMemtracePanel'));
  assert.doesNotMatch(init, /void _initMemtraceStatus\(\)/);
});

test('completion first paint slices raw projection entries before view conversion', () => {
  const route = serverSource.slice(
    serverSource.indexOf("app.get('/completions/:project'"),
    serverSource.indexOf("app.post('/completions/:project/refresh'"),
  );
  assert.match(route, /rawEntries:\s*firstPaint/);
  assert.ok(route.indexOf('firstPaintEntries = firstPaintEntries.slice') < route.indexOf('if (!searchQuery) firstPaintEntries = firstPaintEntries.map(toViewEntry)'));
});
