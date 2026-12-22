import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const start = dashboard.indexOf('function _pbCanPublishFromHistory(build) {');
const end = dashboard.indexOf('function _pbCanPruneArtifacts(build) {', start);
const renderStart = dashboard.indexOf('function _pbRenderBuilds(cKey, slug, el) {');
const renderEnd = dashboard.indexOf('const _PB_LOG_STYLE =', renderStart);

function createHarness() {
  const entries = new Map();
  const localStorage = {
    getItem(key) { return entries.has(key) ? entries.get(key) : null; },
    setItem(key, value) { entries.set(key, String(value)); },
    removeItem(key) { entries.delete(key); },
  };
  const context = {
    JSON, String, Array, Object, Set, encodeURIComponent, localStorage,
    _pbVerifyKind: build => build?.verify_result,
    _pbPublishState: build => build?.publish_state,
    _pbPanelEl: () => null,
    _pbRenderBuilds: () => {},
  };
  vm.createContext(context);
  vm.runInContext(`${dashboard.slice(start, end)}\nglobalThis.api = {
    _pbCanPublishFromHistory,
    _pbVersionRecordNotice,
    _pbVisibleVersionRecordNotices,
    _pbReadDismissedProvenanceNotices,
    _pbWriteDismissedProvenanceNotices,
    _pbProvenanceNoticeStorageKey,
    pdBuildsDismissProvenanceNotice,
  };`, context);
  return { ...context.api, localStorage };
}

const blockedBuild = Object.freeze({
  version: '2.163.21',
  version_record_state: 'unrecorded',
  verify_result: 'passed',
  publish_state: 'none',
  version_record_message: 'Version 2.163.21 was built, but no commit records that version. The build was not blocked; record the release or mark the artifact unpublishable.',
});

test('Dispatch renders per-notice dismiss without a global restore control or changed warning copy', () => {
  assert.doesNotThrow(() => new Function(dashboard.slice(renderStart, renderEnd)));
  const card = readFileSync(new URL('../src/modules/dispatch-release-card.js', import.meta.url), 'utf8');
  assert.match(card, /data-dispatch-provenance-notice/);
  assert.match(card, /_pbBtn\('Dismiss version warning'.*pdBuildsDismissProvenanceNotice/);
  assert.doesNotMatch(dashboard, /Restore dismissed provenance warnings/);
  assert.doesNotMatch(dashboard, /Clear dismissed provenance warnings/);
  assert.doesNotMatch(dashboard, /pdBuildsRestoreProvenanceNotices/);
  assert.match(dashboard, /The build was not blocked; record the release or mark the artifact unpublishable\./);
});

test('Dispatch provenance dismissal persists per project and deduplicates matching notices', () => {
  const api = createHarness();
  const notice = api._pbVersionRecordNotice(blockedBuild);
  assert.equal(api._pbVisibleVersionRecordNotices([blockedBuild, { ...blockedBuild, id: 2 }], 'orbit').length, 1);
  api.pdBuildsDismissProvenanceNotice('panel', 'orbit', notice.key);
  assert.deepEqual(Object.keys(api._pbReadDismissedProvenanceNotices('orbit')), [notice.key]);
  assert.equal(api.localStorage.getItem(api._pbProvenanceNoticeStorageKey('orbit')), JSON.stringify({ [notice.key]: true }));
  assert.equal(api._pbVisibleVersionRecordNotices([blockedBuild], 'orbit').length, 0);
  // A subsequent render/relaunch reads the same localStorage record and stays hidden.
  assert.equal(api._pbVisibleVersionRecordNotices([blockedBuild], 'orbit').length, 0);
  assert.equal(api._pbVisibleVersionRecordNotices([blockedBuild], 'another-project').length, 1);
});

test('a revised provenance warning appears again for the same version and warning type', () => {
  const api = createHarness();
  const original = api._pbVersionRecordNotice(blockedBuild);
  api._pbWriteDismissedProvenanceNotices('orbit', { [original.key]: true });
  const revised = { ...blockedBuild, version_record_message: `${blockedBuild.version_record_message} Contact release engineering.` };
  assert.notEqual(api._pbVersionRecordNotice(revised).key, original.key);
  assert.equal(api._pbVisibleVersionRecordNotices([revised], 'orbit').length, 1);
});

test('dismissing a provenance notice does not weaken publish gates', () => {
  const api = createHarness();
  const notice = api._pbVersionRecordNotice(blockedBuild);
  api._pbWriteDismissedProvenanceNotices('orbit', { [notice.key]: true });
  assert.equal(api._pbCanPublishFromHistory(blockedBuild), false);
  assert.equal(api._pbCanPublishFromHistory({ ...blockedBuild, version_record_state: 'unpublishable' }), false);
});

test('dismissing provenance warnings changes UI state only and leaves repository contents unchanged', () => {
  const workspace = new URL('..', import.meta.url);
  const beforeStatus = String(execFileSync('git', ['status', '--porcelain=v1'], {
    cwd: workspace,
    encoding: 'utf8',
    windowsHide: true,
  }));
  const beforeDashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url));
  const api = createHarness();
  const notice = api._pbVersionRecordNotice(blockedBuild);

  api.pdBuildsDismissProvenanceNotice('panel', 'orbit', notice.key);

  assert.equal(String(execFileSync('git', ['status', '--porcelain=v1'], {
    cwd: workspace,
    encoding: 'utf8',
    windowsHide: true,
  })), beforeStatus);
  assert.deepEqual(readFileSync(new URL('../src/dashboard.html', import.meta.url)), beforeDashboard);
});
