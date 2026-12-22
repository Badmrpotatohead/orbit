import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(path.resolve('src/dashboard.html'), 'utf8');

function between(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return source.slice(start, end);
}

function makeRefreshHarness(statuses = []) {
  const calls = [];
  const renders = { sidebar: 0, footer: 0, all: 0 };
  let fullFetches = 0;
  let statusResponse = structuredClone(statuses);
  const context = vm.createContext({
    window: {},
    document: { hidden: false, getElementById: () => null },
    state: { statuses: structuredClone(statuses), version: '2.7871', deployHealth: {} },
    safeFetch: async url => {
      calls.push(url);
      // Lane B (mutation-driven /status): the routine tick now probes the
      // constant-cost semantic revision before ever requesting the snapshot.
      if (url === '/status/revision') return { revision: context._probeRevision };
      return structuredClone(statusResponse);
    },
    _probeRevision: 1,
    fetchAll: async () => {
      context._refreshAuthorityGeneration += 1;
      fullFetches += 1;
    },
    _isWorktreeCapacityWait: () => false,
    _setStatuses(next) { context.state.statuses = structuredClone(next); },
    injectProjectColors() {},
    refreshCodeProcesses() {},
    renderSidebar() { renders.sidebar += 1; },
    renderFooter() { renders.footer += 1; },
    renderAllWindows() { renders.all += 1; },
    renderQuotaViews() {},
    getQuotaSnapshot: () => ({}),
    pollUiActions() {},
    refreshAllDeploymentHealth: async () => {},
    _isWebTunnelSession: () => false,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    console: { warn() {} },
  });
  context.window = context;
  vm.runInContext(between('// Auto-Refresh', 'async function refreshCodeProcesses'), context);
  return {
    calls,
    context,
    renders,
    fullFetches: () => fullFetches,
    setStatusResponse(next) { statusResponse = structuredClone(next); },
  };
}

test('Prompt #6634 unchanged routine epochs fetch only status and perform no render', async () => {
  const status = [{ slug: 'orbit', path: 'C:/Orbit', current_prompt: null }];
  const harness = makeRefreshHarness(status);
  await Promise.all([
    harness.context.refresh({ routine: true }),
    harness.context.refresh({ routine: true }),
  ]);

  // Lane B evolved the routine epoch: one constant-cost revision probe, then
  // (revision not yet seen) one shared snapshot request. Concurrent epochs
  // still share a single in-flight request.
  assert.deepEqual(harness.calls, ['/status/revision', '/status'], 'concurrent routine epochs must share one request');
  assert.equal(harness.fullFetches(), 0);
  assert.deepEqual(harness.renders, { sidebar: 0, footer: 0, all: 0 });

  // A later unchanged epoch is probe-only: the full snapshot is never rebuilt
  // or downloaded while the semantic revision is unchanged.
  harness.calls.length = 0;
  await harness.context.refresh({ routine: true });
  assert.deepEqual(harness.calls, ['/status/revision'], 'unchanged epochs must stay probe-only');
});

test('Prompt #6634 manual refresh retains the authoritative fetchAll path', async () => {
  const harness = makeRefreshHarness([]);
  await harness.context.refresh();
  assert.equal(harness.fullFetches(), 1);
  assert.deepEqual(harness.calls, []);
});

test('Prompt #6634 an older routine response cannot overwrite a newer authoritative refresh', async () => {
  const original = [{ slug: 'orbit', path: 'C:/Orbit', current_prompt: null }];
  const harness = makeRefreshHarness(original);
  let releaseStatus;
  harness.context.safeFetch = url => {
    harness.calls.push(url);
    return new Promise(resolve => { releaseStatus = resolve; });
  };

  const routine = harness.context.refresh({ routine: true });
  await Promise.resolve();
  // Lane B: the routine epoch's first request is the revision probe. Resolve
  // it as unknown-shape so the epoch proceeds to the full snapshot request.
  releaseStatus(null);
  await new Promise(resolve => setImmediate(resolve));
  await harness.context.refresh();
  releaseStatus([{ ...original[0], current_prompt: { number: 6634 } }]);
  await routine;

  assert.equal(harness.context.state.statuses[0].current_prompt, null);
  assert.deepEqual(harness.renders, { sidebar: 1, footer: 1, all: 0 }, 'only the manual refresh renders');
});
