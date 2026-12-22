import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const card = readFileSync(new URL('../src/modules/dispatch-release-card.js', import.meta.url), 'utf8');
const presentation = readFileSync(new URL('../src/modules/dispatch-presentation.js', import.meta.url), 'utf8');

function functionSource(name) {
  const start = dashboard.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, `missing ${name}`);
  const rest = dashboard.slice(start);
  const end = rest.slice(1).search(/\n(?:async )?function /);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

function harness(fetchVersion) {
  const st = { currentVersion: '', selectedVersion: '', versionLoading: true, versionLoadError: null };
  const delays = [];
  const context = vm.createContext({
    setTimeout: (resolve, delay) => { delays.push(delay); resolve(); },
    _pbNextVersion: version => `${version}.next`,
    _pbPanelStillCurrent: () => true,
    _pbFetchJson: fetchVersion,
  });
  vm.runInContext(`${presentation}\n${functionSource('_pbLoadReleaseVersion')}`, context);
  return { context, st, delays };
}

test('version remains starting only while its first request is in flight', () => {
  const state = vm.runInNewContext(`${presentation}; OrbitDispatchPresentation.state({ currentVersion: '', versionLoading: true }, '')`);
  assert.equal(state.kind, 'starting');
  const retrying = vm.runInNewContext(`${presentation}; OrbitDispatchPresentation.state({ currentVersion: '', versionLoading: false, versionRetrying: true }, '')`);
  assert.equal(retrying.kind, 'checking');
  assert.match(retrying.text, /Retrying the current release version/);
  const failed = vm.runInNewContext(`${presentation}; OrbitDispatchPresentation.state({ currentVersion: '', versionLoading: false }, '')`);
  assert.equal(failed.kind, 'version_error');
});

test('release version retries with backoff, then clears starting and exposes an actionable error', async () => {
  let requests = 0;
  const { context, st, delays } = harness(async () => {
    requests += 1;
    throw new Error('temporary server restart');
  });
  const result = await context._pbLoadReleaseVersion('card', 'orbit', {}, 1, st);
  const state = context.OrbitDispatchPresentation.state(st, '');
  assert.equal(result, null);
  assert.equal(requests, 3);
  assert.deepEqual(delays, [500, 1500]);
  assert.equal(st.versionLoading, false);
  assert.equal(state.kind, 'version_error');
  assert.match(state.text, /temporary server restart/);
  assert.match(card, /view\.kind === 'version_error'.*pdBuildsRetryVersion/s);
  assert.match(dashboard, /async function pdBuildsRetryVersion\([\s\S]*?_pbLoadBuilds\(cKey, slug, el\)/);
});

test('successful retry stores the version and clears the previous error', async () => {
  const { context, st } = harness(async () => ({ version: '2.163.70' }));
  const data = await context._pbLoadReleaseVersion('card', 'orbit', {}, 1, st);
  assert.equal(data.version, '2.163.70');
  assert.equal(st.currentVersion, '2.163.70');
  assert.equal(st.selectedVersion, '2.163.70.next');
  assert.equal(st.versionLoading, false);
  assert.equal(st.versionLoadError, null);
  assert.notEqual(context.OrbitDispatchPresentation.state(st, st.selectedVersion).kind, 'version_error');
});
