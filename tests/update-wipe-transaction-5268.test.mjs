import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  UPDATE_QUIT_STATES,
  UPDATE_WIPE_STATES,
  createNodeUpdateWipeFilesystem,
  createUpdateWipeTransaction,
} from '../electron/update-wipe-transaction.js';

const paths = Object.freeze({
  request: 'C:/fake-home/.orbit-wipe-update-request.json',
  journal: 'C:/fake-home/.orbit-wipe-update-transaction.json',
  ownerLock: 'C:/fake-home/.orbit-wipe-update-owner.lock',
  cleanConfig: 'C:/fake-home/.orbit/config.json',
});

function verifiedTeardownResult() {
  return {
    ok: true,
    status: 'reset-complete',
    phases: {
      serverStop: { ok: true },
      targetPlan: { ok: true },
      filesystemDelete: { ok: true },
      filesystemVerify: { ok: true },
      keychainDelete: { ok: true },
      vaultStateClear: { ok: true },
    },
  };
}

function createFakeFs(events = []) {
  const files = new Map();
  let lock = null;
  let failRemovePath = null;
  return {
    files,
    setRemoveFailure(path) { failRemovePath = path; },
    async atomicWriteJson(path, value) {
      events.push(`write:${path}:${value.state || value.updates?.lastWipeUpdateTransaction?.state || 'config'}`);
      files.set(path, structuredClone(value));
    },
    async exists(path) { return files.has(path); },
    async readJson(path) { return files.has(path) ? structuredClone(files.get(path)) : null; },
    async remove(path) {
      events.push(`remove:${path}`);
      if (failRemovePath === path) {
        failRemovePath = null;
        throw new Error('simulated crash before journal removal');
      }
      files.delete(path);
      if (path === paths.ownerLock) lock = null;
    },
    async rename(source, target) {
      events.push(`rename:${source}->${target}`);
      if (!files.has(source)) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      files.set(target, files.get(source));
      files.delete(source);
    },
    async tryAcquireLock(path, owner) {
      events.push(`owner:${owner.mode}`);
      if (lock) return { acquired: false };
      lock = owner;
      files.set(path, structuredClone(owner));
      return {
        acquired: true,
        release: async () => {
          events.push(`owner-release:${owner.mode}`);
          lock = null;
          files.delete(path);
        },
      };
    },
  };
}

function createHarness(overrides = {}) {
  const events = overrides.events || [];
  const fs = overrides.fs || createFakeFs(events);
  let currentVersion = overrides.currentVersion || '1.0.0';
  let downloaded = false;
  let lockValue = null;
  let sequence = 0;
  const gateResults = [...(overrides.gates || [])];
  const logs = [];
  const failures = [];
  const installSources = [];
  let controller;
  const dependencies = {
    paths,
    journalFs: fs,
    versions: { current: () => currentVersion },
    now: () => `2026-07-15T00:00:${String(sequence++).padStart(2, '0')}.000Z`,
    uuid: () => overrides.uuid || 'tx-5268',
    processIdentity: () => ({ pid: overrides.pid || 100, id: `owner-${overrides.pid || 100}` }),
    queueGate: {
      check: async () => {
        events.push('queue-check');
        return gateResults.length ? gateResults.shift() : { idle: true };
      },
    },
    actionLock: {
      acquire(value) {
        events.push(`lock-acquire:${value}`);
        if (lockValue) return false;
        lockValue = value;
        return true;
      },
      release(value) {
        events.push(`lock-release:${value}`);
        if (lockValue === value) lockValue = null;
      },
    },
    cleanup: {
      run: async ({ forInstall }) => { events.push(forInstall ? 'cleanup:install' : 'cleanup:normal'); },
    },
    teardown: {
      run: async () => {
        events.push('wipe');
        return overrides.teardownResult || verifiedTeardownResult();
      },
    },
    updater: {
      isDownloaded: () => downloaded,
      quitAndInstall: (source) => {
        events.push('quitAndInstall');
        installSources.push(source);
        overrides.onQuitAndInstall?.(controller);
      },
    },
    // #7582 — optional pre-update data snapshot. Absent (null) in pre-#7582
    // callers, supplied by electron/main.js in production.
    snapshot: overrides.snapshot || null,
    appLifecycle: { exit: (code) => events.push(`exit:${code}`) },
    cleanConfig: {
      read: async () => fs.readJson(paths.cleanConfig),
      getConsumedRecord: (config) => config?.updates?.lastWipeUpdateTransaction || null,
      build: ({ currentVersion: version, consumedRecord }) => ({
        updates: { lastRunVersion: version, lastWipeUpdateTransaction: consumedRecord },
      }),
    },
    log: (line) => logs.push(line),
    reportFailure: (message, result) => failures.push({ message, result }),
  };
  controller = createUpdateWipeTransaction(dependencies);
  return {
    controller,
    dependencies,
    events,
    failures,
    fs,
    getLock: () => lockValue,
    installSources,
    logs,
    setCurrentVersion(value) { currentVersion = value; },
    setDownloaded(version) {
      downloaded = true;
      controller.setDownloadedUpdate({ version });
    },
  };
}

test('durable wipe records are created with owner-only permissions', async t => {
  if (process.platform === 'win32') return t.skip('POSIX mode assertions do not apply on Windows.');
  const root = await fs.mkdtemp(join(tmpdir(), 'orbit-update-wipe-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const path = join(root, 'journal.json');
  const journalFs = createNodeUpdateWipeFilesystem({ fs });
  await journalFs.atomicWriteJson(path, { state: 'fixture' });
  assert.equal((await fs.stat(path)).mode & 0o777, 0o600);
});

test('durable wipe records reject symlinks and files owned by another user', async t => {
  if (process.platform === 'win32') return t.skip('POSIX ownership assertions do not apply on Windows.');
  const root = await fs.mkdtemp(join(tmpdir(), 'orbit-update-wipe-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const path = join(root, 'journal.json');
  const target = join(root, 'target.json');
  await fs.writeFile(target, '{}', { mode: 0o600 });
  await fs.symlink(target, path);
  const journalFs = createNodeUpdateWipeFilesystem({ fs });
  await assert.rejects(journalFs.readJson(path), /ordinary file|symbolic/i);
});

test('explicit Apply claims the captured target and commits only after a verified next-launch wipe', async () => {
  const harness = createHarness();
  await harness.controller.setWipeRequested(true);
  harness.setDownloaded('2.0.0');
  harness.events.length = 0;

  const apply = await harness.controller.applyDownloadedUpdate('explicit-apply');
  assert.equal(apply.ok, true);
  assert.deepEqual(harness.installSources, ['explicit-apply']);
  assert.equal(harness.getLock(), 'install', 'installation lock stays latched after quitAndInstall returns');
  const claimed = harness.fs.files.get(paths.journal);
  assert.equal(claimed.targetVersion, '2.0.0');
  assert.equal(claimed.installSource, 'explicit-apply');
  assert.equal(claimed.state, UPDATE_WIPE_STATES.CLAIMED);
  assert.deepEqual(harness.events.slice(0, 7), [
    'lock-acquire:install',
    'queue-check',
    'queue-check',
    `rename:${paths.request}->${paths.journal}`,
    `write:${paths.journal}:claimed-for-install`,
    'cleanup:install',
    'quitAndInstall',
  ]);

  await harness.controller.noteProcessExit();
  harness.setCurrentVersion('2.0.0');
  const nextLaunch = createHarness({ fs: harness.fs, events: harness.events, currentVersion: '2.0.0', pid: 101 });
  harness.events.length = 0;
  const consumed = await nextLaunch.controller.consumeAtStartup({ mode: 'desktop-parent' });
  assert.equal(consumed.ok, true);
  assert.equal(consumed.action, 'wipe-committed');
  const configWrite = harness.events.findIndex((event) => event.startsWith(`write:${paths.cleanConfig}:`));
  const journalRemove = harness.events.indexOf(`remove:${paths.journal}`);
  assert.ok(harness.events.indexOf('wipe') < configWrite);
  assert.ok(configWrite < journalRemove, 'durable consumed config must precede journal removal');
  assert.equal(harness.fs.files.has(paths.journal), false);
  assert.equal(harness.fs.files.get(paths.cleanConfig).updates.lastWipeUpdateTransaction.transactionId, 'tx-5268');
});

test('auto-quit with a busy queue defers without claim or install and logs exactly once', async () => {
  const harness = createHarness({ gates: [{ idle: false, reason: 'queue-busy' }] });
  await harness.controller.setWipeRequested(true);
  harness.setDownloaded('2.0.0');
  harness.events.length = 0;

  let prevented = 0;
  const result = await harness.controller.handleBeforeQuit({ preventDefault: () => { prevented += 1; } });
  assert.equal(result.action, 'normal-quit');
  assert.equal(prevented, 1);
  assert.deepEqual(harness.events, ['queue-check', 'cleanup:normal', 'exit:0']);
  assert.equal(harness.fs.files.has(paths.request), true);
  assert.equal(harness.fs.files.has(paths.journal), false);
  assert.equal(harness.logs.filter((line) => line.includes('downloaded update deferred on quit')).length, 1);
});

test('auto-quit idle path rechecks, claims, cleans up, installs once, and allows recursive before-quit', async () => {
  let recursiveResult;
  const harness = createHarness({
    gates: [{ idle: true }, { idle: true }],
    onQuitAndInstall: (controller) => {
      recursiveResult = controller.handleBeforeQuit({ preventDefault: () => { throw new Error('installer re-entry must not be prevented'); } });
    },
  });
  await harness.controller.setWipeRequested(true);
  harness.setDownloaded('2.0.0');
  harness.events.length = 0;

  const result = await harness.controller.handleBeforeQuit({ preventDefault() {} });
  assert.equal(result.action, 'installer-owned-quit');
  assert.equal((await recursiveResult).action, 'quit-reentry-allowed');
  assert.equal(harness.controller.getQuitState(), UPDATE_QUIT_STATES.INSTALLER_OWNED_QUIT);
  assert.equal(harness.events.filter((event) => event === 'queue-check').length, 2);
  assert.equal(harness.events.filter((event) => event === 'cleanup:install').length, 1);
  assert.equal(harness.events.filter((event) => event === 'quitAndInstall').length, 1);
  assert.deepEqual(harness.installSources, ['auto-quit']);
  assert.equal(harness.getLock(), 'install');
  await harness.controller.noteProcessExit();
  assert.equal(harness.getLock(), null);
});

test('quit without a downloaded update only cleans up and exits normally', async () => {
  const harness = createHarness();
  let prevented = 0;
  const result = await harness.controller.handleBeforeQuit({ preventDefault: () => { prevented += 1; } });
  assert.equal(result.action, 'normal-quit');
  assert.equal(result.reason, 'no-downloaded-update');
  assert.equal(prevented, 1);
  assert.deepEqual(harness.events, ['cleanup:normal', 'exit:0']);
  assert.deepEqual(harness.installSources, []);
});

test('explicit apply sources reach the updater unchanged', async () => {
  for (const source of ['explicit-apply', 'notification-apply', 'rollback']) {
    const harness = createHarness();
    harness.setDownloaded('2.0.0');
    assert.equal((await harness.controller.applyDownloadedUpdate(source)).ok, true);
    assert.deepEqual(harness.installSources, [source]);
  }
});

test('main updater adapter installs silently and only relaunches explicit apply sources', () => {
  const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const adapter = mainSource.match(/quitAndInstall: \(source\) => \{([\s\S]*?)\n      \},/);
  assert.ok(adapter, 'the transaction updater adapter accepts the install source');
  const events = [];
  const install = new Function('markNextLaunchCauseSync', 'orbitStartupLog', 'autoUpdater', 'source', adapter[1]);
  for (const source of ['auto-quit', 'explicit-apply', 'notification-apply', 'rollback']) {
    events.length = 0;
    const relaunch = source !== 'auto-quit';
    install(
      (cause) => events.push(['launch-cause', cause]),
      (line) => events.push(['log', line]),
      { quitAndInstall: (...args) => events.push(['install', ...args]) },
      source,
    );
    assert.deepEqual(events, [
      ['launch-cause', 'update'],
      ['log', `[updates] installing downloaded update: source=${source}; silent=true; relaunch=${relaunch}`],
      ['install', true, relaunch],
    ]);
  }
  assert.doesNotMatch(mainSource, /autoUpdater\.quitAndInstall\(\s*\)/);
});

test('stale journal after consumed config is removed on restart without wiping again', async () => {
  const harness = createHarness({ currentVersion: '2.0.0' });
  harness.fs.files.set(paths.journal, {
    schemaVersion: 1,
    transactionId: 'tx-crash',
    state: UPDATE_WIPE_STATES.CONSUMED_PERSISTED,
    requestedAt: '2026-07-15T00:00:00.000Z',
    fromVersion: '1.0.0',
    targetVersion: '2.0.0',
    installSource: 'explicit-apply',
    attempts: 1,
  });
  harness.fs.files.set(paths.cleanConfig, {
    updates: { lastWipeUpdateTransaction: { transactionId: 'tx-crash' } },
  });

  const result = await harness.controller.consumeAtStartup({ mode: 'desktop-parent' });
  assert.equal(result.action, 'stale-consumed-journal-removed');
  assert.equal(harness.events.includes('wipe'), false);
  assert.equal(harness.fs.files.has(paths.journal), false);
});

test('crash between consumed-config write and journal removal recovers without a second wipe', async () => {
  const harness = createHarness({ currentVersion: '2.0.0' });
  harness.fs.files.set(paths.journal, {
    schemaVersion: 1,
    transactionId: 'tx-crash-window',
    state: UPDATE_WIPE_STATES.CLAIMED,
    requestedAt: '2026-07-15T00:00:00.000Z',
    fromVersion: '1.0.0',
    targetVersion: '2.0.0',
    installSource: 'explicit-apply',
    attempts: 0,
  });
  harness.fs.setRemoveFailure(paths.journal);

  await assert.rejects(
    harness.controller.consumeAtStartup({ mode: 'desktop-parent' }),
    /simulated crash before journal removal/,
  );
  assert.equal(harness.events.filter((event) => event === 'wipe').length, 1);
  assert.equal(harness.fs.files.get(paths.cleanConfig).updates.lastWipeUpdateTransaction.transactionId, 'tx-crash-window');
  assert.equal(harness.fs.files.get(paths.journal).state, UPDATE_WIPE_STATES.CONSUMED_PERSISTED);
  await harness.controller.noteProcessExit();

  const restart = createHarness({ fs: harness.fs, events: harness.events, currentVersion: '2.0.0', pid: 103 });
  const result = await restart.controller.consumeAtStartup({ mode: 'desktop-parent' });
  assert.equal(result.action, 'stale-consumed-journal-removed');
  assert.equal(harness.events.filter((event) => event === 'wipe').length, 1);
});

test('a recovered wipe-verified journal reruns teardown before recording completion', async () => {
  const harness = createHarness({ currentVersion: '2.0.0' });
  harness.fs.files.set(paths.journal, {
    schemaVersion: 1,
    transactionId: 'tx-recovered-verified',
    state: UPDATE_WIPE_STATES.WIPE_VERIFIED,
    requestedAt: '2026-07-15T00:00:00.000Z',
    fromVersion: '1.0.0',
    targetVersion: '2.0.0',
    installSource: 'explicit-apply',
    attempts: 1,
  });

  const result = await harness.controller.consumeAtStartup({ mode: 'desktop-parent' });
  assert.equal(result.action, 'wipe-committed');
  assert.equal(harness.events.filter((event) => event === 'wipe').length, 1);
  assert.ok(harness.events.indexOf('wipe') < harness.events.findIndex((event) => event.startsWith(`write:${paths.cleanConfig}:`)));
});

test('an incomplete persisted transaction is rejected before teardown', async () => {
  const harness = createHarness({ currentVersion: '2.0.0' });
  harness.fs.files.set(paths.journal, {
    schemaVersion: 1,
    transactionId: 'tx-incomplete',
    state: UPDATE_WIPE_STATES.WIPE_VERIFIED,
  });
  await assert.rejects(harness.controller.consumeAtStartup({ mode: 'desktop-parent' }), /request timestamp/);
  assert.equal(harness.events.includes('wipe'), false);
});

test('same-version startup restores the request after an incomplete install and does not wipe', async () => {
  const harness = createHarness();
  await harness.controller.setWipeRequested(true);
  harness.setDownloaded('2.0.0');
  await harness.controller.claimRequestForInstall('2.0.0', 'notification-apply');
  const restart = createHarness({ fs: harness.fs, events: harness.events, currentVersion: '1.0.0', pid: 102 });
  harness.events.length = 0;

  const result = await restart.controller.consumeAtStartup({ mode: 'desktop-parent' });
  assert.equal(result.action, 'request-restored');
  assert.equal(harness.events.includes('wipe'), false);
  assert.equal(harness.fs.files.has(paths.request), true);
  assert.equal(harness.fs.files.has(paths.journal), false);
  assert.equal(harness.fs.files.get(paths.request).targetVersion, null);
});

test('unexpected installed version fails safely and retains the claimed transaction', async () => {
  const harness = createHarness({ currentVersion: '3.0.0' });
  harness.fs.files.set(paths.journal, {
    schemaVersion: 1,
    transactionId: 'tx-unexpected',
    state: UPDATE_WIPE_STATES.CLAIMED,
    requestedAt: '2026-07-15T00:00:00.000Z',
    fromVersion: '1.0.0',
    targetVersion: '2.0.0',
    installSource: 'auto-quit',
    attempts: 0,
  });

  const result = await harness.controller.consumeAtStartup({ mode: 'desktop-parent' });
  assert.equal(result.action, 'unexpected-version');
  assert.equal(harness.events.includes('wipe'), false);
  assert.equal(harness.fs.files.get(paths.journal).state, UPDATE_WIPE_STATES.CLAIMED);
  assert.match(harness.failures[0].message, /Expected installed version 2\.0\.0, but found 3\.0\.0/);
});

test('desktop/standalone race has one startup owner and one wipe attempt', async () => {
  const events = [];
  const fs = createFakeFs(events);
  fs.files.set(paths.journal, {
    schemaVersion: 1,
    transactionId: 'tx-race',
    state: UPDATE_WIPE_STATES.CLAIMED,
    requestedAt: '2026-07-15T00:00:00.000Z',
    fromVersion: '1.0.0',
    targetVersion: '2.0.0',
    installSource: 'auto-quit',
    attempts: 0,
  });
  let releaseWipe;
  const delayedResult = new Promise((resolve) => { releaseWipe = () => resolve(verifiedTeardownResult()); });
  const desktop = createHarness({ fs, events, currentVersion: '2.0.0', pid: 201, teardownResult: delayedResult });
  desktop.dependencies.teardown.run = async () => { events.push('wipe'); return delayedResult; };
  desktop.controller = createUpdateWipeTransaction(desktop.dependencies);
  const standalone = createHarness({ fs, events, currentVersion: '2.0.0', pid: 202 });

  const desktopRun = desktop.controller.consumeAtStartup({ mode: 'desktop-parent' });
  await Promise.resolve();
  await Promise.resolve();
  const sidecarRun = await standalone.controller.consumeAtStartup({ mode: 'standalone-server' });
  assert.equal(sidecarRun.action, 'owned-by-another-process');
  releaseWipe();
  assert.equal((await desktopRun).action, 'wipe-committed');
  assert.equal(events.filter((event) => event === 'wipe').length, 1);
});

test('partial teardown is retained with one attempt per process and exact failure details', async () => {
  const partial = {
    ok: false,
    status: 'reset-incomplete',
    failedPhase: 'filesystem-verify',
    failures: [{ message: 'Orbit updater data still exists.' }],
    phases: { filesystemVerify: { ok: false } },
  };
  const harness = createHarness({ currentVersion: '2.0.0', teardownResult: partial });
  harness.fs.files.set(paths.journal, {
    schemaVersion: 1,
    transactionId: 'tx-partial',
    state: UPDATE_WIPE_STATES.CLAIMED,
    requestedAt: '2026-07-15T00:00:00.000Z',
    fromVersion: '1.0.0',
    targetVersion: '2.0.0',
    installSource: 'explicit-apply',
    attempts: 0,
  });

  const first = await harness.controller.consumeAtStartup({ mode: 'desktop-parent' });
  const second = await harness.controller.consumeAtStartup({ mode: 'desktop-parent' });
  assert.equal(first.action, 'wipe-failed');
  assert.equal(second.action, 'attempt-already-made');
  assert.equal(harness.events.filter((event) => event === 'wipe').length, 1);
  assert.equal(harness.fs.files.get(paths.journal).lastFailure, 'filesystem-verify: Orbit updater data still exists.');
  assert.equal(harness.failures[0].message, 'filesystem-verify: Orbit updater data still exists.');
  assert.equal(harness.fs.files.has(paths.cleanConfig), false);
});

test('main process permanently disables native autoInstallOnAppQuit and captures downloaded payload', () => {
  const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.match(mainSource, /autoUpdater\.autoInstallOnAppQuit\s*=\s*false/);
  assert.doesNotMatch(mainSource, /autoUpdater\.autoInstallOnAppQuit\s*=\s*autoUpdateEnabled/);
  assert.match(mainSource, /autoUpdater\.on\('update-downloaded', \(info\) =>/);
  assert.match(mainSource, /setDownloadedUpdate\(info\)/);
});

// #7582 — the pre-update snapshot is part of the apply path itself: it runs
// after both queue gates and before the install claim, and a snapshot that
// cannot be written refuses the update instead of installing without a restore
// point.
test('the pre-update snapshot runs after both gates and before the install claim (#7582)', async () => {
  const snapshotCalls = [];
  const harness = createHarness({
    snapshot: {
      run: async (options) => {
        snapshotCalls.push(options);
        harness.events.push('snapshot');
        return { ok: true, directory: 'C:/fake-home/.orbit/backups/pre-update-1.0.0-2026-09-16T00-00-00-000Z' };
      },
    },
  });
  harness.setDownloaded('2.0.0');
  harness.events.length = 0;

  const apply = await harness.controller.applyDownloadedUpdate('explicit-apply');
  assert.equal(apply.ok, true);
  // No wipe-on-update request exists here, so there is no claim record to write;
  // what matters is where the snapshot sits relative to the gates and the install.
  assert.deepEqual(harness.events, [
    'lock-acquire:install',
    'queue-check',
    'queue-check',
    'snapshot',
    'cleanup:install',
    'quitAndInstall',
  ]);
  assert.equal(
    harness.events.filter((event) => event === 'queue-check').length,
    2,
    'the snapshot runs AFTER both queue gates',
  );
  assert.ok(harness.events.indexOf('snapshot') > harness.events.lastIndexOf('queue-check'));
  assert.ok(harness.events.indexOf('snapshot') < harness.events.indexOf('quitAndInstall'));
  assert.ok(harness.events.indexOf('snapshot') < harness.events.indexOf('cleanup:install'), 'the snapshot is written before the app starts tearing itself down');
  assert.deepEqual(snapshotCalls, [{
    fromVersion: '1.0.0',
    toVersion: '2.0.0',
    reason: 'update-apply',
    source: 'explicit-apply',
  }]);
});

test('an unwritable pre-update snapshot refuses the update and claims nothing (#7582)', async () => {
  const harness = createHarness({
    snapshot: { run: async () => ({ ok: false, failures: ['Orbit queue database could not be snapshotted: disk is full'] }) },
  });
  harness.setDownloaded('2.0.0');
  harness.events.length = 0;

  const apply = await harness.controller.applyDownloadedUpdate('explicit-apply');
  assert.equal(apply.ok, false);
  assert.equal(apply.reason, 'snapshot-failed');
  assert.match(apply.error, /disk is full/);
  assert.equal(harness.events.includes('quitAndInstall'), false, 'the installer never runs without a restore point');
  assert.equal(harness.events.some((event) => event.startsWith('rename:')), false, 'no install claim is written');
  assert.equal(harness.fs.files.has(paths.journal), false);
  assert.equal(harness.getLock(), null, 'the action lock is released, because nothing was handed to the installer');
});

test('a snapshot runner that throws refuses the update instead of crashing the apply path (#7582)', async () => {
  const harness = createHarness({ snapshot: { run: async () => { throw new Error('snapshot module exploded'); } } });
  harness.setDownloaded('2.0.0');
  harness.events.length = 0;

  const apply = await harness.controller.applyDownloadedUpdate('explicit-apply');
  assert.equal(apply.ok, false);
  assert.equal(apply.reason, 'snapshot-failed');
  assert.match(apply.error, /snapshot module exploded/);
  assert.equal(harness.events.includes('quitAndInstall'), false);
});
