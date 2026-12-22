import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const snapshotSource = readFileSync(new URL('../src/modules/pipeline-startup-snapshot.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function snapshotContract() {
  const context = {};
  context.globalThis = context;
  vm.runInNewContext(snapshotSource, context);
  return context.OrbitPipelineStartupSnapshot;
}

test('previous-close Pipeline snapshots survive 50 startup cycles within strict bounds', () => {
  const contract = snapshotContract();
  const items = Array.from({ length: 220 }, (_, index) => ({
    id: `queue:${index + 1}`,
    project: 'orbit',
    status: index % 2 ? 'pending' : 'completed',
    description: `Pipeline row ${index + 1}`,
  }));

  for (let cycle = 0; cycle < 50; cycle += 1) {
    const savedAt = 1_000_000 + cycle;
    const serialized = contract.encode(items, { savedAt });
    assert.ok(serialized.length <= contract.MAX_BYTES);
    const restored = contract.decode(serialized, { now: savedAt + 1 });
    assert.equal(restored.length, contract.MAX_ITEMS);
    assert.equal(restored[0].id, 'queue:1');
    assert.equal(restored.at(-1).id, `queue:${contract.MAX_ITEMS}`);
  }
});

test('corrupt, expired, and oversized snapshots fail closed', () => {
  const contract = snapshotContract();
  assert.equal(contract.decode('{bad json', { now: 2_000_000 }).length, 0);
  const expired = contract.encode([{ id: 'old' }], { savedAt: 1 });
  assert.equal(contract.decode(expired, { now: contract.MAX_AGE_MS + 2 }).length, 0);
  assert.equal(contract.decode('x'.repeat(contract.MAX_BYTES + 1), { now: 2_000_000 }).length, 0);
});

test('an empty live Pipeline overwrites an older non-empty snapshot', () => {
  const contract = snapshotContract();
  const serialized = contract.encode([], { savedAt: 2_000_000 });
  assert.equal(typeof serialized, 'string');
  assert.equal(contract.decode(serialized, { now: 2_000_001 }).length, 0);
});

test('Pipeline snapshot restore and mount precede unrelated startup awaits', () => {
  const initStart = dashboardSource.indexOf('async function init()');
  const restore = dashboardSource.indexOf('_rpRestorePersistedPipelineSnapshot();', initStart);
  const cliAwait = dashboardSource.indexOf('void checkCliAvailable();', initStart);
  const earlyMount = dashboardSource.indexOf('_initPipelineMountedBeforeBootstrap = true;', initStart);
  const projectOrder = dashboardSource.indexOf("safeFetch('/config/project-order')", initStart);
  const dashboardFanout = dashboardSource.indexOf('await fetchAll();', initStart);
  assert.ok(initStart > 0 && restore > initStart);
  assert.ok(restore < cliAwait, 'snapshot restore must happen before CLI availability work');
  assert.ok(earlyMount < projectOrder, 'saved-open Pipeline must mount before project-order fetch');
  assert.ok(earlyMount < dashboardFanout, 'saved-open Pipeline must mount before dashboard-wide fetches');
  assert.match(dashboardSource, /modules\/pipeline-startup-snapshot\.js[\s\S]*modules\/pipeline\.js/);
  const initialStateStart = dashboardSource.indexOf('async function getInitialPipelineState(cfg)');
  const completedOnboarding = dashboardSource.indexOf('cfg?.onboardingComplete === true', initialStateStart);
  const firstLaunchIpc = dashboardSource.indexOf('window.orbit?.firstLaunch?.getState?.()', initialStateStart);
  assert.ok(completedOnboarding > initialStateStart && completedOnboarding < firstLaunchIpc);
});

test('live Pipeline changes replace the persisted startup snapshot', () => {
  const refreshStart = pipelineSource.indexOf('async function rpPipelineRefresh(options = {})');
  const refreshEnd = pipelineSource.indexOf('\nfunction rpPipelineToggleAll()', refreshStart);
  const refresh = pipelineSource.slice(refreshStart, refreshEnd);
  const dirtyCheck = refresh.indexOf('const _rpPipelineChanged = _rpPipelineDirtyCheck');
  const persist = refresh.indexOf('_rpSchedulePipelineStartupSnapshotPersist(_rpPipelineData);');
  assert.ok(dirtyCheck > 0 && persist > dirtyCheck);
  assert.match(pipelineSource, /beforeunload[\s\S]*_rpPersistPipelineStartupSnapshot\(\)/);
  assert.match(pipelineSource, /function _rpPersistPipelineStartupSnapshot[\s\S]{0,280}if \(_rpIsScrolling\) return false/);
  assert.match(pipelineSource, /const persist = \(\) => \{[\s\S]{0,180}if \(_rpIsScrolling\) \{[\s\S]{0,120}_rpSchedulePipelineStartupSnapshotPersist\(items\)/);
});

test('a snapshot written before server-authored sections cannot break init (#7465)', () => {
  // Hazard: snapshots persisted by an older build carry no `section`, and
  // #7413 made sectionOf() throw without one. Nothing caught it, so restoring
  // such a snapshot killed init() and rendered the whole dashboard unusable
  // ("Pipeline item queue:12085 is missing a valid server-authored section",
  // observed 2026-09-13 on the first restart after that change landed).
  const contract = snapshotContract();
  const legacyItems = [{ id: 'queue:12085', project: 'orbit', status: 'running', description: 'pre-#7413 row' }];
  const restored = contract.decode(contract.encode(legacyItems, { savedAt: 5_000_000 }), { now: 5_000_001 });
  assert.equal(restored.length, 1);
  assert.equal(restored[0].section, undefined, 'a legacy snapshot item carries no server-authored section');

  // The restore path must treat a snapshot as a cache: drop it and continue.
  const start = pipelineSource.indexOf('function _rpRestorePersistedPipelineSnapshot()');
  const end = pipelineSource.indexOf('window.addEventListener(\'beforeunload\'', start);
  const restore = pipelineSource.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.match(restore, /try \{[\s\S]*contract\.decode\(serialized\)[\s\S]*_rpPipelineDispatch\(/);
  assert.match(restore, /\} catch \(error\) \{[\s\S]*removeItem\(contract\.STORAGE_KEY\)[\s\S]*return false;/);
});
