import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';

const main = readFileSync(resolve('electron/main.js'), 'utf8');

function section(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} not found`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `${endMarker} not found after ${startMarker}`);
  return source.slice(start, end);
}

function makeRenderer({ apollo = false } = {}) {
  return {
    isDestroyed: () => false,
    getParentWindow: () => null,
    webContents: {
      isDestroyed: () => false,
      getURL: () => `http://127.0.0.1:4853/${apollo ? '#apollo' : ''}`,
      executeJavaScript: async () => true,
    },
  };
}

test('a rejected deferred reset is handled before Electron can write an unhandled-rejection crash report', async () => {
  const lifecycle = section(main, 'function _runFreshOnboardingLifecycle', "ipcMain.handle('devtools:resetOnboarding'");
  const handler = section(main, "process.on('unhandledRejection'", '// #923 diag: log the exit path');
  const crashReports = [];
  const fakeProcess = new EventEmitter();
  const context = vm.createContext({
    Promise,
    setTimeout,
    orbitStartupLog: () => {},
    _prepareFreshOnboardingLifecycle: async () => { throw new Error('renderer reset failed'); },
    _finishFreshOnboardingRendererLifecycle: async () => {},
    process: fakeProcess,
    appendFileSync: () => {},
    orbitLog: 'test.log',
    Sentry: { captureException: () => {} },
    writeElectronCrashReport: (...args) => crashReports.push(args),
    console,
  });
  vm.runInContext(`${handler}\nlet _freshOnboardingLifecycle = null;\n${lifecycle}\nglobalThis.runLifecycle = _runFreshOnboardingLifecycle;`, context);

  const bridgeUnhandledRejection = (reason) => fakeProcess.emit('unhandledRejection', reason);
  process.on('unhandledRejection', bridgeUnhandledRejection);
  try {
    const deferred = context.runLifecycle({}, { deferRendererReload: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(crashReports.length, 0, 'renderer reset failure must not reach Electron crash-report writer');
    await assert.rejects(deferred, /renderer reset failed/);
  } finally {
    process.removeListener('unhandledRejection', bridgeUnhandledRejection);
  }
});

test('a renderer failure after server reset is reported as an explicit partial reset', async () => {
  const prepare = section(main, 'function _createFreshOnboardingPartialResetError', 'function _runFreshOnboardingLifecycle');
  const logs = [];
  const dashboardEvents = [];
  const context = vm.createContext({
    serverPort: 4853,
    _readConfigForFirstLaunch: () => ({ config: {} }),
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, onboardingSessionId: 'fresh-session' }) }),
    _primeFreshOnboardingRendererReset: async () => { throw new Error('Apollo is still navigating'); },
    orbitStartupLog: (message) => logs.push(message),
    _sendToDashboard: (...args) => dashboardEvents.push(args),
  });
  vm.runInContext(`${prepare}\nglobalThis.prepare = _prepareFreshOnboardingLifecycle;`, context);

  await assert.rejects(
    context.prepare(),
    (error) => error?.code === 'fresh_onboarding_reset_partial'
      && error?.onboardingSessionId === 'fresh-session'
      && /server onboarding state was reset/.test(error.message),
  );
  assert.ok(logs.some((message) => message.includes('Fresh onboarding reset is partial')));
  assert.equal(dashboardEvents[0]?.[0], 'onboarding-reset-partial');
  assert.equal(dashboardEvents[0]?.[1]?.code, 'fresh_onboarding_reset_partial');
  assert.equal(dashboardEvents[0]?.[1]?.onboardingSessionId, 'fresh-session');
  assert.match(dashboardEvents[0]?.[1]?.message || '', /renderer storage could not be cleared/);
});

test('a slow Apollo navigation beyond the old five-second deadline still primes renderer storage', async () => {
  const rendererReset = section(main, 'function _freshOnboardingUrlKey', 'function _waitForRendererReady');
  const dashboard = makeRenderer();
  const apollo = makeRenderer({ apollo: true });
  let polls = 0;
  let now = 0;
  let createCalls = 0;
  const context = vm.createContext({
    FRESH_ONBOARDING_RESET_MARKER_KEY: 'marker',
    FRESH_ONBOARDING_LOCAL_STORAGE_KEYS: [],
    FRESH_ONBOARDING_RENDERER_RESET_TIMEOUT_MS: 20_000,
    FRESH_ONBOARDING_RENDERER_RESET_POLL_INTERVAL_MS: 50,
    FRESH_ONBOARDING_RENDERER_RESET_CREATE_ATTEMPTS: 2,
    win: dashboard,
    BrowserWindow: { getAllWindows: () => (polls >= 6 ? [dashboard, apollo] : [dashboard]) },
    createApolloWindow: () => { createCalls += 1; },
    destroyApolloWindow: () => {},
    orbitStartupLog: () => {},
    setTimeout: (resolve) => { polls += 1; resolve(); },
    Date: { now: () => { now += 1000; return now; } },
  });
  vm.runInContext(`${rendererReset}\nglobalThis.prime = _primeFreshOnboardingRendererReset;`, context);

  await context.prime('fresh-session');
  assert.equal(createCalls, 1);
  assert.ok(polls >= 6, 'fixture must exceed the former five-second renderer deadline');
});

test('a stalled Apollo window is destroyed and recreated once before partial reset is reported', async () => {
  const rendererReset = section(main, 'function _freshOnboardingUrlKey', 'function _waitForRendererReady');
  const dashboard = makeRenderer();
  let now = 0;
  let createCalls = 0;
  let destroyCalls = 0;
  const context = vm.createContext({
    FRESH_ONBOARDING_RESET_MARKER_KEY: 'marker',
    FRESH_ONBOARDING_LOCAL_STORAGE_KEYS: [],
    FRESH_ONBOARDING_RENDERER_RESET_TIMEOUT_MS: 20_000,
    FRESH_ONBOARDING_RENDERER_RESET_POLL_INTERVAL_MS: 50,
    FRESH_ONBOARDING_RENDERER_RESET_CREATE_ATTEMPTS: 2,
    win: dashboard,
    BrowserWindow: { getAllWindows: () => [dashboard] },
    createApolloWindow: () => { createCalls += 1; },
    destroyApolloWindow: () => { destroyCalls += 1; },
    orbitStartupLog: () => {},
    setTimeout: (resolve) => resolve(),
    Date: { now: () => { now += 1000; return now; } },
  });
  vm.runInContext(`${rendererReset}\nglobalThis.prime = _primeFreshOnboardingRendererReset;`, context);

  await assert.rejects(context.prime('fresh-session'), /was created but did not navigate to #apollo after 2 attempts/);
  assert.equal(createCalls, 2);
  assert.equal(destroyCalls, 1);
});
