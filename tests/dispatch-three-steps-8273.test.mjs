import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const dashboard = read('src/dashboard.html');
const presentation = read('src/modules/dispatch-presentation.js');
const card = read('src/modules/dispatch-release-card.js');
function fn(name) {
  const start = dashboard.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, name);
  const rest = dashboard.slice(start);
  const end = rest.slice(1).search(/\n(?:async )?function |\nconst _PB_/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}
const escape = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
function harness() {
  const st = {
    currentVersion: '2.163.70', selectedVersion: '2.163.71', builds: [],
    lanes: [
      { targetId: 'win-installer', platform: 'win', source: 'local', state: 'active', node: { nodeId: 'local' }, config: {} },
      { targetId: 'mac-dmg', platform: 'mac', source: 'remote', state: 'active', node: { nodeId: 'mac' }, config: {} },
    ],
    readiness: { version: '2.163.71', ready: true, blockers: [], warnings: [], remote: [{ nodeId: 'mac', state: 'ready', blockers: [] }] },
  };
  const panel = { innerHTML: '', firstElementChild: null, style: { setProperty() {} }, querySelector: () => null };
  const context = vm.createContext({
    esc: escape, escJsAttr: escape, _pbState: () => st, _pbPanelEl: () => panel,
    _pbPlatformIcon: platform => platform === 'mac' ? 'laptop_mac' : 'desktop_windows',
    _pbPlatformName: platform => platform === 'win' ? 'Windows' : 'Mac',
    _pbTargetLabel: key => key, _pbBuildKey: build => String(build?.id || ''),
    _pbPublishState: build => build?.publish_state || 'none',
    _pbCanPruneArtifacts: () => false, _pbIsRemoteBuild: build => build?.source === 'remote', _pbSigningOutcomeLines: () => '', _pbVisibleVersionRecordNotices: () => [],
    _pbStoreMobileTargetIds: () => ['store'], _pbGitHubReleasesUrl: () => 'https://example.com/releases',
    _pbRenderReleaseTestsControl: () => '<label>Run release tests on <select></select></label><button onclick="pdBuildsRunReleaseTests()">Run release tests</button>',
    _pbRenderHistoryRow: () => '', _pbRenderLiveLogs: () => '<pre>raw log</pre>',
    _PB_HISTORY_GRID_CSS: '', _PB_HISTORY_COLUMNS: [],
    document: { getElementById: () => null },
  });
  vm.runInContext(presentation + '\n' + card + '\n' + ['_pbBtn', '_pbIcon', '_pbSectionLabel', '_pbNodeBadge', '_pbDispatchCardHeader', '_pbNextVersion', '_pbRenderLane', '_pbLaneReadinessBlocker', '_pbRelativeTime'].map(fn).join('\n'), context);
  context._pbSelectedVersion = () => st.selectedVersion;
  const config = { displayName: 'Orbit', targets: { 'win-installer': {}, 'mac-dmg': {} } };
  const render = () => context._pbRenderReleaseCard('card', 'orbit', st, config, 'var(--parchment-purple)');
  function row(index, status = 'succeeded') {
    const lane = st.lanes[index];
    return { id: String(index + 1), target: lane.targetId, platform: lane.platform, source: lane.source, sourceNodeId: lane.node.nodeId, version: st.selectedVersion, status, verify_result: status === 'succeeded' ? 'passed' : 'failed' };
  }
  return { st, context, render, row, panel };
}
function mainOf(html) {
  return html.split('<details data-pb-advanced')[0];
}
function buildAllButton(html) {
  const match = mainOf(html).match(/<button data-pb-build-all[\s\S]*?<\/button>/);
  assert.ok(match, 'build-all button is on the main card');
  return match[0];
}
function visibleText(html) {
  return html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}
const scenarios = [
  ['starting', h => { h.st.currentVersion = ''; h.st.selectedVersion = ''; h.st.error = 'err is not defined'; }, 'starting', 0, 'Orbit is starting…'],
  ['ready', () => {}, 'ready', 1, 'Build Windows + Mac 2.163.71'],
  ['blocked by a remote node', h => { h.st.readiness.remote[0] = { nodeId: 'mac', state: 'unknown', blockers: [{ code: 'remote_readiness_failed', message: '{"raw":true}' }] }; }, 'blocked', 2, 'The Mac could not be checked'],
  ['blocked by local source', h => { h.st.readiness.blockers = [{ code: 'release_checkout_dirty', message: 'raw stack trace' }]; }, 'blocked', 2, 'The Windows computer has unsaved edits'],
  ['blocked by a stale failing release-test result', h => { h.st.readiness.remote[0] = { nodeId: 'mac', state: 'blocked', tests: { stale: true, failed: 1 }, blockers: [{ code: 'release_tests_failed' }] }; }, 'blocked', 2, 'Run tests on the Mac'],
  ['building', h => { h.st.builds = [h.row(0, 'preparing'), h.row(1, 'running')]; }, 'building', 0, 'Cancel release'],
  ['one platform failed', h => { h.st.builds = [h.row(0), { ...h.row(1, 'failed'), failure_reason: 'UNBASELINED FAILURE: raw npm output' }]; }, 'failed', 1, 'See what failed'],
  ['both built', h => { h.st.builds = [h.row(0), h.row(1)]; }, 'built', 1, 'Publish 2.163.71'],
  ['publish in progress', h => { h.st.builds = [h.row(0), h.row(1)]; h.st.publishing = true; }, 'publishing', 0, 'Publishing this release'],
];
for (const [name, prepare, kind, primaries, expected] of scenarios) {
  test(`render ${name}: one current action, plain copy, all advanced actions`, () => {
    const h = harness(); prepare(h);
    const html = h.render();
    const main = html.split('<details data-pb-advanced')[0];
    assert.equal(h.context.OrbitDispatchPresentation.state(h.st, h.st.selectedVersion).kind, kind);
    assert.equal((html.match(/data-pb-action="primary"/g) || []).length, primaries);
    assert.match(main, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    const text = main.replace(/<[^>]*>/g, ' ');
    assert.doesNotMatch(text, /\b(?:relay|preflight|baseline|baselined|worktree|master|npm)\b|sync state|UNBASELINED|raw stack|raw log|err is not defined/i);
    assert.match(html, /<details data-pb-advanced\s+ontoggle/);
    assert.match(html, /<details data-pb-fullLog/);
    assert.match(html, /Build only/);
    for (const capability of ['pdBuildsSyncMaster', 'pdBuildsPruneArtifacts', 'pdBuildsOpenSettings', 'pdBuildsRunReleaseTests', 'pdBuildsRetryBuildStatus', '_pbOpenExternal']) assert.ok(html.includes(capability), capability);
    if (kind !== 'building') for (const capability of ['pdBuildsStartBuild', 'pdBuildsPrivateInstallers', 'pdBuildsBuildAllRelease', 'pdBuildsRetryFailed']) assert.ok(html.includes(capability), capability);
    if (['ready', 'stopped', 'checking', 'blocked'].includes(kind)) assert.match(main, /data-pb-build-all/);
    else assert.doesNotMatch(main, /data-pb-build-all/);
  });
}

test('build-all stays on the main card, disabled while checking or blocked, and calls pdBuildsRelease when ready or stopped', async () => {
  const ready = harness();
  const readyButton = buildAllButton(ready.render());
  assert.match(readyButton, /Build Windows \+ Mac 2\.163\.71/);
  assert.match(readyButton, /data-pb-action="primary"/);
  assert.match(readyButton, /font-size:15px/);
  assert.doesNotMatch(readyButton, /\sdisabled(?:\s|>)/);
  assert.match(readyButton, /onclick="pdBuildsRelease\('card','orbit'\)"/);
  const calls = [];
  ready.context.pdBuildsRelease = async () => calls.push('release');
  await ready.context.pdBuildsRelease('card', 'orbit');
  ready.st.builds = [ready.row(0, 'cancelled'), ready.row(1, 'cancelled')];
  assert.equal(ready.context.OrbitDispatchPresentation.state(ready.st, ready.st.selectedVersion).kind, 'stopped');
  const stoppedButton = buildAllButton(ready.render());
  assert.match(stoppedButton, /Build Windows \+ Mac 2\.163\.71/);
  assert.doesNotMatch(stoppedButton, /\sdisabled(?:\s|>)/);
  assert.match(stoppedButton, /onclick="pdBuildsRelease\('card','orbit'\)"/);
  await vm.runInContext(stoppedButton.match(/onclick="([^"]*)"/)[1], ready.context);
  assert.deepEqual(calls, ['release', 'release']);

  const checking = harness();
  checking.st.readinessPending = true;
  const checkingHtml = checking.render();
  const checkingMain = mainOf(checkingHtml);
  const checkingButton = buildAllButton(checkingHtml);
  assert.equal(checking.context.OrbitDispatchPresentation.state(checking.st, checking.st.selectedVersion).kind, 'checking');
  assert.match(checkingButton, /disabled/);
  assert.match(checkingButton, /Checking computers…/);
  assert.match(checkingButton, /onclick=""/);
  assert.match(checkingMain, /Check again/);
  assert.doesNotMatch(checkingMain, /<details data-pb-advanced/);

  const blocked = harness();
  blocked.st.readiness.blockers = [{ code: 'release_tests_failed' }];
  const blockedHtml = blocked.render();
  const blockedMain = mainOf(blockedHtml);
  const blockedButton = buildAllButton(blockedHtml);
  const blockedActions = blockedMain.match(/<div data-pb-release-actions[\s\S]*?<\/div>/)[0];
  assert.equal(blocked.context.OrbitDispatchPresentation.state(blocked.st, blocked.st.selectedVersion).kind, 'blocked');
  assert.match(blockedButton, /disabled/);
  assert.match(blockedButton, /Build Windows \+ Mac 2\.163\.71/);
  assert.match(blockedButton, /onclick=""/);
  assert.match(blockedActions, /The Windows computer has not tested the latest code|Release tests failed on the Windows computer/);
  assert.match(blockedActions, /Check again/);
  assert.match(blockedActions, /Run tests on Windows/);
  assert.ok(blockedActions.indexOf('data-pb-build-all') < blockedActions.indexOf('Check again'));
  assert.ok(blockedActions.indexOf('Check again') < blockedActions.indexOf('data-pb-release-sentence'));

  ready.st.builds = [];
  ready.st.lanes = [ready.st.lanes[0]];
  assert.match(buildAllButton(ready.render()), /Build Windows 2\.163\.71/);
  assert.doesNotMatch(buildAllButton(ready.render()), /Mac/);
  ready.st.lanes = [{ targetId: 'mac-dmg', platform: 'mac', source: 'remote', state: 'active', node: { nodeId: 'mac' }, config: {} }];
  assert.match(buildAllButton(ready.render()), /Build Mac 2\.163\.71/);
});

test('version input and bump buttons stay visible, and Change version focuses that input', () => {
  const h = harness();
  const html = h.render();
  const main = mainOf(html);
  assert.match(main, /data-pb-version-row[\s\S]*Version[\s\S]*id="pb-version-card"[\s\S]*Patch[\s\S]*Minor[\s\S]*Major[\s\S]*Live now: Not available yet/);
  assert.match(main, /\[data-pb-version-row\] input\{[^}]*font:700 18px/);
  assert.match(main, /pdBuildsSetVersion\('card',this\.value\)/);
  assert.doesNotMatch(html, /versionEditorOpen|pdBuildsShowVersion|data-pb-version-editor|Change next version|Next version/);
  assert.doesNotMatch(main, />change</);
  assert.match(fn('_pbRefreshReadiness'), /getElementById\(`pb-version-\$\{cKey\}`\)/);
  assert.match(fn('_pbRefreshReadiness'), /setSelectionRange/);
  h.st.readiness.blockers = [{ code: 'invalid_version' }];
  const blocked = mainOf(h.render());
  assert.match(blocked, /id="pb-version-card"/);
  assert.match(blocked, /Change version/);
  assert.match(blocked, /pdBuildsFocusVersion\('card','orbit'\)/);
  const input = { focused: false, selected: false, focus() { this.focused = true; }, select() { this.selected = true; } };
  h.context.document.getElementById = id => id === 'pb-version-card' ? input : null;
  h.context.pdBuildsFocusVersion('card', 'orbit');
  assert.equal(input.focused, true);
  assert.equal(input.selected, true);
});

test('static light and dark render: ready, checking and blocked use theme tokens', t => {
  const tokens = read('src/theme-tokens.css');
  const light = tokens.slice(tokens.indexOf(':root {'), tokens.indexOf(':root.dark'));
  const dark = tokens.slice(tokens.indexOf(':root.dark'));
  const cases = [
    ['ready', () => {}],
    ['checking', h => { h.st.readinessPending = true; }],
    ['blocked', h => { h.st.readiness.remote[0] = { nodeId: 'mac', state: 'unknown', blockers: [{ code: 'remote_readiness_failed' }] }; }],
  ];
  for (const [name, prepare] of cases) {
    const h = harness();
    prepare(h);
    const html = mainOf(h.render());
    const text = visibleText(html);
    t.diagnostic(`light+dark ${name}: ${text}`);
    assert.match(text, name === 'checking' ? /Checking computers…/ : /Build Windows \+ Mac 2\.163\.71/);
    assert.match(text, /Version/);
    assert.match(text, /Patch/);
    assert.match(text, /Live now:/);
    if (name === 'blocked') assert.match(text, /The Mac could not be checked/);
    if (name === 'ready') assert.match(html, /onclick="pdBuildsRelease\('card','orbit'\)"/);
    const used = [...html.matchAll(/var\((--parchment-[\w-]+)\)/g)].map(match => match[1]);
    assert.ok(used.length > 5, name);
    for (const token of new Set(used)) {
      assert.ok(light.includes(`${token}:`), `light ${name} ${token}`);
      assert.ok(dark.includes(`${token}:`), `dark ${name} ${token}`);
    }
  }
});

test('producer inventory: every readiness, refusal, build outcome and publish check has a sentence', t => {
  const { context } = harness();
  const codes = new Set();
  const producers = [
    'src/routes/release.js', 'src/modules/release-provenance.js', 'src/dispatch-release-tests.js',
    'scripts/lib/release-test-results.mjs', 'src/modules/build-runner.js', 'src/modules/release-command.js',
    'src/modules/remote-build-client.js', 'src/modules/publish-runner.js', 'src/modules/private-build-source.js',
  ];
  for (const path of producers) {
    const source = read(path);
    for (const match of source.matchAll(/\b(?:code|typedError|cancellationCode)\s*:\s*['"]([\w-]+)['"]|\.(?:code|cancellationCode)\s*\|\|\s*['"]([\w-]+)['"]|\b(?:code|cancellationCode)\s*=\s*['"]([\w-]+)['"]|new CommandEngineError\(['"]([\w-]+)['"]/g)) codes.add(match.slice(1).find(Boolean));
  }
  const outcomes = read('src/direct-command-engine.js').match(/const TERMINAL_OUTCOMES = new Set\(\[([\s\S]*?)\]\)/)[1];
  const transfers = read('src/modules/fetched-artifact-availability.js').match(/export const ARTIFACT_FETCH_CODES = Object.freeze\(\{([\s\S]*?)\}\)/)[1];
  for (const source of [outcomes, transfers]) for (const match of source.matchAll(/'([\w-]+)'/g)) codes.add(match[1]);
  for (const match of read('src/modules/publish-runner.js').matchAll(/key:\s*'([\w-]+)'/g)) codes.add('check_' + match[1]);
  for (const match of read('src/modules/release-command.js').matchAll(/reasonCodes:\s*\[\s*'([\w-]+)'/g)) {
    // Successful detector evidence cannot be a refusal; disabled reasons can.
    if (!['project_node_script_artifact_path', 'trusted_package_json_detector', 'project_node_script', 'package_json_script', 'explicit_shell_approved'].includes(match[1])) codes.add(match[1]);
  }
  t.diagnostic(`${codes.size} producer codes mapped`);
  assert.ok(codes.size > 80, 'inventory reads the actual producers');
  const missing = [...codes].filter(code => !Object.hasOwn(context.OrbitDispatchPresentation.messages, code));
  assert.deepEqual(missing, [], 'new producer codes require an explicit mapping');
  for (const code of codes) {
    const detail = context.OrbitDispatchPresentation.describe(code, 'The Mac');
    assert.ok(detail.text.toLowerCase().includes('the mac'), code);
    assert.doesNotMatch(detail.text, /\b(?:relay|preflight|baseline|worktree|master|npm)\b|sync state/i);
  }
});

test('previous and wrong-computer results cannot become this release; starting masks same-version failures', () => {
  const h = harness();
  h.st.builds = [{ ...h.row(0, 'failed'), version: '2.163.69' }, { ...h.row(1, 'failed'), sourceNodeId: 'different-mac' }];
  assert.equal(h.context.OrbitDispatchPresentation.state(h.st, h.st.selectedVersion).kind, 'ready');
  h.st.builds = [h.row(0, 'failed')];
  h.st.buildAllStarting = new Set(['win-installer', 'mac-dmg']);
  assert.equal(h.context.OrbitDispatchPresentation.state(h.st, h.st.selectedVersion).kind, 'building');
  assert.doesNotMatch(h.render().split('<details data-pb-advanced')[0], /failed|See what failed/i);
});

test('reopening Dispatch follows an existing live release and excludes finished previous releases', () => {
  for (const status of ['running', 'failed']) {
    const h = harness();
    h.st.currentVersion = '2.163.71';
    h.st.selectedVersion = '2.163.72';
    h.st.builds = [{ ...h.row(0, status), version: '2.163.71' }];
    h.context._pbBuildsCapability = () => ({ enabled: true });
    h.context._pbBuildsConfig = () => ({ targets: {} });
    h.context._pbResolveLanes = () => h.st.lanes;
    h.context._pbIsLiveBuild = h.context.OrbitDispatchPresentation.live;
    h.context.getProjectColorHex = () => 'var(--parchment-purple)';
    vm.runInContext(fn('_pbRenderBuilds'), h.context);
    h.context._pbRenderBuilds('card', 'orbit', h.panel);
    assert.equal(h.st.selectedVersion, status === 'running' ? '2.163.71' : '2.163.72');
    const main = h.panel.innerHTML.split('<details data-pb-advanced')[0];
    if (status === 'running') assert.match(main, /Cancel release/);
    else assert.doesNotMatch(main, /See what failed/);
  }
});

test('Release checks again before Build all, and a remote refusal stops the release', async () => {
  const h = harness(), calls = [];
  h.context._pbRefreshReadiness = async () => calls.push('check');
  h.context.pdBuildsBuildAll = async () => calls.push('build');
  await h.context.pdBuildsRelease('card', 'orbit');
  assert.deepEqual(calls, ['check', 'build']);
  calls.length = 0;
  h.st.readiness.remote[0].state = 'unknown';
  await h.context.pdBuildsRelease('card', 'orbit');
  assert.deepEqual(calls, ['check']);
});

test('a stopped release can restart after checks; a fresh remote refusal prevents that retry', async () => {
  const h = harness(), calls = [];
  h.st.builds = [h.row(0, 'cancelled'), h.row(1, 'cancelled')];
  h.context._pbRefreshReadiness = async () => calls.push('check');
  h.context.pdBuildsBuildAll = async () => calls.push('build');
  assert.equal(h.context.OrbitDispatchPresentation.state(h.st, h.st.selectedVersion).kind, 'stopped');
  await h.context.pdBuildsRelease('card', 'orbit');
  assert.deepEqual(calls, ['check', 'build']);
  calls.length = 0;
  h.st.readiness.remote[0].state = 'unknown';
  await h.context.pdBuildsRelease('card', 'orbit');
  assert.deepEqual(calls, ['check']);
  assert.equal(h.context.OrbitDispatchPresentation.state(h.st, h.st.selectedVersion).kind, 'blocked');
});

test('failure action opens the first failing lines and fetches its finished build log inside Advanced', async () => {
  const h = harness();
  h.st.builds = [{ ...h.row(1, 'failed'), failure_reason: 'setup\nUNBASELINED FAILURE: broken.test.js\nError: detail' }];
  h.context._pbRenderBuilds = () => {};
  const requests = [];
  h.context._pbBuildSourceNodeId = () => 'mac';
  h.context.fetch = async url => { requests.push(url); return { ok: true, text: async () => 'Full failed output <raw>' }; };
  await h.context.pdBuildsShowFailure('card', 'orbit');
  assert.equal(h.st.advancedOpen, true);
  assert.equal(h.st.fullLogOpen, true);
  assert.equal(h.st.failureExcerpt, 'UNBASELINED FAILURE: broken.test.js\nError: detail');
  const html = h.render();
  assert.ok(html.indexOf('data-pb-first-failure') > html.indexOf('<details data-pb-fullLog'));
  assert.deepEqual(requests, ['/release/remote-build/mac/2/tail?lines=200']);
  assert.ok(html.indexOf('Full failed output &lt;raw>') > html.indexOf('<details data-pb-fullLog'));
});

test('real notes review stays secondary; raw review errors stay inside the full log', () => {
  const h = harness();
  vm.runInContext(read('src/modules/release-notes-panel.js'), h.context);
  h.st.builds = [h.row(0), h.row(1)];
  const notes = h.context.rnState('card');
  notes.target = 'win-installer';
  notes.error = 'release_notes_required: npm failed {"trace":true}';
  const html = h.render();
  const main = html.split('<details data-pb-advanced')[0];
  assert.equal((html.match(/data-pb-action="primary"/g) || []).length, 1);
  assert.match(main, /Release notes could not be updated/);
  assert.doesNotMatch(main, /release_notes_required|npm|trace/);
  assert.ok(html.indexOf('release_notes_required') > html.indexOf('<details data-pb-fullLog'));
});

test('Advanced keeps cancel available for an older live build and private installers', () => {
  const h = harness();
  h.st.lanes[0].build = { ...h.row(0, 'running'), version: '2.163.69' };
  const html = h.render();
  assert.match(html, /pdBuildsCancelBuild/);
  assert.match(html.split('<details data-pb-advanced')[0], /Build Windows \+ Mac 2\.163\.71/);
});

test('a new start refusal masks an older successful row for the same version', () => {
  const h = harness();
  h.st.builds = [{ ...h.row(0), started_at: '2026-01-01T01:00:00Z' }, h.row(1)];
  h.st.buildStartFailures = [{ target: 'win-installer', code: 'local_build_start_failed', failedAt: '2026-01-01T02:00:00Z' }];
  assert.equal(h.context.OrbitDispatchPresentation.state(h.st, h.st.selectedVersion).kind, 'blocked');
  assert.equal(h.context.OrbitDispatchPresentation.currentRows(h.st, h.st.selectedVersion)[0].row, undefined);
  assert.match(h.context.OrbitDispatchPresentation.describe('__proto__').text, /build stopped/);
});

test('publication checks the current build, deduplicates clicks and respects a version edit', async () => {
  const h = harness();
  h.st.builds = [h.row(0), h.row(1)];
  const calls = [];
  let settle;
  h.context.pdBuildsSelectBuild = () => { calls.push('checks'); return new Promise(resolve => { settle = resolve; }); };
  h.context._pbRenderBuilds = () => {};
  h.context.pdBuildsPublishSelected = () => calls.push('publish');
  const pending = h.context.pdBuildsPublishRelease('card', 'orbit');
  await h.context.pdBuildsPublishRelease('card', 'orbit');
  assert.deepEqual(calls, ['checks']);
  h.st.preflight = { ok: true };
  h.st.selectedVersion = '2.163.72';
  settle(); await pending;
  assert.deepEqual(calls, ['checks']);
  assert.equal(h.st.publishing, false);
});

test('slot data unavailable during startup never displays an exception', () => {
  const source = read('src/modules/slot-capacity.js');
  const fn = source.slice(source.indexOf('  async function refreshSlug('), source.indexOf('  async function refreshVisible('));
  assert.match(fn, /Orbit is starting…/);
  assert.doesNotMatch(fn, /esc\(error.message/);
});

test('saved version warnings retain per-notice dismissal inside the full log', () => {
  const h = harness();
  h.context._pbVisibleVersionRecordNotices = () => [{ key: 'warning-1', message: 'raw saved diagnostic' }];
  const html = h.render();
  assert.ok(html.indexOf('data-dispatch-provenance-notice') > html.indexOf('<details data-pb-fullLog'));
  assert.match(html, /pdBuildsDismissProvenanceNotice/);
  assert.doesNotMatch(html.split('<details data-pb-advanced')[0], /raw saved diagnostic/);
});

test('light and dark static review: all new styles resolve through theme tokens, no new timers', () => {
  assert.doesNotMatch(card, /#[\da-f]{3,8}\b|\brgba?\(/i);
  assert.doesNotMatch(card + presentation, /setInterval|setTimeout|requestAnimationFrame/);
  const tokens = read('src/theme-tokens.css');
  for (const token of new Set(card.match(/--parchment-[\w-]+(?=\))/g))) assert.ok(tokens.includes(token + ':'), token);
  for (const token of ['surface', 'surface-high', 'surface-low', 'text-high', 'text-muted-accessible', 'border', 'green-a13', 'green-a30', 'red-a10', 'red-a25', 'amber-a10', 'amber-a25']) {
    assert.ok(tokens.split(`--parchment-${token}:`).length >= 3, `${token} has light and dark definitions`);
  }
  assert.doesNotMatch(fn('_pbRenderBuilds'), /_pbRenderDrawer|_pbRenderReadiness|_pbNightlyReleaseStatusLine|_pbRenderBuildStartFailures/);
  assert.doesNotMatch(fn('_pbRenderLane'), /failure_reason|verify_output|buildCommand|_pbStatusStep/);
  for (const match of dashboard.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!/\bsrc\s*=|type\s*=\s*["'](?:module|application\/)/i.test(match[1])) new vm.Script(match[2]);
  }
  new vm.Script(card); new vm.Script(presentation);
});

test('#8454 a building release names the one pinned commit both computers build', () => {
  const h = harness();
  h.st.builds = [h.row(0, 'preparing'), h.row(1, 'running')];
  h.st.pinnedCommit = '0123456789abcdef0123456789abcdef01234567';
  const text = h.context.OrbitDispatchPresentation.state(h.st, h.st.selectedVersion).text;
  assert.match(text, /Windows and Mac both build this exact commit: 0123456\./);
  h.st.pinnedCommit = null;
  h.st.builds = [{ ...h.row(0, 'preparing'), version_commit: 'f'.repeat(40) }, { ...h.row(1, 'running'), version_commit: 'f'.repeat(40) }];
  assert.match(h.context.OrbitDispatchPresentation.state(h.st, h.st.selectedVersion).text, /exact commit: fffffff\./);
});

test('#8454 the edited-file warning names the file and does not block', () => {
  const h = harness();
  h.st.readiness.warnings = [{ code: 'release_checkout_edits', files: ['context/core/orbit-reference-delta.md'], message: 'raw' }];
  const view = h.context.OrbitDispatchPresentation.state(h.st, h.st.selectedVersion);
  assert.equal(view.kind, 'ready');
  assert.match(view.text, /unsaved edits in context\/core\/orbit-reference-delta\.md\. They do not change what gets built/);
});

test('#8455 release-health line sits above Build, shows each state, and never disables Build', () => {
  const cases = [
    [{ kind: 'passing', text: 'Release tests passing on abcdef1', at: new Date(Date.now() - 3 * 3600_000).toISOString() }, /Release tests passing on abcdef1 · 3h ago/, 'green'],
    [{ kind: 'failing', text: '2 failing on abcdef1, first broken by #7995', at: new Date(Date.now() - 120_000).toISOString() }, /2 failing on abcdef1, first broken by #7995 · 2m ago/, 'red'],
    [{ kind: 'couldnt_run', text: "Couldn't run: Linked Git probe runtime check failed.", at: new Date().toISOString() }, /Couldn(?:'|&#39;)t run: Linked Git probe runtime check failed\. · 0s ago/, 'amber-high'],
  ];
  for (const [health, expected, ink] of cases) {
    const h = harness();
    h.st.releaseHealth = health;
    // Even a failing current-commit result in readiness is a warning, not a blocker.
    h.st.readiness.warnings = health.kind === 'failing' ? [{ code: 'release_tests_failed' }] : [];
    const html = h.render();
    const main = mainOf(html);
    assert.match(visibleText(main), expected);
    assert.match(main, new RegExp(`data-pb-release-health="${health.kind}"[^>]*color:var\\(--parchment-${ink}\\)`));
    assert.ok(main.indexOf('data-pb-release-health') < main.indexOf('data-pb-build-all'), 'line is above the Build button');
    assert.equal(h.context.OrbitDispatchPresentation.state(h.st, h.st.selectedVersion).kind, 'ready');
    assert.doesNotMatch(buildAllButton(html), /\sdisabled(?:\s|>)/);
    assert.match(buildAllButton(html), /onclick="pdBuildsRelease\('card','orbit'\)"/);
  }
  const absent = harness();
  assert.doesNotMatch(mainOf(absent.render()), /data-pb-release-health/);
});
