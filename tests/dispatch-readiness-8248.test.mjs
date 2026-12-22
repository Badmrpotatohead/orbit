import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
function fn(name) {
  const start = source.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, name);
  const rest = source.slice(start);
  const end = rest.slice(1).search(/\n(?:async )?function /);
  return end < 0 ? rest : rest.slice(0, end + 1);
}
function harness() {
  const st = { currentVersion: '1.2.2', selectedVersion: '1.2.3', readinessRequest: 0, readiness: null };
  const calls = [];
  let renders = 0;
  const panel = { getAttribute: () => 'demo' };
  const context = vm.createContext({
    AbortSignal,
    _pbState: () => st, _pbSelectedVersion: () => st.selectedVersion,
    _pbPanelEl: () => panel, _pbRenderBuilds: () => renders++,
    document: { getElementById: () => null },
    _pbFetchJson: (url, options) => new Promise((resolve, reject) => calls.push({ url, options, resolve, reject })),
    esc: value => String(value).replaceAll('<', '&lt;'), escJsAttr: String,
    _pbBtn: (label, _icon, handler, _color, disabled) => `<button ${disabled ? 'disabled' : ''} onclick="${handler}">${label}</button>`,
  });
  vm.runInContext(readFileSync(new URL('../src/modules/dispatch-presentation.js', import.meta.url), 'utf8') + '\n' + [fn('_pbLaneReadinessBlocker'), fn('_pbRenderReleaseTestsControl'), fn('_pbReadinessBlocked'), fn('_pbRefreshReadiness'), fn('_pbRenderReadiness'), fn('pdBuildsSetVersion'), fn('pdBuildsBuildAll'), fn('pdBuildsStartBuild'), fn('pdBuildsRunReleaseTests')].join('\n'), context);
  return { st, calls, context, renders: () => renders };
}

test('readiness fails closed for unknown, pending, blocked, syncing and stale versions', () => {
  const { st, context } = harness();
  const blocked = () => context._pbReadinessBlocked('card');
  assert.equal(blocked(), true);
  st.readiness = { version: '1.2.3', ready: true, blockers: [] };
  assert.equal(blocked(), false);
  st.readinessPending = true; assert.equal(blocked(), true);
  st.readinessPending = false; st.syncMasterPending = true; assert.equal(blocked(), true);
  st.syncMasterPending = false; st.readiness.blockers = [{ code: 'release_source_ahead' }]; assert.equal(blocked(), true);
  st.readiness.blockers = []; st.selectedVersion = '1.2.4'; assert.equal(blocked(), true);
});

test('rapid version edits coalesce, stale replies cannot enable dispatch, errors remain blocked', async () => {
  const { st, calls, context } = harness();
  const first = context._pbRefreshReadiness('card', 'demo');
  st.selectedVersion = '1.2.4';
  const middle = context._pbRefreshReadiness('card', 'demo');
  st.selectedVersion = '1.2.5';
  const last = context._pbRefreshReadiness('card', 'demo');
  assert.equal(calls.length, 1);
  calls[0].resolve({ ready: true, blockers: [] });
  await first; await middle;
  assert.equal(context._pbReadinessBlocked('card'), true);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /version=1.2.5$/);
  calls[1].reject(new Error('network unavailable'));
  await last;
  assert.equal(context._pbReadinessBlocked('card'), true);
  assert.equal(st.readiness.blockers[0].action.type, 'retry');
  const retry = context._pbRefreshReadiness('card', 'demo');
  calls[2].resolve({ ready: true, blockers: [] }); await retry;
  assert.equal(context._pbReadinessBlocked('card'), false);
});

test('blocked programmatic dispatch cannot reach version recording or build start', async () => {
  const { context, st } = harness();
  for (const code of ['source_not_current', 'release_checkout_dirty', 'release_source_ahead', 'release_branch_mismatch', 'version_record_failed', 'version_already_published', 'release_tests_failed']) {
    st.readiness = { version: '1.2.3', ready: false, blockers: [{ code }] };
    await context.pdBuildsBuildAll('card', 'demo');
    assert.equal(st.buildAllPending, undefined);
  }
});

test('blocker copy and remedies are escaped and rendered together', () => {
  const { context, st } = harness();
  st.readiness = { version: '1.2.3', blockers: [{ code: 'version_record_failed', message: '<dirty file>', action: { type: 'set_version', label: 'Use 1.2.4', version: '1.2.4' } }] };
  const html = context._pbRenderReadiness('card', 'demo', st, 'red');
  assert.match(html, /cannot use this version/);
  assert.doesNotMatch(html, /dirty file|version_record_failed/);
  assert.equal(context.OrbitDispatchPresentation.describe('version_record_failed').action, 'version');
});

test('remote unknown and blocked states affect only their targets; ready peers remain buildable', () => {
  const { context, st } = harness();
  const local = { source: 'local', state: 'active', targetId: 'win' };
  const mac = { source: 'remote', state: 'active', targetId: 'mac', node: { nodeId: 'mac', nodeLabel: 'Mac' } };
  st.lanes = [local, mac];
  for (const state of ['unknown', 'blocked', 'ready']) {
    st.readiness = { version: '1.2.3', nodes: 'mac', ready: true, blockers: [], remote: [{ nodeId: 'mac', nodeLabel: 'Mac', state, blockers: state === 'ready' ? [] : [{ message: 'Update this node.' }] }] };
    assert.equal(context._pbReadinessBlocked('card'), false);
    assert.equal(context._pbLaneReadinessBlocker(st, local), null);
    assert.equal(!!context._pbLaneReadinessBlocker(st, mac), state !== 'ready');
    const html = context._pbRenderReadiness('card', 'demo', st, 'var(--parchment-red)');
    assert.match(html, state === 'ready' ? /Everything is ready/ : /could not be checked/);
    assert.doesNotMatch(html, /#[\da-f]{3,8}\b/i);
  }
});

test('release test control renders the shared select, theme variables and helper button', () => {
  const { context, st } = harness();
  st.lanes = [{ source: 'remote', node: { nodeId: 'mac', nodeLabel: 'Mac <office>' } }];
  const html = context._pbRenderReleaseTestsControl('card', 'demo', st, 'var(--parchment-red)', false);
  assert.match(html, /Run release tests on/);
  assert.match(html, /class="mt-select-wrap"/);
  assert.match(html, /class="mt-select mt-mono"/);
  assert.match(html, /This machine/);
  assert.match(html, /Mac &lt;office>/);
  assert.match(html, /<button.*Run release tests/);
  assert.doesNotMatch(html, /#[\da-f]{3,8}\b/i);
});

test('Build all starts local targets while excluding old, timed out or offline peers', async () => {
  for (const peerState of ['unknown', 'blocked', 'ready', 'offline']) {
    const { context, st } = harness();
    const local = { source: 'local', state: 'active', targetId: 'win', platform: 'win' };
    const mac = { source: 'remote', state: peerState === 'offline' ? 'offline' : 'active', targetId: 'mac', platform: 'mac', node: { nodeId: 'mac', nodeLabel: 'Mac' } };
    const lanes = [local, mac], starts = [];
    st.lanes = lanes;
    st.readiness = { version: '1.2.3', ready: true, blockers: [], remote: [{ nodeId: 'mac', state: peerState, blockers: [{ message: 'Peer diagnostic' }] }] };
    context._pbPanelEl = () => null;
    context._pbBuildsConfig = () => ({});
    context._pbRefreshNodes = async () => peerState !== 'offline';
    context._pbResolveLanes = () => lanes;
    context._pbFetchJson = async () => ({ ok: true });
    context._pbStartLaneBuild = async (_key, _slug, lane) => { starts.push(lane.targetId); return {}; };
    context._pbStartFailureForLane = (lane, error) => ({ target: lane.targetId, ...error });
    await context.pdBuildsBuildAll('card', 'demo');
    assert.deepEqual(starts, peerState === 'ready' ? ['win', 'mac'] : ['win']);
    assert.equal(st.buildStartFailures.length, peerState === 'ready' ? 0 : 1);
    if (peerState !== 'ready') assert.match(st.buildStartFailures[0].message, /Mac/);
    assert.equal(st.buildAllPending, false);
  }
});

test('HTTP abort settles checking and allows a later retry', async () => {
  const { context, st, calls } = harness();
  const controller = new AbortController();
  context.AbortSignal = { timeout: () => controller.signal };
  const pending = context._pbRefreshReadiness('card', 'demo');
  assert.equal(st.readinessPending, true);
  calls[0].options.signal.addEventListener('abort', () => calls[0].reject(new Error('Readiness request timed out')));
  controller.abort();
  await pending;
  assert.equal(st.readinessPending, false);
  assert.equal(st.readinessFlight, null);
  assert.match(st.readiness.blockers[0].message, /timed out/);
  const retry = context._pbRefreshReadiness('card', 'demo');
  calls[1].resolve({ ready: true, blockers: [] });
  await retry;
  assert.equal(context._pbReadinessBlocked('card'), false);
});

test('an untouched default adopts the next free patch from readiness; edited versions stay chosen', async () => {
  const { context, st, calls } = harness();
  const check = context._pbRefreshReadiness('card', 'demo');
  calls[0].resolve({ ready: false, blockers: [{ code: 'version_already_published', action: { type: 'set_version', version: '1.2.7' } }] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(st.selectedVersion, '1.2.7');
  assert.equal(calls.length, 2);
  calls[1].resolve({ ready: true, blockers: [] }); await check;
  assert.equal(st.readiness.version, '1.2.7');
  st.versionEdited = true;
  const edited = context._pbRefreshReadiness('card', 'demo');
  calls[2].resolve({ ready: false, blockers: [{ code: 'version_already_published', action: { type: 'set_version', version: '1.2.8' } }] });
  await edited;
  assert.equal(st.selectedVersion, '1.2.7');
  assert.equal(calls.length, 3);
});

test('single-target dispatch cannot switch to an unchecked peer after the roster refresh', async () => {
  const { context, st } = harness();
  const lane = { source: 'remote', state: 'active', targetId: 'mac', node: { nodeId: 'old', nodeLabel: 'Old Mac' } };
  st.lanes = [lane];
  st.readiness = { remote: [{ nodeId: 'old', state: 'ready' }] };
  context._pbPanelEl = () => null;
  context._pbRefreshNodes = async () => true;
  context._pbBuildsConfig = () => ({});
  context._pbResolveLanes = () => [{ ...lane, node: { nodeId: 'new', nodeLabel: 'New Mac' } }];
  context._pbStartFailureForLane = (_lane, error) => error;
  context._pbStartLaneBuild = () => assert.fail('unchecked peer must never be dispatched');
  await context.pdBuildsStartBuild('card', 'demo', 'mac');
  assert.match(st.buildStartFailures[0].message, /New Mac readiness unknown/);
});

test('manual release-test click waits for the chosen node then refreshes readiness exactly once', async () => {
  const { context, st, calls } = harness();
  context.document.getElementById = id => id.startsWith('pb-tests-node-') ? { value: 'mac-node-id' } : null;
  st.readiness = { version: '1.2.3', ready: true, blockers: [] };
  const pending = context.pdBuildsRunReleaseTests('card', 'demo');
  assert.equal(context._pbReadinessBlocked('card'), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/release/tests/demo');
  assert.equal(JSON.parse(calls[0].options.body).nodeId, 'mac-node-id');
  await context.pdBuildsRunReleaseTests('card', 'demo');
  assert.equal(calls.length, 1, 'duplicate click does not launch another gate');
  calls[0].resolve({ ok: true });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/release\/readiness\/demo/);
  calls[1].resolve({ ready: false, blockers: [{ code: 'release_tests_failed' }] });
  await pending;
  assert.equal(st.releaseTestsPending, false);
  assert.equal(context._pbReadinessBlocked('card'), true);
});

test('a changed remote target blocks itself without invalidating local readiness', () => {
  const { st, context } = harness();
  st.readiness = { version: '1.2.3', ready: true, blockers: [], nodes: 'mac-a' };
  st.lanes = [{ source: 'remote', node: { nodeId: 'mac-a' } }];
  assert.equal(context._pbReadinessBlocked('card'), false);
  st.lanes[0].node.nodeId = 'mac-b';
  assert.equal(context._pbReadinessBlocked('card'), false);
  assert.ok(context._pbLaneReadinessBlocker(st, st.lanes[0]));
});

test('only explicit lifecycle events request readiness and both build-all controls stay disabled', () => {
  assert.match(fn('loadPdBuildsContent'), /await _pbRefreshReadiness/);
  assert.match(fn('pdBuildsSetVersion'), /_pbRefreshReadiness/);
  assert.match(fn('pdBuildsSyncMaster'), /finally[\s\S]*await _pbRefreshReadiness/);
  assert.doesNotMatch(fn('_pbRefreshReadiness'), /setTimeout|setInterval/);
  const polling = source.slice(source.indexOf('async function _pbLoadBuilds('), source.indexOf('async function loadPdBuildsContent('));
  assert.doesNotMatch(polling, /_pbRefreshReadiness|\/release\/readiness/);
  const card = readFileSync(new URL('../src/modules/dispatch-release-card.js', import.meta.url), 'utf8');
  assert.match(card, /await pdBuildsCheckAgain/);
  assert.match(card, /\['ready', 'stopped'\]\.includes\(view.kind\)\) await pdBuildsBuildAll/);
  const routes = readFileSync(new URL('../src/routes/release.js', import.meta.url), 'utf8');
  assert.match(routes, /app.get\('\/release\/readiness\/:project'[\s\S]*?runWithGitLane\('interactive'/);
});

test('all inline classic dashboard scripts parse', () => {
  let count = 0;
  for (const match of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc\s*=|type\s*=\s*["'](?:module|application\/)/i.test(match[1])) continue;
    new vm.Script(match[2]); count++;
  }
  assert.ok(count > 0);
});
