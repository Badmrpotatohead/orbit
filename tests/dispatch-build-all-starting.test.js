// Recording the requested version can take minutes behind the git executor
// pool (see [[dispatch-hangs-version-record]]), and until the first build row
// arrived nothing on the lanes changed: the cards still showed the PREVIOUS
// build's status, so an operator glancing back at the panel read a stale
// 'failed' as the build they had just started. The Build all button already
// flipped to 'Starting builds'; the lanes did not.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const dashboardSrc = readFileSync(join(repoRoot, 'src', 'dashboard.html'), 'utf8');

function extractFn(src, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(src);
  assert.ok(match, `${name} not found`);
  const open = src.indexOf('{', match.index);
  let depth = 1;
  let i = open + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i++];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
  }
  return src.slice(match.index, i);
}

test('Build all marks its lanes starting before it waits on the version record', () => {
  const buildAll = extractFn(dashboardSrc, 'pdBuildsBuildAll');

  const marked = buildAll.indexOf('st.buildAllStarting = new Set(dispatchable');
  const versionRecord = buildAll.indexOf("'/release/version/'");
  assert.ok(marked > 0, 'the dispatched lanes must be marked starting');
  assert.ok(versionRecord > 0, 'the version record call must still be here');
  assert.ok(marked < versionRecord, 'lanes must be marked before the slow version record is awaited');

  const cleared = buildAll.indexOf('st.buildStartFailures = []');
  assert.ok(cleared > 0 && cleared < marked, 'the previous run\'s start-failure alert must be cleared up front');

  const finallyIndex = buildAll.lastIndexOf('} finally {');
  assert.ok(buildAll.indexOf('st.buildAllStarting = new Set();', finallyIndex) > finallyIndex,
    'the optimistic marker must be released once every lane has started or failed');
});

test('a lane reports starting instead of the previous build status', () => {
  const lane = extractFn(dashboardSrc, '_pbRenderLane');

  const presentation = readFileSync(join(repoRoot, 'src/modules/dispatch-presentation.js'), 'utf8');
  assert.match(lane, /OrbitDispatchPresentation.currentRows/);
  assert.match(presentation, /st.buildAllStarting\?\.has\(target\)/);
  assert.match(presentation, /st.buildingPlatform/);
  assert.match(presentation, /starting \? null/);
  assert.doesNotMatch(lane, /failure_reason|verify_output|_pbStatusStep/);
});
import vm from 'node:vm';

test('private installer action stays private across start and retry', async () => {
  const state = { activeBuilds: {}, streamableLogKeys: new Set() };
  const calls = [];
  const lanes = [
    { state:'active', source:'local', platform:'win', targetId:'win-installer', config:{kind:'installer'} },
    { state:'active', source:'remote', platform:'mac', targetId:'mac-dmg', node:{nodeId:'mac'}, config:{kind:'dmg'} },
  ];
  let failMac = true;
  const context = vm.createContext({
    _pbState:()=>state, _pbPanelEl:()=>null, _pbRefreshNodes:async()=>true,
    _pbBuildsConfig:()=>({}), _pbResolveLanes:()=>lanes,
    _pbFetchJson:async(url, options)=>{
      const body=JSON.parse(options.body); calls.push({url,body});
      if(failMac && body.platform==='mac')throw Error('offline');
      return {buildId:body.platform};
    },
    _pbSelectedVersion:()=>{throw Error('Private build must not request a version');},
    _pbNormalizeBuildRow:row=>row, _pbBuildKey:row=>row.id, _pbMergeBuilds:()=>{},
    _pbStartFailureForLane:(lane,error)=>({target:lane.targetId,message:error.message}),
    _pbVisibleBuildStartFailures:()=>state.buildStartFailures,
  });
  for(const name of ['_pbStartLaneBuild','pdBuildsPrivateInstallers','pdBuildsRetryFailed']) {
    vm.runInContext('async '+extractFn(dashboardSrc,name),context);
  }
  await context.pdBuildsPrivateInstallers('key','imagestudio');
  assert.equal(calls.length,2);
  assert.ok(calls.every(c=>c.body.buildMode==='private' && !('version' in c.body) && !('releaseGroupId' in c.body)));
  assert.equal(state.buildStartFailures[0].buildMode,'private');
  failMac=false;
  await context.pdBuildsRetryFailed('key','imagestudio');
  assert.equal(calls.length,3);
  assert.equal(calls[2].body.platform,'mac');
  assert.equal(calls[2].body.buildMode,'private');
  assert.equal(state.buildStartFailures.length,0);
});
