import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const settingsSource = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const dashboardSource = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} should exist`);
  const braceStart = source.indexOf('{', match.index);
  let depth = 0;
  for (let index = braceStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(match.index, index + 1);
  }
  throw new Error(`Could not extract ${name}`);
}

function createMainActions({ gate, quitAndInstall, teardown } = {}) {
  const context = {
    _queueIdleForUpdateGate: gate || (async () => ({ idle: true })),
    _updateReady: true,
    _updatesStatus: { state: 'downloaded' },
    autoUpdater: { quitAndInstall: quitAndInstall || (() => {}) },
    _teardownOrbitDataForReset: teardown || (async () => ({ ok: true })),
    app: { relaunch() {}, exit() {} },
  };
  const lockDeclaration = mainSource.match(/let _updateActionInFlight = null;/)?.[0];
  assert.equal(lockDeclaration, 'let _updateActionInFlight = null;', 'apply and reset should share one module lock');
  vm.runInNewContext(`
    ${lockDeclaration}
    const _updateWipeTransactionTestDouble = {
      async applyDownloadedUpdate() {
        if (_updateActionInFlight) {
          return { ok: false, reason: 'action-in-progress', message: 'An update or reset is already in progress.' };
        }
        _updateActionInFlight = 'install';
        let latched = false;
        try {
          const gate = await _queueIdleForUpdateGate();
          if (!gate.idle) return { ok: false, reason: gate.reason || 'queue-busy' };
          if (!_updateReady && _updatesStatus.state !== 'downloaded') return { ok: false, reason: 'update-not-downloaded' };
          const finalGate = await _queueIdleForUpdateGate();
          if (!finalGate.idle) return { ok: false, reason: finalGate.reason || 'queue-busy' };
          autoUpdater.quitAndInstall();
          latched = true;
          return { ok: true };
        } catch (error) {
          return { ok: false, reason: 'install-failed', error: error.message };
        } finally {
          if (!latched) _updateActionInFlight = null;
        }
      },
    };
    function _getUpdateWipeTransaction() { return _updateWipeTransactionTestDouble; }
    ${extractFunction(mainSource, '_applyDownloadedUpdateWithQueueGate')}
    ${extractFunction(mainSource, '_resetOrbitWithQueueGate')}
    this.actions = {
      apply: _applyDownloadedUpdateWithQueueGate,
      reset: _resetOrbitWithQueueGate,
      getLock: () => _updateActionInFlight,
      releaseInstallLock: () => { if (_updateActionInFlight === 'install') _updateActionInFlight = null; },
    };
  `, context);
  return { actions: context.actions, context };
}

test('rapid Apply calls and cross-surface Reset share one single-flight lock', async () => {
  let gateCalls = 0;
  let releaseFirstGate;
  const gate = () => {
    gateCalls += 1;
    if (gateCalls === 1) return new Promise((resolve) => { releaseFirstGate = resolve; });
    return Promise.resolve({ idle: true });
  };
  const { actions } = createMainActions({ gate });

  const firstApply = actions.apply();
  await Promise.resolve();
  assert.equal(actions.getLock(), 'install');

  const secondApply = await actions.apply();
  const competingReset = await actions.reset();
  for (const result of [secondApply, competingReset]) {
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'action-in-progress');
    assert.equal(result.message, 'An update or reset is already in progress.');
  }
  assert.equal(gateCalls, 1, 'rejected competing actions must not probe queue state');

  releaseFirstGate({ idle: true });
  assert.equal((await firstApply).ok, true);
  assert.equal(gateCalls, 2, 'the successful Apply must probe at entry and again before install');
  assert.equal(actions.getLock(), 'install', 'approved install owns the shared lock through termination');

  assert.equal((await actions.reset()).reason, 'action-in-progress');
  actions.releaseInstallLock();
  assert.equal((await actions.reset()).ok, true, 'Reset should proceed after successful Apply releases the lock');
  assert.equal(actions.getLock(), null);
});

test('rapid Reset calls reject the second call before another queue probe', async () => {
  let gateCalls = 0;
  let releaseFirstGate;
  const gate = () => {
    gateCalls += 1;
    if (gateCalls === 1) return new Promise((resolve) => { releaseFirstGate = resolve; });
    return Promise.resolve({ idle: true });
  };
  const { actions } = createMainActions({ gate });

  const firstReset = actions.reset();
  await Promise.resolve();
  const secondReset = await actions.reset();
  assert.equal(secondReset.reason, 'action-in-progress');
  assert.equal(gateCalls, 1);

  releaseFirstGate({ idle: true });
  assert.equal((await firstReset).ok, true);
  assert.equal(gateCalls, 2);
  assert.equal(actions.getLock(), null);
});

test('moment-of-action queue probes abort Apply and Reset before destructive work', async () => {
  let applyGateCalls = 0;
  let quitCalls = 0;
  const applyHarness = createMainActions({
    gate: async () => (++applyGateCalls === 1 ? { idle: true } : { idle: false, reason: 'queue-busy' }),
    quitAndInstall: () => { quitCalls += 1; },
  });
  const applyResult = await applyHarness.actions.apply();
  assert.equal(applyResult.reason, 'queue-busy');
  assert.equal(applyGateCalls, 2);
  assert.equal(quitCalls, 0, 'quitAndInstall must not run when the second probe is busy');
  assert.equal(applyHarness.actions.getLock(), null);

  let resetGateCalls = 0;
  let teardownCalls = 0;
  const resetHarness = createMainActions({
    gate: async () => (++resetGateCalls === 1 ? { idle: true } : { idle: false, reason: 'queue-busy' }),
    teardown: async () => { teardownCalls += 1; return { ok: true }; },
  });
  const resetResult = await resetHarness.actions.reset();
  assert.equal(resetResult.reason, 'queue-busy');
  assert.equal(resetGateCalls, 2);
  assert.equal(teardownCalls, 0, 'reset teardown must not run when the second probe is busy');
  assert.equal(resetHarness.actions.getLock(), null);
});

test('the shared lock releases after Apply and Reset failures', async () => {
  let quitShouldThrow = true;
  const applyHarness = createMainActions({
    quitAndInstall: () => {
      if (quitShouldThrow) throw new Error('simulated install failure');
    },
  });
  const failedApply = await applyHarness.actions.apply();
  assert.equal(failedApply.reason, 'install-failed');
  assert.match(failedApply.error, /simulated install failure/);
  assert.equal(applyHarness.actions.getLock(), null);
  quitShouldThrow = false;
  assert.equal((await applyHarness.actions.apply()).ok, true);
  assert.equal(applyHarness.actions.getLock(), 'install');
  applyHarness.actions.releaseInstallLock();

  let teardownShouldThrow = true;
  const resetHarness = createMainActions({
    teardown: async () => {
      if (teardownShouldThrow) throw new Error('simulated teardown failure');
      return { ok: true };
    },
  });
  await assert.rejects(resetHarness.actions.reset(), /simulated teardown failure/);
  assert.equal(resetHarness.actions.getLock(), null);
  teardownShouldThrow = false;
  assert.equal((await resetHarness.actions.reset()).ok, true);
});

test('Settings surfaces in-progress, queue-busy, and rejected IPC failures distinctly', async () => {
  const notifications = [];
  const context = {
    _updatesPanelState: { queueIdle: true },
    updatesRefreshQueueIdle: async () => {},
    _updatesNotify: (message, type) => notifications.push({ message, type }),
    updatesSyncResetButton() {},
    document: { getElementById: () => ({ value: 'RESET ORBIT' }) },
    window: { orbit: { updates: {} } },
    String,
  };
  vm.runInNewContext(`
    ${extractFunction(settingsSource, 'updatesApplyDownloaded')}
    ${extractFunction(settingsSource, 'updatesResetOrbit')}
    this.applyUpdate = updatesApplyDownloaded;
    this.resetOrbit = updatesResetOrbit;
  `, context);

  context.window.orbit.updates.apply = async () => ({ ok: false, reason: 'action-in-progress' });
  context.window.orbit.updates.reset = async () => ({ ok: false, reason: 'action-in-progress' });
  await context.applyUpdate();
  await context.resetOrbit();
  assert.deepEqual(notifications.splice(0), [
    { message: 'An update or reset is already in progress.', type: 'error' },
    { message: 'An update or reset is already in progress.', type: 'error' },
  ]);

  context.window.orbit.updates.apply = async () => ({ ok: false, reason: 'queue-busy' });
  context.window.orbit.updates.reset = async () => ({ ok: false, reason: 'queue-busy' });
  await context.applyUpdate();
  await context.resetOrbit();
  assert.deepEqual(notifications.splice(0).map(({ message }) => message), [
    'Finish or stop running sessions first.',
    'Finish or stop running sessions first.',
  ]);

  context.window.orbit.updates.apply = async () => { throw new Error('apply IPC exploded'); };
  await context.applyUpdate();
  assert.equal(notifications.at(-1).message, 'apply IPC exploded');
});

async function runTaskbarApply(apply) {
  const toasts = [];
  const context = {
    _orbitUpdateStatus: { state: 'downloaded' },
    window: { orbit: { updates: { apply } } },
    showToast: (message, type) => toasts.push({ message, type }),
    String,
  };
  vm.runInNewContext(`
    ${extractFunction(dashboardSource, 'orbitUpdateIndicatorAction')}
    this.run = orbitUpdateIndicatorAction;
  `, context);
  await context.run();
  return toasts;
}

test('taskbar Apply visibly reports in-progress, queue-busy, and rejected calls', async () => {
  assert.deepEqual(await runTaskbarApply(async () => ({ ok: false, reason: 'action-in-progress' })), [
    { message: 'An update or reset is already in progress.', type: 'error' },
  ]);
  assert.deepEqual(await runTaskbarApply(async () => ({ ok: false, reason: 'queue-busy' })), [
    { message: 'Finish or stop running sessions first.', type: 'error' },
  ]);
  assert.deepEqual(await runTaskbarApply(async () => { throw new Error('taskbar IPC exploded'); }), [
    { message: 'taskbar IPC exploded', type: 'error' },
  ]);
});
