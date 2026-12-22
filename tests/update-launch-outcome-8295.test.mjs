import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { reconcileUpdateLaunch } from '../src/update-launch-outcome.js';

function persistedFixture(updates, run) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-update-outcome-'));
  const path = join(dir, 'config.json');
  const save = value => writeFileSync(path, JSON.stringify(value));
  const load = () => JSON.parse(readFileSync(path, 'utf8'));
  save(updates);
  try { run({ load, save }); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const intent = { targetVersion: '2.163.70', source: 'panel-apply', startedAt: 'fixture-start' };

test('version up produces updated notice, consumes intent, and stays dismissed on later launches', () => {
  persistedFixture({ lastRunVersion: '2.163.64', installIntent: intent }, ({ load, save }) => {
    const result = reconcileUpdateLaunch(load(), '2.163.70');
    assert.equal(result.notice.kind, 'updated');
    assert.equal(result.outcome.result, 'installed');
    assert.equal(result.outcome.source, 'panel-apply');
    save(result.updates);
    assert.equal(reconcileUpdateLaunch(load(), '2.163.70').notice, null, 'success does not repeat even without dismissal');
    save({ ...result.updates, launchNotice: null });
    const next = reconcileUpdateLaunch(load(), '2.163.70');
    assert.equal(next.notice, null);
    assert.equal(next.outcome, null);
  });
});

test('unchanged version with intent reports failure and preserves unread notice across launches', () => {
  persistedFixture({ lastRunVersion: '2.163.64', installIntent: intent }, ({ load, save }) => {
    const result = reconcileUpdateLaunch(load(), '2.163.64');
    assert.equal(result.notice.kind, 'not-installed');
    assert.equal(result.notice.targetVersion, '2.163.70');
    assert.equal(result.outcome.result, 'not installed');
    save(result.updates);
    const next = reconcileUpdateLaunch(load(), '2.163.64');
    assert.deepEqual(next.notice, result.notice);
    assert.equal(next.outcome, null);
  });
});

test('matching rollback receipt explains a downgrade; unmatched downgrade remains neutral', () => {
  persistedFixture({ lastRunVersion: '2.163.70', lastRollback: { fromVersion: '2.163.70', toVersion: '2.163.64', state: 'installed' } }, ({ load }) => {
    const result = reconcileUpdateLaunch(load(), '2.163.64');
    assert.equal(result.notice.kind, 'rollback');
    assert.equal(result.outcome.result, 'rolled back');
    assert.equal(reconcileUpdateLaunch({ ...load(), lastRollback: null }, '2.163.64').notice.kind, 'downgraded');
  });
});

test('same version without intent and first launch are quiet', () => {
  persistedFixture({ lastRunVersion: '2.163.64' }, ({ load }) => {
    assert.equal(reconcileUpdateLaunch(load(), '2.163.64').notice, null);
    assert.equal(reconcileUpdateLaunch({}, '2.163.64').notice, null);
  });
});

test('an unexpected downgrade during an update explains both the lower version and failed target', () => {
  const result = reconcileUpdateLaunch({ lastRunVersion: '2.163.64', installIntent: intent }, '2.163.60');
  assert.equal(result.notice.kind, 'downgraded');
  assert.equal(result.notice.updateFailed, true);
  assert.equal(result.outcome.result, 'not installed');
  const { context } = renderer();
  const html = context._updatesLaunchNoticeHtml({ launchNotice: result.notice });
  assert.match(html, /down from 2.163.64/);
  assert.match(html, /The update to 2.163.70 didn&#39;t install/);
  assert.match(html, /Download installer/);
});

function renderer() {
  const dom = new JSDOM('<body></body>');
  const context = vm.createContext({ document: dom.window.document, console, setTimeout: () => 1, clearTimeout() {}, localStorage: { getItem: () => null }, navigator: { platform: 'Win32' }, state: { settings: {}, version: '2.163.64' } });
  context.window = context;
  vm.runInContext(readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8'), context);
  return { context, dom };
}

test('render notices with one primary action, correct release URL, retry gate, and durable dismissal', async () => {
  const { context, dom } = renderer();
  const opened = [];
  let dismissed = false;
  context.orbit = { openExternal: url => opened.push(url), updates: { dismissLaunchNotice: async () => { dismissed = true; } } };
  const failure = reconcileUpdateLaunch({ lastRunVersion: '2.163.64', installIntent: intent }, '2.163.64').notice;
  context.updatesRenderLaunchNotice({ launchNotice: failure, state: 'idle' });
  const host = () => dom.window.document.getElementById('orbit-update-launch-notice');
  assert.match(host().textContent, /The update to 2.163.70 didn't install. You're still on 2.163.64./);
  assert.match(host().textContent, /Download installer/);
  assert.equal(host().querySelectorAll('button').length, 2);
  context.updatesLaunchNoticeAction();
  const publisher = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).build.publish.find(entry => entry.provider === 'github');
  assert.equal(opened[0], `https://github.com/${publisher.owner}/${publisher.repo}/releases/tag/v2.163.70`);
  context.updatesRenderLaunchNotice({ launchNotice: failure, state: 'downloaded', availableVersion: '2.163.71' });
  assert.doesNotMatch(host().textContent, /Install again/);
  context.updatesRenderLaunchNotice({ launchNotice: failure, state: 'downloaded', availableVersion: '2.163.70' });
  assert.match(host().textContent, /Install again/);
  let applied = false;
  context.updatesApplyDownloaded = () => { applied = true; };
  context.updatesLaunchNoticeAction();
  assert.equal(applied, true);
  await context.updatesDismissLaunchNotice();
  assert.equal(dismissed, true);
  assert.equal(host(), null);

  for (const [kind, copy] of [['updated', 'Updated to 2.163.70'], ['rollback', 'Rolled back to 2.163.70 from 2.163.71'], ['downgraded', 'Orbit is now on 2.163.70, down from 2.163.71']]) {
    context.updatesRenderLaunchNotice({ launchNotice: { kind, currentVersion: '2.163.70', previousVersion: '2.163.71' } });
    assert.ok(host().textContent.includes(copy));
    assert.ok(host().textContent.includes("What's new"));
    context.updatesLaunchNoticeAction();
    assert.equal(opened.at(-1), 'https://github.com/Badmrpotatohead/orbit-releases/releases/tag/v2.163.70');
  }
});

test('About shows running version and existing status exposes available version', () => {
  const { context, dom } = renderer();
  dom.window.document.body.innerHTML = context._settingsAboutSectionsHtml();
  assert.equal(dom.window.document.getElementById('settings-updates-current-version').textContent, "You're on 2.163.64");
  assert.equal(context._updatesStatusLine({ state: 'available', availableVersion: '2.163.71' }), '2.163.71 is available');
  assert.equal(context._updatesRunningVersionLine({ currentVersion: '2.163.70' }), "You're on 2.163.70");
});

test('production wiring persists intent before installer and compares launch before updater starts', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const preload = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
  assert.match(main, /_recordUpdateIntent\(toVersion, source\);[\s\S]*?autoUpdater.quitAndInstall\(true, relaunch\)/);
  assert.match(main, /const previousUpdates = _updateLaunchBaseline = \{ ...loadConfig\(\)\?\.updates \};[\s\S]*?_reconcileUpdateLaunch\(previousUpdates\);[\s\S]*?setupAutoUpdater\(\);/);
  assert.match(main, /\[updates\] attempt outcome:/);
  assert.match(preload, /dismissLaunchNotice:.*updates:dismissLaunchNotice/);
  assert.match(dashboard, /launchNotice: source.launchNotice \|\| null/);
  assert.match(dashboard, /updatesRenderLaunchNotice\(_orbitUpdateStatus\)/);
});

test('startup adapter retains reset preferences while settling the pre-wipe launch baseline', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const start = main.indexOf('function _reconcileUpdateLaunch(previousUpdates) {');
  const end = main.indexOf('function _updatesAutoUpdateEnabled()', start);
  const config = { updates: { autoUpdate: true, lastWipeUpdateTransaction: { state: 'consumed' } } };
  const logs = [];
  const context = vm.createContext({
    reconcileUpdateLaunch, ORBIT_VERSION: '2.163.70', _updatesStatus: {},
    mutateConfig: mutator => mutator(config), orbitStartupLog: message => logs.push(message),
  });
  vm.runInContext(main.slice(start, end), context);
  context._reconcileUpdateLaunch({ lastRunVersion: '2.163.64', autoUpdate: false, installIntent: intent });
  assert.equal(config.updates.autoUpdate, true);
  assert.equal(config.updates.lastWipeUpdateTransaction.state, 'consumed');
  assert.equal(config.updates.lastRunVersion, '2.163.70');
  assert.equal(config.updates.installIntent, null);
  assert.equal(context._updatesStatus.launchNotice.kind, 'updated');
  assert.match(logs[0], /"targetVersion":"2.163.70","result":"installed"/);
  context._reconcileUpdateLaunch(config.updates);
  assert.equal(logs.length, 1);
  assert.equal(context._updatesStatus.launchNotice, null);
});

test('snapshot adapter persists intent before cleanup can exit, and a refused snapshot records no attempt', async () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const transaction = main.indexOf('function _getUpdateWipeTransaction()');
  const start = main.indexOf('    snapshot: {', transaction);
  const end = main.indexOf('    updater: {', start);
  let snapshotOk = true;
  const events = [];
  const context = vm.createContext({
    orbitDir: 'fixture', SNAPSHOT_KEEP: 3, orbitStartupLog() {},
    createOrbitDataSnapshot: async () => { events.push('snapshot'); return { ok: snapshotOk }; },
    pruneOrbitDataSnapshots: () => events.push('prune'),
    _recordUpdateIntent: (target, source) => events.push({ target, source }),
  });
  const adapter = vm.runInContext(`({${main.slice(start, end)}})`, context);
  await adapter.snapshot.run({ fromVersion: '2.163.64', toVersion: '2.163.70', reason: 'update-apply', source: 'explicit-apply' });
  assert.deepEqual(events, ['snapshot', { target: '2.163.70', source: 'explicit-apply' }, 'prune']);
  snapshotOk = false;
  events.length = 0;
  await adapter.snapshot.run({ toVersion: '2.163.70', source: 'auto-quit' });
  assert.deepEqual(events, ['snapshot', 'prune']);
});

test('cleanup deadline records a known reason before forced quit and the notice renders it', () => {
  const main = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const start = main.indexOf('          const timer = setTimeout(() => {', main.indexOf('function _getUpdateWipeTransaction()'));
  const end = main.indexOf('          timer.unref?.();', start);
  const updates = { lastRunVersion: '2.163.64', installIntent: { ...intent } };
  const context = vm.createContext({
    forInstall: true, QUIT_GRACEFUL_CHECK_TIMEOUT_MS: 1,
    setTimeout: callback => { callback(); return {}; },
    mutateConfig: mutator => mutator({ updates }), orbitStartupLog() {},
    _forceImmediateQuit: () => assert.equal(updates.installIntent.reason, 'Orbit could not finish closing before the update.'),
    resolveDeadline() {},
  });
  vm.runInContext(main.slice(start, end), context);
  const result = reconcileUpdateLaunch(updates, '2.163.64');
  const { context: ui } = renderer();
  assert.match(ui._updatesLaunchNoticeHtml({ launchNotice: result.notice }), /Orbit could not finish closing before the update\./);
});
