import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

const root = process.cwd();
const main = readFileSync(join(root, 'electron', 'main.js'), 'utf8');
const preload = readFileSync(join(root, 'electron', 'preload.cjs'), 'utf8');
const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
const queue = readFileSync(join(root, 'src', 'queue.js'), 'utf8');
const dashboard = readFileSync(join(root, 'src', 'dashboard.html'), 'utf8');

function section(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} not found`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `${endMarker} not found after ${startMarker}`);
  return source.slice(start, end);
}

function freshLifecycleHarness({ includeApollo = true } = {}) {
  const scripts = [];
  const dialogs = [];
  const fetchCalls = [];
  const config = { port: 4853, projects: { preserved: { path: 'C:/preserved' } } };
  const makeWindow = (url) => ({
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      getURL: () => url,
      executeJavaScript: async (script) => { scripts.push(script); return true; },
      reload: () => {},
    },
  });
  const dashboardWindow = makeWindow('http://127.0.0.1:4853/?_t=1');
  const windows = includeApollo
    ? [dashboardWindow, makeWindow('http://127.0.0.1:4853/#apollo')]
    : [dashboardWindow];
  const context = vm.createContext({
    BrowserWindow: { getAllWindows: () => windows },
    win: dashboardWindow,
    serverPort: 4853,
    dialog: { showMessageBox: async (...args) => { dialogs.push(args); return { response: 1 }; } },
    fetch: async (url, options = {}) => {
      fetchCalls.push({ url, options });
      if (options.method === 'POST') return { ok: true, status: 200, json: async () => ({ ok: true, onboardingSessionId: 'fresh-session' }) };
      return { ok: true, status: 200 };
    },
    _readConfigForFirstLaunch: () => ({ config, readable: true }),
    _isFreshInstall: () => true,
    _isOnboardingInProgress: () => false,
    _isCompletedOnboarding: () => false,
    _sendShowFirstLaunchOverlay: () => {},
    _sendFirstLaunchReady: () => {},
    waitForDashboardApolloReady: async () => {},
    openApolloForFirstLaunch: async () => {},
    createApolloWindow: () => {},
    ipcMain: { once: () => {}, removeListener: () => {} },
    orbitStartupLog: () => {},
    setTimeout: (callback) => { queueMicrotask(callback); return 1; },
    clearTimeout: () => {},
    queueMicrotask,
  });
  const lifecycle = section(main, 'const FRESH_ONBOARDING_RESET_MARKER_KEY', "ipcMain.handle('devtools:resetOnboarding'");
  vm.runInContext(`${lifecycle}\nglobalThis.__freshRun = _runFreshOnboardingLifecycle;`, context);
  return { config, context, dialogs, fetchCalls, scripts };
}

test('Apollo persistence has an onboarding-owned namespace and retirement marker', () => {
  assert.match(queue, /onboarding_session_id TEXT/);
  assert.match(queue, /retired_at INTEGER/);
  assert.match(queue, /idx_apollo_conversations_onboarding_session/);

  const reset = section(server, 'function _resetFreshOnboardingServerState', "app.post('/api/onboarding/reset-qubic'");
  assert.match(reset, /UPDATE apollo_conversations[\s\S]*WHERE onboarding_session_id IS NOT NULL[\s\S]*retired_at IS NULL/);
  assert.doesNotMatch(reset, /DELETE FROM apollo_conversations/);

  const list = section(server, "app.get('/apollo/conversations'", '// -- Apollo Folders');
  assert.match(list, /WHERE retired_at IS NULL/);
  assert.match(list, /onboarding_session_id/);
});


test('Electron lifecycle orders server reset, renderer store reset, reload, then guided open', () => {
  const prepare = section(main, 'async function _prepareFreshOnboardingLifecycle', 'function _runFreshOnboardingLifecycle');
  assert.ok(prepare.indexOf('_preflightFreshOnboardingLifecycle(port)') < prepare.indexOf('/api/onboarding/reset-full'));
  assert.ok(prepare.indexOf('/api/onboarding/reset-full') < prepare.indexOf('_primeFreshOnboardingRendererReset'));
  assert.match(prepare, /X-Orbit-Onboarding-Lifecycle': 'electron'/);
  assert.match(server, /_req\.get\('x-orbit-onboarding-lifecycle'\) !== 'electron'[\s\S]*electron_lifecycle_required/);

  const finish = section(main, 'async function _finishFreshOnboardingRendererLifecycle', 'async function _prepareFreshOnboardingLifecycle');
  assert.ok(finish.indexOf("_waitForRendererReady('apollo:renderer-ready'") < finish.indexOf("_waitForRendererReady('dashboard:apollo-ready'"));
  assert.ok(finish.indexOf("_waitForRendererReady('dashboard:apollo-ready'") < finish.indexOf('clearMarkerScript'));
  assert.ok(finish.indexOf('clearMarkerScript') < finish.indexOf('openApolloForFirstLaunch'));

  for (const key of ['orbit_apollo_history', 'orbit_apollo_event_queue_v1', 'orbit_apollo_pending_context']) {
    assert.match(main, new RegExp(key));
  }
  assert.match(main, /orbit\.tour\.seen\./);
  assert.match(preload, /resetOnboardingFlags: \(options\) => ipcRenderer\.invoke\('reset-onboarding-flags', options\)/);
});

test('Fresh Start preflight preserves state when Apollo is unavailable', async () => {
  const harness = freshLifecycleHarness({ includeApollo: false });
  const before = JSON.parse(JSON.stringify(harness.config));

  await assert.rejects(
    harness.context.__freshRun({}, { deferRendererReload: true }),
    /Apollo window is unavailable/,
  );
  await Promise.resolve();

  assert.equal(harness.fetchCalls.filter(({ options }) => options.method === 'POST').length, 0);
  assert.deepEqual(harness.config, before);
  assert.equal(harness.dialogs.length, 1);
  assert.equal(harness.dialogs[0].at(-1).title, 'Fresh Start did not begin');
});

test('Fresh Start recovery retries renderer lifecycle without a second reset', async () => {
  const harness = freshLifecycleHarness();
  vm.runInContext(`
    globalThis.__counts = { prime: 0, finish: 0 };
    globalThis.__surface = null;
    _primeFreshOnboardingRendererReset = async () => { globalThis.__counts.prime += 1; };
    _finishFreshOnboardingRendererLifecycle = async () => {
      globalThis.__counts.finish += 1;
      if (globalThis.__counts.finish === 1) throw new Error('Apollo renderer-ready timed out');
    };
    _surfaceFreshOnboardingLifecycleFailure = (err, retry) => { globalThis.__surface = { err, retry }; };
  `, harness.context);

  await assert.rejects(
    (() => {
      const done = harness.context.__freshRun();
      vm.runInContext('_freshOnboardingLifecycle.prepared.catch(() => {});', harness.context);
      return done;
    })(),
    /Apollo renderer-ready timed out/,
  );
  await Promise.resolve();

  assert.equal(harness.fetchCalls.filter(({ options }) => options.method === 'POST').length, 1);
  assert.match(harness.context.__surface.err.message, /renderer-ready timed out/);
  assert.ok(harness.scripts.some((script) => script.includes('orbit_apollo_fresh_onboarding_reset_v1')));

  await harness.context.__surface.retry();

  assert.equal(harness.context.__counts.prime, 2);
  assert.equal(harness.context.__counts.finish, 2);
  assert.equal(harness.fetchCalls.filter(({ options }) => options.method === 'POST').length, 1);
});

test('Fresh Start happy path still resets once before renderer lifecycle', async () => {
  const harness = freshLifecycleHarness();
  vm.runInContext(`
    globalThis.__counts = { prime: 0, finish: 0 };
    _primeFreshOnboardingRendererReset = async () => { globalThis.__counts.prime += 1; };
    _finishFreshOnboardingRendererLifecycle = async () => { globalThis.__counts.finish += 1; };
  `, harness.context);

  const result = await harness.context.__freshRun();

  assert.equal(result.onboardingSessionId, 'fresh-session');
  assert.equal(harness.context.__counts.prime, 1);
  assert.equal(harness.context.__counts.finish, 1);
  assert.equal(harness.fetchCalls.filter(({ options }) => options.method === 'POST').length, 1);
});

test('all desktop fresh-onboarding entry points use the lifecycle coordinator', () => {
  assert.match(main, /ipcMain\.handle\('devtools:resetOnboarding'[\s\S]*?_runFreshOnboardingLifecycle\(/);
  assert.match(main, /ipcMain\.handle\('reset-onboarding-flags'[\s\S]*?_runFreshOnboardingLifecycle\(/);
  assert.match(main, /ipcMain\.on\('first-launch-open-orbit'[\s\S]*?_runFreshOnboardingLifecycle\(/);

  const settingsReset = section(dashboard, 'async function setupResetOnboardingFromSettings', 'function setupSettingsInit');
  assert.match(settingsReset, /resetOnboardingFlags/);
  assert.doesNotMatch(settingsReset, /fetch\('\/api\/onboarding\/reset-full'/);

  const devReset = section(dashboard, 'async function dtResetOnboarding', 'async function dtDeleteAccount');
  assert.match(devReset, /window\.orbit\.devtools\.resetOnboarding/);
  assert.doesNotMatch(devReset, /PATCH active config|method: 'PATCH'/);
});


test('changed dashboard inline scripts compile', () => {
  const blocks = [];
  const scriptPattern = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = scriptPattern.exec(dashboard)) !== null) {
    if (/\bsrc\s*=/.test(match[1])) continue;
    if (/type\s*=\s*["'](?!text\/javascript|module|application\/javascript)/i.test(match[1])) continue;
    blocks.push(match[2]);
  }
  assert.ok(blocks.length > 0);
  blocks.forEach((code, index) => new vm.Script(code, { filename: `dashboard-inline-${index}.js` }));
});
