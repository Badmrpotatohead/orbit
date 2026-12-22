import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { extractFunction } from './helpers/source-function.mjs';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(
  path.join(root, 'src/modules/pipeline-item-contract.js'),
  'utf8',
);
const storeSource = fs.readFileSync(
  path.join(root, 'src/modules/pipeline-store.js'),
  'utf8',
);
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimer(callback, delay) {
      const id = nextId++;
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      const end = now + ms;
      while (true) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= end)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        timers.delete(id);
        now = timer.at;
        timer.callback();
      }
      now = end;
    },
  };
}

test('the cursor holds structural renders while inside the Pipeline and releases 3s after it leaves', () => {
  const dom = new JSDOM('<div id="pipeline"></div>', { runScripts: 'outside-only' });
  dom.window.document.hasFocus = () => true;
  dom.window.eval(extractFunction(pipelineSource, '_rpCreatePipelineInteractionRenderHold'));
  const clock = createFakeClock();
  const released = [];
  const hold = dom.window._rpCreatePipelineInteractionRenderHold({
    leaveReleaseMs: 3_000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onRelease: (request) => released.push(request),
  });
  const container = dom.window.document.getElementById('pipeline');
  hold.bind(container);

  container.dispatchEvent(new dom.window.Event('pointerenter'));
  assert.equal(hold.defer({ reason: 'poll-1' }), true);
  assert.equal(hold.defer({ reason: 'sse-latest', latest: true }), true);
  clock.advance(60_000);
  assert.equal(released.length, 0, 'a cursor parked in the Pipeline keeps holding; there is no quiet timeout or ceiling');

  container.dispatchEvent(new dom.window.Event('pointerleave'));
  clock.advance(2_999);
  assert.equal(released.length, 0);
  clock.advance(1);
  assert.deepEqual(JSON.parse(JSON.stringify(released)), [{
    reason: 'sse-latest',
    latest: true,
    interactionRelease: true,
  }]);
  assert.equal(hold.snapshot().active, false);
});

test('manual refresh is an immediate override and overlay-only updates are never held', () => {
  const context = vm.createContext({ console });
  context.globalThis = context;
  vm.runInContext(extractFunction(pipelineSource, '_rpCreatePipelineInteractionRenderHold'), context);
  const clock = createFakeClock();
  const released = [];
  const dom = new JSDOM('<div id="pipeline"></div>');
  dom.window.document.hasFocus = () => true;
  const hold = context._rpCreatePipelineInteractionRenderHold({
    leaveReleaseMs: 3_000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onRelease: (request) => released.push(request),
  });
  const container = dom.window.document.getElementById('pipeline');
  hold.bind(container);

  container.dispatchEvent(new dom.window.Event('pointerenter'));
  assert.equal(hold.defer({ reason: 'background-transition' }), true);
  assert.equal(hold.defer({ reason: 'reducer-expansion', overlayOnly: true }), false);
  assert.equal(hold.release('manual-refresh', { flush: false }), true);
  clock.advance(20_000);
  assert.deepEqual(released, []);
  assert.equal(hold.defer({ reason: 'user-refresh-hold', force: true }), false);
});

test('canonical keys survive queue, project/prompt, and outbound identity variants', () => {
  const context = vm.createContext({ console });
  context.globalThis = context;
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  const contract = context.OrbitPipelineItemContract;
  const store = context.OrbitPipelineStore;

  assert.equal(contract.pipelineRenderKey({ queue_row_id: '0007' }), 'queue:7');
  assert.equal(store.syntheticRenderKey({ queueRowId: 7 }), 'queue:7');
  assert.equal(
    contract.pipelineRenderKey({ projectName: 'Orbit Alpha', prompt_number: '42/a' }),
    'prompt:Orbit%20Alpha:42%2Fa',
  );
  assert.equal(
    store.syntheticRenderKey({ project: 'Orbit Alpha', promptNumber: '42/a' }),
    'prompt:Orbit%20Alpha:42%2Fa',
  );
  assert.equal(store.syntheticRenderKey({ _outbound: true, id: 'outbound-remote/8' }), 'outbound:remote%2F8');
  assert.equal(store.syntheticRenderKey({ promptId: 'remote/8', _outbound: true }), 'outbound:remote%2F8');

  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [{ queue_row_id: '0007', project_name: 'Orbit', prompt_number: 7, status: 'running' }],
  });
  const overlay = store.reduceOverlay(store.createOverlayState(), {
    type: 'SET_EXPANDED',
    renderKey: 'queue:7',
    expanded: true,
    now: 1,
  });
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [{ queueRowId: 7, project: 'Orbit', promptNumber: 7, status: 'verifying' }],
  });
  assert.equal(state.order[0], 'queue:7');
  assert.equal(overlay.entries['queue:7'].expanded, true);
});

test('card identity compatibility resolves every variant to one canonical reducer item', () => {
  const context = vm.createContext({ console });
  context.globalThis = context;
  context._rpPipelineData = [{
    id: 'orbit-77',
    renderKey: 'queue:902',
    queueRowId: 902,
    project: 'orbit',
    promptNumber: 77,
  }];
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineCardStateKey'), context);
  vm.runInContext(extractFunction(pipelineSource, '_rpPipelineResolveCardIdentity'), context);

  for (const identity of ['queue:902', '902', 'orbit-77', 'orbit:77', 'prompt:orbit:77', '77']) {
    assert.equal(context._rpPipelineResolveCardIdentity(identity)?.renderKey, 'queue:902', identity);
  }

  context._rpPipelineData.push({
    id: 'other-77',
    renderKey: 'queue:903',
    queueRowId: 903,
    project: 'other',
    promptNumber: 77,
  });
  assert.equal(context._rpPipelineResolveCardIdentity('77'), null, 'ambiguous bare prompt numbers fail closed');
  assert.equal(context._rpPipelineResolveCardIdentity('other:77')?.renderKey, 'queue:903');
});

test('polling follows operator visibility without making the panel DOM the ingestion owner', () => {
  const refresh = extractFunction(pipelineSource, 'rpPipelineRefresh');
  assert.match(refresh, /window\._rpOperatorCanSeeWindow/);
  assert.match(refresh, /document\.hidden !== true/);
  assert.match(refresh, /return _rpPipelineRefreshHidden\(mutationOptions\)/);
  assert.match(pipelineSource, /async function _rpPipelineRefreshHidden/);
  assert.match(refresh, /const list = document\.getElementById\('rp-pipeline-list'\)/);
  assert.match(refresh, /if \(list\) _rpEnsurePipelineInteractionTracking\(list\);\s*else _rpCleanupPipelineInteractionTracking\(\);/);
  assert.doesNotMatch(refresh, /if \(!list\)\s*return/);
  assert.match(refresh, /_rpRetireClearedQueuePauseItems\(_rpPauseItems\)/);
});

test('pipeline return paints the current store before starting a new fetch', () => {
  const context = vm.createContext({ console });
  context.globalThis = context;
  context._rpPipelineData = [{ renderKey: 'queue:91' }];
  context._rightPanels = ['pipeline'];
  context._rpPipelineStartTimer = null;
  context._rpPipelineTimer = null;
  context._rpPipelineTimerMs = 0;
  context.POLL_OFFSET_RP_PIPELINE = 250;
  context.__calls = [];
  context.stopRpPipelinePolling = () => context.__calls.push('stop');
  context._rpOperatorCanSeeWindow = () => true;
  context._rpPipelineSurfaceIsActive = () => true;
  context.rpPipelineRender = (options) => context.__calls.push(['render', options]);
  context.restoreQueueLedgerState = () => context.__calls.push('ledger');
  context.rpPipelineRefresh = () => context.__calls.push('refresh');
  context._rpPipelineDesiredIntervalMs = () => 5_000;
  context.setTimeout = () => 1;
  context.setInterval = () => 2;
  vm.runInContext(extractFunction(dashboardSource, 'startRpPipelinePolling'), context);

  context.startRpPipelinePolling();

  assert.deepEqual(JSON.parse(JSON.stringify(context.__calls)), [
    'stop',
    ['render', { force: true, reason: 'pipeline-return' }],
    'ledger',
    'refresh',
  ]);
});

test('Phase 5 tripwires keep ingestion unconditional and remove the orphaned focus-refresh authority', () => {
  assert.doesNotMatch(
    extractFunction(pipelineSource, '_rpPipelineScheduleReconcile'),
    /_rpPipelineInteractionRenderHold(?:\?\.)?\.defer/,
    'section reconciliation must keep information flowing while motion is held',
  );
  assert.match(
    extractFunction(pipelineSource, 'rpPipelineRender'),
    /_rpPipelineInteractionRenderHold\.defer\(\{ \.\.\.mutationOptions, fullRender: true \}\)/,
  );
  assert.match(
    extractFunction(pipelineSource, '_rpPipelineDispatchOverlay'),
    /_rpPipelineScheduleReconcile\(\{[\s\S]*?overlayOnly: true,[\s\S]*?affectedKeys:/,
  );
  assert.match(pipelineSource, /release\('manual-refresh', \{ flush: false \}\)/);
  assert.doesNotMatch(
    pipelineSource,
    /_rpPipelinePendingRefresh|_rpPipelineQueueFocusedRefresh|_rpPipelineIsFocused|_rpPipelineFocusDebug/,
  );
  assert.doesNotMatch(
    dashboardSource,
    /setInterval\(\(\) => \{ if \(document\.hidden\) return; rpPipelineRefresh/,
  );
  assert.doesNotMatch(
    extractFunction(dashboardSource, 'toggleRightPanel'),
    /stopRpPipelinePolling\(\)/,
  );
  assert.doesNotMatch(
    extractFunction(dashboardSource, 'closeRightPanel'),
    /stopRpPipelinePolling\(\)/,
  );
  assert.match(
    extractFunction(pipelineSource, 'rpPipelineRefresh'),
    /if \(list\) _rpEnsurePipelineInteractionTracking\(list\);[\s\S]*?_cachedSafeFetch/,
  );
});

test('a project-level synthetic card keeps a removable identity instead of the fold-together sentinel', () => {
  const context = vm.createContext({ console });
  context.globalThis = context;
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  const contract = context.OrbitPipelineItemContract;

  // The queue-pause card has no queue row, coordinator, outbound, draft, session,
  // sourceId or prompt number — it used to fall through to 'synthetic:unidentified'.
  // That sentinel deliberately folds every collision into ONE record, so the
  // reconciler could not match the node back to its item and could not remove it
  // when the pause cleared. Observed 2026-08-14: a stale-stash pause card outlived
  // the stash, survived refresh AND a full Orbit restart, while the server
  // correctly reported paused:false with no concern on any row.
  const pauseCard = {
    id: 'queue-pause-orbit',
    project: 'orbit',
    status: 'paused',
    syntheticType: 'queue-pause',
  };
  assert.equal(contract.pipelineRenderKey(pauseCard), 'queue-pause:queue-pause-orbit');
  assert.notEqual(contract.pipelineRenderKey(pauseCard), 'synthetic:unidentified');

  // Distinct projects must not collapse onto one another.
  assert.notEqual(
    contract.pipelineRenderKey(pauseCard),
    contract.pipelineRenderKey({ ...pauseCard, id: 'queue-pause-worldgen', project: 'worldgen' }),
  );

  // The identity is immutable: status, ordering and time must not move it.
  assert.equal(
    contract.pipelineRenderKey({ ...pauseCard, status: 'running', time: '2026-08-14T23:23:05.691Z' }),
    'queue-pause:queue-pause-orbit',
  );

  // Ids needing escaping stay unambiguous.
  assert.equal(
    contract.pipelineRenderKey({ id: 'queue-pause-a/b', syntheticType: 'queue pause' }),
    'queue%20pause:queue-pause-a%2Fb',
  );

  // Identities that already resolve are untouched, and the sentinel still exists
  // for items that genuinely carry no identity at all.
  assert.equal(contract.pipelineRenderKey({ queue_row_id: '0007', syntheticType: 'queue-pause', id: 'x' }), 'queue:7');
  assert.equal(contract.pipelineRenderKey({ status: 'paused' }), 'synthetic:unidentified');
  assert.equal(contract.pipelineRenderKey({ syntheticType: 'queue-pause' }), 'synthetic:unidentified');
});

test('a cleared queue-pause latch is retired explicitly, because omission never deletes', () => {
  const context = vm.createContext({ console });
  context.globalThis = context;
  vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
  vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
  const store = context.OrbitPipelineStore;

  const pauseItem = {
    id: 'queue-pause-orbit',
    project: 'orbit',
    projectName: 'Orbit',
    status: 'paused',
    description: 'A stale Orbit stash needs attention',
    syntheticType: 'queue-pause',
  };
  let state = store.reducePipeline(store.createPipelineState(), {
    type: 'POLL_SNAPSHOT',
    items: [{ queue_row_id: '0007', project_name: 'Orbit', prompt_number: 7, status: 'running' }, pauseItem],
  });
  const pauseKey = 'queue-pause:queue-pause-orbit';
  assert.ok(state.itemsByKey[pauseKey], 'the synthetic latch card enters state');

  // THE TRAP: #5912 makes absence from a snapshot mean "not mentioned", never
  // "deleted". A 'paused' card is non-terminal, so no terminal SSE transition
  // retires it either. So once the server clears the latch and the generator
  // stops emitting it, a plain snapshot RETAINS it — forever. This assertion
  // documents the retention on purpose: it is why an explicit retirement exists.
  state = store.reducePipeline(state, {
    type: 'POLL_SNAPSHOT',
    items: [{ queue_row_id: '0007', project_name: 'Orbit', prompt_number: 7, status: 'running' }],
  });
  assert.ok(
    state.itemsByKey[pauseKey],
    'omission alone must NOT delete — if this ever fails, #5912 changed and the explicit retirement needs review',
  );

  // The client generates these cards, so the client is authoritative about their
  // disappearance and says so with the REMOVE_ITEM the store already provides.
  state = store.reducePipeline(state, { type: 'REMOVE_ITEM', renderKey: pauseKey });
  assert.equal(state.itemsByKey[pauseKey], undefined, 'the cleared latch is gone from state');
  assert.ok(!state.order.includes(pauseKey), 'and gone from render order');
  assert.ok(state.itemsByKey['queue:7'], 'the real queue row is untouched');
});

test('the poll path retires cleared pause latches and scopes the retirement to its own cards', () => {
  const pipelineSource = fs.readFileSync(
    path.join(process.cwd(), 'src', 'modules', 'pipeline.js'),
    'utf8',
  );
  // The generated items must be captured and handed to the retirement pass —
  // pushing them into the snapshot without it is what stranded the card.
  assert.match(pipelineSource, /_rpRetireClearedQueuePauseItems\(_rpPauseItems\)/);
  assert.match(pipelineSource, /function _rpRetireClearedQueuePauseItems\(liveItems\)/);
  // Scope guard: only this module's own synthetic keys may ever be retired, so a
  // real queue row can never be deleted by this path.
  const fn = pipelineSource.slice(
    pipelineSource.indexOf('function _rpRetireClearedQueuePauseItems'),
    pipelineSource.indexOf('function _rpQueuePausePipelineItems'),
  );
  assert.match(fn, /key\.startsWith\('queue-pause:'\)/);
  assert.match(fn, /syntheticType !== 'queue-pause'/);
  assert.match(fn, /type: 'REMOVE_ITEM'/);
});
