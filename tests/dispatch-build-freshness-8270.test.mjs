import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} exists`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let index = open + 1;
  while (index < source.length && depth) {
    if (source[index] === '{') depth++;
    else if (source[index] === '}') depth--;
    index++;
  }
  return source.slice(match.index, index);
}

test('a starting target card hides the previous build failure and failed steps', () => {
  const state = { selectedVersion: '1.2.3', builds: [], lanes: [], buildAllStarting: new Set(['win-installer']), buildLookupFailures: new Map() };
  const context = vm.createContext({
    _pbState: () => state,
    _pbIsLiveBuild: build => ['running', 'preparing'].includes(build?.status),
    _pbBuildKey: build => build?.id,
    _pbPlatformName: value => value,
    _pbTargetLabel: key => key,
    _pbBuildSourceLabel: () => 'This machine',
    _pbBuildSourceNodeId: () => 'local',
    _pbLaneReadinessBlocker: () => null,
    _pbBtn: label => `<button>${label}</button>`,
    _pbDispatchCardHeader: (_p, _l, metadata) => metadata,
    _pbCard: content => content,
    _pbStatusStep: build => `<div data-step-state="${build?.status || 'wait'}">${build?.verify_output || ''}</div>`,
    _pbReleaseGroupPresentation: () => null,
    _pbDisplayedBuildStatus: build => build?.status || 'idle',
    _pbRelayAndSyncDetail: () => '',
    _pbRemoteHistoryLaneDetail: () => '',
    _pbUploadMessage: build => build?.upload_message || '',
    _pbIcon: () => '',
    esc: value => String(value ?? ''),
    escJsAttr: value => String(value ?? ''),
  });
  vm.runInContext(readFileSync(new URL('../src/modules/dispatch-presentation.js', import.meta.url), 'utf8') + '\n' + extractFunction(dashboard, '_pbRenderLane'), context);
  const previous = {
    id: 'old-build', status: 'failed', failure_reason: 'UNBASELINED FAILURE: old test',
    verify_result: 'failed', verify_output: 'Old verification failure', upload_message: 'Old upload failure',
  };
  const lane = { targetId: 'win-installer', platform: 'win', source: 'local', state: 'active', config: { kind: 'installer', buildCommand: 'npm run build' }, build: previous };
  state.lanes = [lane];
  state.builds = [previous];
  const starting = context._pbRenderLane(lane, '#345', 'key', 'orbit');
  assert.match(starting, /Building/);
  assert.doesNotMatch(starting, /UNBASELINED FAILURE|Old verification failure|Old upload failure|data-pb-build-failure/);
  state.buildAllStarting.clear();
  const failed = context._pbRenderLane(lane, '#345', 'key', 'orbit');
  assert.doesNotMatch(failed, /UNBASELINED FAILURE|Old verification failure|Old upload failure/);
});

test('stale nightly failures are labeled old and current Dispatch gate results replace them', () => {
  const context = vm.createContext({ _pbRelativeTime: () => '2h ago' });
  vm.runInContext(extractFunction(dashboard, '_pbNightlyReleaseStatusLine'), context);
  const old = {
    nightlyReleaseLine: 'Release tests: 8 failing (no blamed prompt) (old.test.js)',
    nightlyReleaseResult: { state: 'failing', commit: 'a'.repeat(40), completedAt: 'then', failingTests: [{}, {}, {}] },
    readiness: { source: { tip: 'b'.repeat(40) }, warnings: [] },
  };
  assert.equal(context._pbNightlyReleaseStatusLine(old), 'Last release-test run (aaaaaaa, 2h ago): 3 failing');
  old.nightlyReleaseResult = { ...old.nightlyReleaseResult, commit: 'b'.repeat(40) };
  assert.equal(context._pbNightlyReleaseStatusLine(old), old.nightlyReleaseLine);
  old.readiness.tests = { commit: 'b'.repeat(40), failed: 0, stale: false };
  assert.equal(context._pbNightlyReleaseStatusLine(old), '', 'the fresh Dispatch gate result supersedes the older nightly summary');
});
