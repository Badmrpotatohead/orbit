import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(name) {
  const start = dashboard.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} should exist`);
  let depth = 0;
  let bodyStarted = false;
  for (let index = start; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') {
      depth += 1;
      bodyStarted = true;
    } else if (dashboard[index] === '}') {
      depth -= 1;
      if (bodyStarted && depth === 0) return dashboard.slice(start, index + 1);
    }
  }
  throw new Error(`Could not extract ${name}`);
}

const functionNames = [
  '_pbNormalizeNodePlatform',
  '_pbBuildSourceNodeId',
  '_pbBuildSourceLabel',
  '_pbBuildIdentity',
  '_pbBuildKey',
  '_pbBuildIdentityAliases',
  '_pbSameBuildIdentity',
  '_pbIsRemoteBuild',
  '_pbIsLiveBuild',
  '_pbNormalizeBuildRow',
  '_pbSortBuildRows',
  '_pbMergeBuilds',
  '_pbBuildStatusLabel',
  '_pbSameBuildNode',
  '_pbVisibleBuildStartFailures',
  '_pbBuildLogCanStream',
  '_pbBuildLogHeading',
  '_pbPlatformName',
  '_pbTargetLabel',
  '_pbBuildLogPlaceholder',
  '_pbRenderLiveLogs',
];

function createContext() {
  const context = vm.createContext({
    esc: value => String(value ?? ''),
    _pbRelativeTime: value => ({
      '2026-08-27T10:52:00.000Z': '22m ago',
      '2026-08-27T10:57:00.000Z': '17m ago',
      '2026-08-27T11:00:00.000Z': '14m ago',
    })[value] || 'recently',
    _PB_LOG_GRID_STYLE: '<style>[data-pb-live-log-grid]{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}@media(max-width:900px){[data-pb-live-log-grid]{grid-template-columns:minmax(0,1fr)}}</style>',
    _pbLiveLogBlock: (label, attrs, text, placeholder) => `<log label="${label}" ${attrs}>${text || placeholder}</log>`,
  });
  vm.runInContext(functionNames.map(extractFunction).join('\n'), context);
  return context;
}

test('exact observed local + undispatched remote + stale failure state renders two honest panes', () => {
  const context = createContext();
  vm.runInContext(`
    const persistedLocal = _pbNormalizeBuildRow({
      id: 48080,
      project: 'orbit',
      status: 'running',
      target_node_id: 'pc-node',
      started_at: '2026-08-27T11:00:00.000Z',
    }, { nodeId: 'pc-node', nodeLabel: 'Orbit PC', isLocal: true });
    const activeLocal = _pbNormalizeBuildRow({
      id: 48080,
      project: 'orbit',
      status: 'running',
      started_at: '2026-08-27T11:00:00.000Z',
    }, { nodeId: 'local', nodeLabel: 'This machine', isLocal: true });
    const remote = _pbNormalizeBuildRow({
      id: 731,
      project: 'orbit',
      status: 'running',
      started_at: '2026-08-27T10:57:00.000Z',
    }, { nodeId: 'mac-node', nodeLabel: 'ORBIT-CHRISS-MAC-MINI.LOCAL', isLocal: false });
    const state = {
      localBuilds: [persistedLocal],
      legacyMobileBuilds: [],
      remoteBuilds: [remote],
      activeBuilds: { [_pbBuildKey(activeLocal)]: activeLocal },
      streamableLogKeys: new Set(),
      nodeLogs: { [_pbBuildKey(activeLocal)]: 'pid:48080\\nreal Windows output' },
      buildStartFailures: [{
        nodeId: 'mac-node',
        node: 'ORBIT-CHRISS-MAC-MINI.LOCAL',
        target: 'mac',
        failedAt: '2026-08-27T10:52:00.000Z',
      }],
      selectedBuildKey: null,
      selectedBuild: null,
    };
    _pbMergeBuilds(state);
    result = { builds: state.builds, html: _pbRenderLiveLogs('fixture', state) };
  `, context);

  assert.equal(context.result.builds.length, 2, 'one local build and one remote build should remain after merging');
  assert.equal(context.result.builds.filter(build => Number(build.id) === 48080).length, 1, 'the local active/history aliases must merge into one build');
  assert.equal((context.result.html.match(/<log /g) || []).length, 2, 'the exact state should render exactly two panes');
  assert.match(context.result.html, /This machine · Running build #48080 · started 14m ago/);
  assert.match(context.result.html, /pid:48080/);
  assert.match(context.result.html, /ORBIT-CHRISS-MAC-MINI\.LOCAL · Running build #731 · started 17m ago/);
  assert.match(context.result.html, /Running on ORBIT-CHRISS-MAC-MINI\.LOCAL — output is not streamed to this machine\./);
  assert.doesNotMatch(context.result.html, /Waiting for build output|Start failed|never started/);
});

test('self-build UUID and legacy numeric id resolve to one local key', () => {
  const context = createContext();
  vm.runInContext(`
    const persisted = _pbNormalizeBuildRow({
      id: 1788097262294866,
      self_build_id: 'e65654db-cc4f-4ecf-add9-281685513669',
      project: 'orbit',
      status: 'running',
    }, { nodeId: 'local', nodeLabel: 'This machine', isLocal: true });
    const active = _pbNormalizeBuildRow({
      buildId: 'e65654db-cc4f-4ecf-add9-281685513669',
      legacyBuildId: 1788097262294866,
      project: 'orbit',
      status: 'running',
    }, { nodeId: 'local', nodeLabel: 'This machine', isLocal: true });
    const state = {
      localBuilds: [persisted],
      legacyMobileBuilds: [],
      remoteBuilds: [],
      activeBuilds: { [_pbBuildKey(active)]: active },
      selectedBuildKey: null,
      selectedBuild: null,
    };
    _pbMergeBuilds(state);
    result = {
      key: _pbBuildKey(active),
      builds: state.builds,
    };
  `, context);

  assert.equal(context.result.key, 'local:1788097262294866');
  assert.equal(context.result.builds.length, 1);
});

test('a start failure with no newer build remains visible and useful', () => {
  const context = createContext();
  vm.runInContext(`
    const state = {
      builds: [],
      streamableLogKeys: new Set(),
      nodeLogs: {},
      buildStartFailures: [{
        nodeId: 'mac-node',
        node: 'Mac Mini',
        target: 'mac',
        failedAt: '2026-08-27T10:52:00.000Z',
      }],
    };
    result = _pbRenderLiveLogs('fixture', state);
  `, context);

  assert.match(context.result, /Start failed · Mac Mini · mac · 22m ago/);
  assert.match(context.result, /No output — this dispatch never started on Mac Mini\./);
});

test('render-time key dedup remains defensive when duplicate rows reach the pane renderer', () => {
  const context = createContext();
  vm.runInContext(`
    const duplicate = {
      id: 48080,
      status: 'running',
      source: 'local',
      sourceNodeId: 'local',
      sourceNodeLabel: 'This machine',
      started_at: '2026-08-27T11:00:00.000Z',
      _pbKey: 'local:48080',
    };
    result = _pbRenderLiveLogs('fixture', {
      builds: [duplicate, { ...duplicate }],
      streamableLogKeys: new Set(),
      nodeLogs: { 'local:48080': 'pid:48080' },
      buildStartFailures: [],
    });
  `, context);

  assert.equal((context.result.match(/<log /g) || []).length, 1);
  assert.equal((context.result.match(/pid:48080/g) || []).length, 1);
});

test('two live build keys render as two columns with computer and target headings', () => {
  const context = createContext();
  vm.runInContext(`
    const windows = { id: 1, status: 'running', source: 'local', sourceNodeId: 'pc-node', sourceNodeLabel: 'Windows PC', target: 'win', _pbKey: 'pc-node:1' };
    const mac = { id: 2, status: 'running', source: 'remote', sourceNodeId: 'mac-node', sourceNodeLabel: 'Mac mini', target: 'mac', _pbKey: 'mac-node:2' };
    result = _pbRenderLiveLogs('fixture', {
      builds: [windows, mac],
      streamableLogKeys: new Set(),
      nodeLogs: { 'pc-node:1': 'windows output', 'mac-node:2': 'mac output' },
      buildStartFailures: [],
    });
  `, context);

  assert.match(context.result, /data-pb-live-log-grid/);
  assert.match(context.result, /grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/);
  assert.match(context.result, /@media\(max-width:900px\)/);
  assert.match(context.result, /Windows PC · Windows installer/);
  assert.match(context.result, /Mac mini · macOS DMG/);
  assert.match(context.result, /windows output/);
  assert.match(context.result, /mac output/);
  assert.equal((context.result.match(/<log /g) || []).length, 2);
});

test('no build rows render separate Windows and Mac empty panes', () => {
  const context = createContext();
  vm.runInContext(`result = _pbRenderLiveLogs('fixture', { builds: [], nodeLogs: {}, buildStartFailures: [] });`, context);

  assert.match(context.result, /Windows: no output yet/);
  assert.match(context.result, /Mac: no output yet/);
  assert.equal((context.result.match(/<log /g) || []).length, 2);
});

test('#7560 a finished poll beats a stale persisted preparing row and UUID/numeric aliases collapse', () => {
  const context = createContext();
  vm.runInContext(`
    const persisted = _pbNormalizeBuildRow({ id: 1789482517806862, self_build_id: 'f80d18d4-uuid', status: 'preparing', target: 'win' }, { nodeId: 'local', nodeLabel: 'This machine', isLocal: true });
    const finished = _pbNormalizeBuildRow({ id: 1789482517806862, self_build_id: 'f80d18d4-uuid', status: 'succeeded', target: 'win' }, { nodeId: 'local', nodeLabel: 'This machine', isLocal: true });
    const st = { localBuilds: [persisted], legacyMobileBuilds: [], remoteBuilds: [], activeBuilds: { [_pbBuildKey(finished)]: finished }, selectedBuildKey: null, selectedBuild: null };
    _pbMergeBuilds(st);
    result = st.builds;
  `, context);
  assert.equal(context.result.length, 1);
  assert.equal(context.result[0].status, 'succeeded');
});

test('#7560 independently settles lane lookup failures and displays plain-language retry copy', () => {
  assert.match(dashboard, /Promise\.allSettled\(running\.map/);
  assert.match(readFileSync(new URL('../src/modules/dispatch-release-card.js', import.meta.url), 'utf8'), /Refresh build status.*pdBuildsRetryBuildStatus/);
  assert.match(dashboard, /console\.warn\('\[dispatch\] build status lookup failed', result\.reason\)/);
  assert.match(dashboard, /if \(terminalObserved\)[\s\S]*void _pbLoadBuilds/);
});
