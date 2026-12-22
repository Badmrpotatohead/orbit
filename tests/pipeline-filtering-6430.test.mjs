import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const contractSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = fs.readFileSync(path.join(root, 'src/modules/pipeline-store.js'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

const storeContext = vm.createContext({ console });
storeContext.globalThis = storeContext;
vm.runInContext(contractSource, storeContext, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, storeContext, { filename: 'pipeline-store.js' });
const store = storeContext.OrbitPipelineStore;

function keys(view) {
  return Array.from(view.items, (item) => item.queueRowId);
}

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const open = source.indexOf('{', source.indexOf(')', match.index));
  let depth = 1;
  for (let index = open + 1; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}' && --depth === 0) return source.slice(match.index, index + 1);
  }
  assert.fail(`${name} has no complete body`);
}

test('#6430 errors filters render only actionable failures and retain disclosure count', () => {
  const rows = [
    { queueRowId: 1, status: 'failed' },
    { queueRowId: 2, status: 'completed' },
    { queueRowId: 3, status: 'running' },
  ];
  const view = store.partitionPipelineView(rows, {
    feedFilter: 'errors',
    isActionableFailure: (item) => item.status === 'failed',
  });

  assert.deepEqual(keys(view), [1]);
  assert.equal(view.hiddenCount, 2);
});

test('#6430 active filters exclude terminal rows while retaining active rows', () => {
  const rows = [
    { queueRowId: 1, status: 'completed' },
    { queueRowId: 2, status: 'failed' },
    { queueRowId: 3, status: 'running' },
    { queueRowId: 4, status: 'pending' },
  ];
  const view = store.partitionPipelineView(rows, { feedFilter: 'active' });

  assert.deepEqual(keys(view), [3, 4]);
  assert.equal(view.hiddenCount, 2);
});

test('#6430 project, node, and search filters each reduce rendered items', () => {
  const rows = [
    { queueRowId: 1, project: 'orbit', sourceNode: 'local', title: 'Pipeline filtering' },
    { queueRowId: 2, project: 'other', sourceNode: 'remote', title: 'Unrelated' },
  ];

  assert.deepEqual(keys(store.partitionPipelineView(rows, {
    projectMatches: (item) => item.project === 'orbit',
  })), [1]);
  assert.deepEqual(keys(store.partitionPipelineView(rows, {
    nodeMatches: (item) => item.sourceNode === 'local',
  })), [1]);
  assert.deepEqual(keys(store.partitionPipelineView(rows, {
    searchMatches: (item) => item.title.includes('filtering'),
  })), [1]);
});

test('#6430 no filters preserve the complete lifecycle view, including unknown statuses', () => {
  const rows = [
    { queueRowId: 1, status: 'future_status' },
    { queueRowId: 2, status: 'completed' },
    { queueRowId: 3, status: 'running' },
  ];
  const view = store.partitionPipelineView(rows, { feedFilter: 'all' });

  assert.deepEqual(Array.from(view.items), rows);
  assert.equal(view.hiddenCount, 0);
});

test('#6430 terminal rows ignore stale launch holds while pending rows remain actionable', () => {
  const staleHold = { reason: 'stale-checkout', files: ['src/modules/pipeline.js'] };
  assert.equal(store.derivePresentation({
    queueRowId: 1,
    status: 'failed',
    metadata: { preLaunchHold: staleHold },
  }).section, 'history');
  assert.equal(store.derivePresentation({
    queueRowId: 2,
    status: 'pending',
    metadata: { preLaunchHold: staleHold },
  }).section, 'needs-attention');
});

test('#6430 Show all clears every operator filter and immediately restores the full view', () => {
  // #7244 — search is a read-only lookup decoupled from the render path, so
  // Show all must no longer touch search state at all (query, input, status).
  const revealAll = extractFunction(pipelineSource, 'rpPipelineRevealAllRows');
  assert.doesNotMatch(revealAll, /_rpPipelineSearchQuery/);
  assert.doesNotMatch(revealAll, /rp-pipeline-search-input/);
  assert.doesNotMatch(revealAll, /_rpPipelineSetSearchStatus/);
  const context = vm.createContext({
    document: { getElementById: () => null },
    fetch: () => Promise.resolve(),
    localStorage: { setItem() {} },
  });
  context.globalThis = context;
  vm.runInContext(`
    let _rpFeedFilter = 'errors';
    let _rpNodeFilter = 'local';
    let _rpPipelineProjectFilter = 'orbit';
    let renderOptions = null;
    function rpPipelineRender(value) { renderOptions = value; }
    ${revealAll}
    rpPipelineRevealAllRows();
    globalThis.result = { _rpFeedFilter, _rpNodeFilter, _rpPipelineProjectFilter, renderOptions };
  `, context);

  assert.deepEqual(JSON.parse(JSON.stringify(context.result)), {
    _rpFeedFilter: 'all',
    _rpNodeFilter: 'all',
    _rpPipelineProjectFilter: 'all',
    renderOptions: { force: true, reason: 'reveal-all-rows' },
  });
});

test('#6430 filter changes cannot retain excluded-row dimming state', () => {
  assert.doesNotMatch(pipelineSource, /_rpPipelineDeEmphasizedKeys/);
  assert.doesNotMatch(pipelineSource, /reduced emphasis/);
  assert.doesNotMatch(pipelineSource, /style\.opacity\s*=\s*deEmphasized/);
  assert.match(pipelineSource, /const visibleItems = _rpViewPartition\.items;/);
});
