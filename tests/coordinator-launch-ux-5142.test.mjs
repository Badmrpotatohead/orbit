import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const projectRoot = resolve(import.meta.dirname, '..');
const coordinatorSource = readFileSync(resolve(projectRoot, 'src/modules/coordinator.js'), 'utf8');
const pipelineSource = readFileSync(resolve(projectRoot, 'src/modules/pipeline.js'), 'utf8');
const queueSource = readFileSync(resolve(projectRoot, 'src/queue.js'), 'utf8');
const serverSource = readFileSync(resolve(projectRoot, 'src/server.js'), 'utf8');

function sourceSection(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function makeClassList() {
  const values = new Set();
  return {
    add: (...names) => names.forEach(name => values.add(name)),
    remove: (...names) => names.forEach(name => values.delete(name)),
    contains: name => values.has(name),
  };
}

function makeElement(id, { visible = true, role = null, ariaModal = null } = {}) {
  return {
    id,
    hidden: false,
    innerHTML: '',
    style: { display: visible ? 'block' : 'none', visibility: 'visible', opacity: '1' },
    classList: makeClassList(),
    getAttribute(name) {
      if (name === 'role') return role;
      if (name === 'aria-modal') return ariaModal;
      if (name === 'aria-hidden') return null;
      return null;
    },
    getClientRects() {
      return this.style.display === 'none' || this.hidden ? [] : [{}];
    },
  };
}

function createCoordinatorFixture({ hidden = false, blockingModal = null } = {}) {
  const listeners = new Map();
  const timers = [];
  const navigations = [];
  const refreshes = [];
  let nextTimerId = 1;
  const toast = makeElement('coord-toast-slide', { visible: false });
  const dot = makeElement('coord-attn-dot');
  const button = makeElement('coord-mode-btn-coord');
  const elements = new Map([[toast.id, toast], [dot.id, dot], [button.id, button]]);
  if (blockingModal) elements.set(blockingModal.id, blockingModal);

  const document = {
    hidden,
    getElementById: id => elements.get(id) || null,
    querySelectorAll(selector) {
      if (!blockingModal) return [];
      if (selector.startsWith('#') && selector.slice(1) === blockingModal.id) return [blockingModal];
      if (selector === '[role="dialog"][aria-modal="true"]'
          && blockingModal.getAttribute('role') === 'dialog'
          && blockingModal.getAttribute('aria-modal') === 'true') return [blockingModal];
      return [];
    },
    addEventListener(type, handler) {
      listeners.set(type, handler);
    },
  };

  const context = vm.createContext({
    console,
    Date,
    JSON,
    Number,
    Set,
    String,
    document,
    window: {
      getComputedStyle: element => ({
        display: element.style.display || 'block',
        visibility: element.style.visibility || 'visible',
        opacity: element.style.opacity || '1',
      }),
    },
    requestAnimationFrame: callback => callback(),
    setTimeout(callback, delay) {
      const timer = { id: nextTimerId++, callback, delay, cleared: false };
      timers.push(timer);
      return timer.id;
    },
    clearTimeout(id) {
      const timer = timers.find(candidate => candidate.id === id);
      if (timer) timer.cleared = true;
    },
    COORD_CK: {
      surface: '#fff', border: '#ddd', shadowCard: 'none', sans: 'sans', text: '#222',
      amber: '#964', yellow: '#ba2', amberHi: '#743', textDim: '#888', textHi: '#111',
      glow: 'none', mono: 'mono',
    },
    esc: value => String(value),
    _coordGate1Icon: () => '',
    _coordModeAttentionReason: job => job.status === 'pending_gate1' ? 'Plan review needed' : 'Ready to merge',
    _coordModeNeedsAttention: job => job.status === 'pending_gate1' || job.status === 'pending_gate2',
    _coordModeSyncTabs: () => {},
    coordPanelRefresh: () => refreshes.push(true),
    enterCoordinatorMode: id => {
      navigations.push(id);
      context._coordModeActive = true;
      context._coordModeJobId = id;
    },
  });

  vm.runInContext(`
    var _coordModeKnownGateJobs = new Set();
    var _coordModeHandledReadyJobs = new Set();
    var _coordModeToastTimer = null;
    var _coordModeToastJobId = null;
    var _coordModeActive = false;
    var _coordModeJobId = null;
    var _coordPanelData = [];
    ${sourceSection(coordinatorSource, 'function _coordModeCanonicalJobId', '// ESC key handler for Coordinator Mode')}
    this.__api = {
      handle: _coordModeHandlePlanReviewReady,
      poll: _coordModeCheckForGateChanges,
      hasBlockingUi: _coordModeHasBlockingUi,
    };
  `, context);

  return {
    api: context.__api,
    context,
    document,
    listeners,
    navigations,
    refreshes,
    timers,
    toast,
    dot,
  };
}

test('live coordinator-ready auto-opens once while polling never auto-opens', () => {
  const fixture = createCoordinatorFixture();
  fixture.api.handle({ coordinatorId: 41, queueRowId: 9001, project: 'orbit' });
  assert.deepEqual(fixture.navigations, [41], 'focused live delivery opens Gate 1');
  assert.equal(fixture.refreshes.length, 1, 'live delivery refreshes coordinator data');

  fixture.api.handle({ coordinatorId: '41', queueRowId: 9001, project: 'orbit' });
  assert.deepEqual(fixture.navigations, [41], 'numeric/string replay does not navigate twice');

  const pollingFixture = createCoordinatorFixture();
  pollingFixture.api.poll([{ id: 42, title: 'polled', status: 'pending_gate1' }]);
  assert.deepEqual(pollingFixture.navigations, [], 'ordinary polling only notifies');
  assert.match(pollingFixture.toast.innerHTML, /ready for your review/);
});

test('hidden live delivery keeps toast persistent until the document becomes visible', () => {
  const fixture = createCoordinatorFixture({ hidden: true });
  fixture.api.handle({ coordinatorId: 51, project: 'orbit' });
  assert.deepEqual(fixture.navigations, [], 'hidden dashboard never steals focus');
  assert.equal(fixture.timers.some(timer => timer.delay === 12000 && !timer.cleared), false, 'hidden toast starts no dismissal countdown');
  assert.equal(fixture.dot.classList.contains('visible'), true, 'attention dot remains visible');

  fixture.document.hidden = false;
  fixture.listeners.get('visibilitychange')();
  assert.equal(fixture.timers.some(timer => timer.delay === 12000 && !timer.cleared), true, 'dismissal countdown starts once visible');
});

test('visible blocking UI suppresses live navigation without queuing a delayed open', () => {
  const modal = makeElement('project-settings-modal-overlay', { visible: true, role: 'dialog', ariaModal: 'true' });
  const fixture = createCoordinatorFixture({ blockingModal: modal });
  assert.equal(fixture.api.hasBlockingUi(), true);
  fixture.api.handle({ coordinatorId: 61, project: 'orbit' });
  assert.deepEqual(fixture.navigations, []);
  assert.equal(fixture.dot.classList.contains('visible'), true);

  modal.style.display = 'none';
  assert.equal(fixture.api.hasBlockingUi(), false, 'hidden modal roots do not block');
  for (const timer of fixture.timers.filter(candidate => !candidate.cleared)) timer.callback();
  fixture.api.handle({ coordinatorId: '61', project: 'orbit' });
  assert.deepEqual(fixture.navigations, [], 'closing the modal and replaying the event does not delayed-open');
});

test('coordinator spawner metadata fails closed and both density modes render the handoff', () => {
  const helperSection = sourceSection(
    pipelineSource,
    'function _rpCoordinatorSpawnerInfo',
    'function _rpFindPipelineItemByQueueRowId',
  );
  const helperContext = {
    Date,
    Number,
    _rpCoordinatorMetadataFromItem: item => {
      if (item.metadata && typeof item.metadata === 'object') return item.metadata;
      try { return JSON.parse(item.metadata); } catch { return null; }
    },
  };
  vm.runInNewContext(`${helperSection}; this.helper = _rpCoordinatorSpawnerInfo;`, helperContext);
  const valid = { metadata: { coordinatorLaunch: { role: 'spawner', coordinatorId: '72', createdAt: '2026-07-14T12:00:00.000Z' } } };
  assert.equal(helperContext.helper(valid), 72);
  assert.equal(helperContext.helper({ metadata: { coordinatorLaunch: { role: 'child', coordinatorId: 72, createdAt: valid.metadata.coordinatorLaunch.createdAt } } }), null);
  assert.equal(helperContext.helper({ metadata: { coordinatorLaunch: { role: 'spawner', coordinatorId: '72);alert(1)', createdAt: valid.metadata.coordinatorLaunch.createdAt } } }), null);
  assert.equal(helperContext.helper({ metadata: { coordinatorLaunch: { role: 'spawner', coordinatorId: 72, createdAt: 'not-a-date' } } }), null);

  const cardSource = sourceSection(pipelineSource, 'function _rpCardHtml(item)', 'function _rpCoordinatorCardHtml(item)');
  assert.match(cardSource, /label: 'COORDINATOR'/);
  assert.match(cardSource, /This prompt became coordinator job #\$\{_coordinatorSpawnerId\} and is waiting for plan review\./);
  assert.match(cardSource, /Review plan/);
  assert.match(cardSource, /enterCoordinatorMode\(\$\{_coordinatorSpawnerId\}\)/);
  assert.match(cardSource, /const _canReplayTerminal = !_coordinatorSpawnerId/);
  assert.match(cardSource, /const _replayButtonHtml = _coordinatorSpawnerId\s*\? _coordinatorReviewActionHtml/);
  assert.match(cardSource, /const _basicReplayHtml = _coordinatorSpawnerId/);
  assert.match(cardSource, /\$\{_basicReplayHtml\}/, 'basic density includes the primary action');
  assert.match(cardSource, /\$\{_replayButtonHtml\}/, 'advanced density includes the primary action');
  assert.match(cardSource, /if \(_coordinatorSpawnerId\) \{\s*actionBtns = '';/, 'spawner bypasses Retry actions');
  assert.match(cardSource, /label: 'SUPERSEDED'/, 'malformed metadata retains plain terminal fallback');
});

test('queue linkage is one transaction and server emits row update before live ready', () => {
  const helperSource = sourceSection(
    queueSource,
    'export function linkCoordinatorSpawnerAndRetire',
    'export function markNeedsInput',
  );
  assert.match(helperSource, /const run = d\.transaction/);
  assert.match(helperSource, /metadata\.coordinatorLaunch = \{[\s\S]*role: 'spawner'/);
  assert.match(helperSource, /SET metadata = \?,[\s\S]*status = 'superseded'[\s\S]*completed_at = COALESCE/);
  assert.match(helperSource, /AND coordinator_id IS NULL/);
  assert.ok(helperSource.indexOf('run();') < helperSource.indexOf('_broadcastQueueChanged('), 'queue broadcast happens after transaction commit');

  const shortCircuit = sourceSection(serverSource, '// â”€â”€ Coordinator short-circuit', '// â”€â”€ Sandbox Mode Phase 1c');
  const linkIndex = shortCircuit.indexOf('linkCoordinatorSpawnerAndRetire(row.id, _coordResult.coordinatorId)');
  const queueUpdatedIndex = shortCircuit.indexOf("broadcastDeployEvent({ type: 'queue-updated'");
  const readyIndex = shortCircuit.indexOf("broadcastDeployEvent({ type: 'coordinator-ready'");
  assert.ok(linkIndex >= 0 && linkIndex < queueUpdatedIndex && queueUpdatedIndex < readyIndex, 'link, queue-updated, coordinator-ready ordering is fixed');
  assert.match(shortCircuit.slice(readyIndex, readyIndex + 240), /queueRowId: row\.id/);
});
