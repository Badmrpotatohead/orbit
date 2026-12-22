import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function loadProjection() {
  const start = pipelineSource.indexOf('let _rpDependencyChainInfoByKey = new Map();');
  const end = pipelineSource.indexOf('function rpPipelineEditDependsOn(', start);
  assert.ok(start >= 0 && end > start, 'dependency-chain projection block must remain extractable');

  const badge = { textContent: '', hidden: true };
  const button = { title: '' };
  const context = vm.createContext({
    console,
    document: {
      getElementById(id) {
        if (id === 'rp-chains-count') return badge;
        if (id === 'rp-chains-btn') return button;
        return null;
      },
    },
    window: {},
    _rpPipelineProjectFilter: 'all',
    _rpDependsOnTokens(value) {
      return String(value || '')
        .split(',')
        .map((token) => token.trim().replace(/^#/, ''))
        .filter(Boolean);
    },
  });
  vm.runInContext(`${pipelineSource.slice(start, end)}\n;globalThis.__chainProjection = { refresh: _rpRefreshDependencyChainInfo, list: rpPipelineDependencyChains };`, context);
  return { ...context.__chainProjection, badge, button };
}

test('active depends_on rows are projected as the Pipeline chain shown by the button', () => {
  const projection = loadProjection();
  projection.refresh([
    { project: 'orbit', promptNumber: '6579', queueRowId: 10903, status: 'completed', description: 'Recovery work' },
    { project: 'orbit', promptNumber: '6584', queueRowId: 10907, status: 'running', dependsOn: '6579', description: 'Main-loop work' },
  ]);

  const chains = projection.list('orbit');
  assert.equal(chains.length, 1);
  assert.deepEqual(Array.from(chains[0].members, (member) => member.promptNumber), ['6579', '6584']);
  assert.deepEqual(Array.from(chains[0].members, (member) => member.status), ['completed', 'running']);
  assert.equal(projection.badge.textContent, '1');
  assert.equal(projection.badge.hidden, false);
  assert.match(projection.button.title, /1 active dependency chain/);
});

test('a dependency outside the loaded feed remains visible as a chain member', () => {
  const projection = loadProjection();
  projection.refresh([
    { project: 'orbit', promptNumber: '6584', queueRowId: 10907, status: 'waiting', dependsOn: '6579' },
  ]);

  const [chain] = projection.list('orbit');
  assert.equal(chain.members.length, 2);
  assert.equal(chain.members[0].promptNumber, '6579');
  assert.equal(chain.members[0].status, 'not_loaded');
  assert.equal(chain.members[1].promptNumber, '6584');
});

test('fully terminal dependency chains leave the active count but remain queryable', () => {
  const projection = loadProjection();
  projection.refresh([
    { project: 'orbit', promptNumber: '6579', queueRowId: 10903, status: 'completed' },
    { project: 'orbit', promptNumber: '6584', queueRowId: 10907, status: 'completed', dependsOn: '6579' },
  ]);

  assert.equal(projection.list('orbit').length, 0);
  assert.equal(projection.list('orbit', { activeOnly: false }).length, 1);
  assert.equal(projection.badge.textContent, '0');
  assert.equal(projection.badge.hidden, true);
});

test('Chains panel folds dependency chains and managed workspaces into one view', () => {
  assert.match(dashboardSource, />Pipeline Chains</);
  assert.match(dashboardSource, /id="rp-chains-count"/);
  assert.match(dashboardSource, /rpPipelineDependencyChains\(select\.value\)/);
  assert.match(dashboardSource, /Managed workspace controls appear inside a matching chain/);
  assert.doesNotMatch(dashboardSource, /No chains for this project yet/);
});

test('Chains panel renders the 6579 to 6584 dependency and nests matching workspace controls', () => {
  const start = dashboardSource.indexOf('function _chainsEsc(');
  const end = dashboardSource.indexOf('function _chainsAction(', start);
  assert.ok(start >= 0 && end > start, 'Chains renderer block must remain extractable');
  const body = { innerHTML: '' };
  const context = vm.createContext({
    document: { getElementById: (id) => (id === 'chains-panel-body' ? body : null) },
    window: {},
    Set,
    Number,
    Array,
    String,
  });
  vm.runInContext(`${dashboardSource.slice(start, end)}\n;globalThis.__renderChains = _chainsPanelRender;`, context);

  const dependency = {
    project: 'orbit',
    active: true,
    members: [
      { project: 'orbit', promptNumber: '6579', queueRowId: 10903, status: 'completed', description: 'Recovery work' },
      { project: 'orbit', promptNumber: '6584', queueRowId: 10907, status: 'running', description: 'Main-loop work' },
    ],
  };
  const workspace = {
    chainId: 'workspace-6579-6584',
    state: 'eligible',
    open: true,
    orderedMemberIds: [10903, 10907],
    memberStatuses: {},
    blockedMemberRowIds: [],
    blockingMemberRowId: null,
    ui: {},
    workspace: { state: 'provisioned', branchName: 'chain/orbit-6579' },
  };
  context.__renderChains([workspace], [dependency]);

  assert.match(body.innerHTML, /1 active dependency chain/);
  assert.match(body.innerHTML, /#6579/);
  assert.match(body.innerHTML, /#6584/);
  assert.match(body.innerHTML, /managed workspace/);
  assert.match(body.innerHTML, /Workspace controls/);
  assert.doesNotMatch(body.innerHTML, /Other managed workspaces/);
});
