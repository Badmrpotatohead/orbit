import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const SETTINGS_SOURCE = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const HARNESS_SOURCE = readFileSync(new URL('../src/modules/agent-harness-settings.js', import.meta.url), 'utf8');

function response(body = {}, ok = true, status = ok ? 200 : 500) {
  return { ok, status, json: async () => body };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

async function settle() {
  await new Promise(setImmediate);
  await new Promise(setImmediate);
}

function buildHost(fetch, initialSettings = {}) {
  const dom = new JSDOM('<body></body>');
  const timers = new Map();
  const ipc = [];
  let nextTimerId = 1;
  let toastCount = 0;
  const state = { settings: structuredClone(initialSettings) };
  const context = vm.createContext({
    console,
    document: dom.window.document,
    state,
    fetch,
    setTimeout(callback, delay) {
      const id = nextTimerId++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    requestAnimationFrame(callback) { callback(); return 1; },
    cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem() {} },
    showToast() { toastCount++; },
    URL,
    history: { state: null, replaceState() {} },
  });
  context.window = context;
  context.globalThis = context;
  context.orbit = {
    isElectron: true,
    send(channel, value) {
      ipc.push({ channel, value, localValue: state.settings.closeToTray ?? state.settings.launchAtStartup ?? state.settings.devtoolsRemoteDebugging });
    },
  };
  vm.runInContext(SETTINGS_SOURCE, context, { filename: 'settings.js' });
  vm.runInContext('rerenderSettingsContent = function () { globalThis.rollbackRenderCount++; }; globalThis.rollbackRenderCount = 0;', context);
  dom.window.document.body.innerHTML = context._settingsSaveStatusHtml();
  timers.clear();

  return {
    context,
    dom,
    ipc,
    state,
    timers,
    toastCount: () => toastCount,
    fireNextTimer() {
      const next = timers.entries().next();
      assert.equal(next.done, false, 'expected a queued save timer');
      const [id, timer] = next.value;
      timers.delete(id);
      return timer.callback();
    },
  };
}

test('successful preference save is awaitable, accessible, ordered, and agrees with reload state', async () => {
  const events = [];
  const persisted = { closeToTray: true };
  const host = buildHost(async (url, options) => {
    events.push('fetch');
    assert.equal(url, '/config/settings');
    Object.assign(persisted, JSON.parse(options.body));
    return response({ ok: true });
  }, persisted);
  const originalSend = host.context.orbit.send;
  host.context.orbit.send = (...args) => {
    events.push('ipc');
    originalSend(...args);
  };

  const save = host.context.settingsSetCloseToTray(false);
  assert.equal(host.state.settings.closeToTray, false, 'the control updates optimistically');
  assert.deepEqual(events, ['ipc'], 'native IPC remains immediate and observes the local edit before HTTP');
  assert.equal(host.context.settingsSaveStatus().status, 'saving');
  const region = host.dom.window.document.getElementById('settings-save-status');
  assert.equal(region.getAttribute('role'), 'status');
  assert.equal(region.getAttribute('aria-live'), 'polite');
  assert.equal(region.getAttribute('aria-busy'), 'true');

  const flush = host.fireNextTimer();
  const result = await save;
  await flush;
  assert.equal(result.ok, true);
  assert.deepEqual(events, ['ipc', 'fetch']);
  assert.deepEqual(persisted, { closeToTray: false });
  assert.equal(host.context.settingsSaveStatus().status, 'saved');
  assert.match(region.textContent, /Settings saved/);
  assert.equal(host.toastCount(), 0, 'save state must not emit success toasts');

  const reloaded = buildHost(async () => response(), persisted);
  assert.equal(reloaded.state.settings.closeToTray, false, 'a fresh renderer agrees with the persisted value');
  reloaded.dom.window.close();
  host.dom.window.close();
});

test('HTTP 500 returns a failed result, rolls back, and exposes Retry without a toast', async () => {
  const host = buildHost(async () => response({ error: 'disk is read-only' }, false, 500), { closeToTray: true });

  const save = host.context.settingsSetCloseToTray(false);
  const flush = host.fireNextTimer();
  const result = await save;
  await flush;

  assert.equal(result.ok, false);
  assert.equal(result.errorKind, 'http');
  assert.match(result.error, /HTTP 500/);
  assert.equal(host.state.settings.closeToTray, true);
  assert.deepEqual(host.ipc.map(call => [call.channel, call.value]), [
    ['settings:closeToTray', false],
    ['settings:closeToTray', true],
  ], 'native state is compensated after the rejected write');
  assert.equal(host.context.settingsSaveStatus().status, 'failed');
  const region = host.dom.window.document.getElementById('settings-save-status');
  assert.match(region.textContent, /disk is read-only/);
  assert.equal(region.querySelector('button')?.textContent, 'Retry');
  assert.equal(host.toastCount(), 0);
  host.dom.window.close();
});

test('network rejection rolls back and Retry reapplies the intended value', async () => {
  let attempt = 0;
  const requests = [];
  const host = buildHost(async (_url, options) => {
    attempt++;
    requests.push(JSON.parse(options.body));
    if (attempt === 1) throw new TypeError('offline');
    return response({ ok: true });
  }, { launchAtStartup: false });

  const firstSave = host.context.settingsSetLaunchAtStartup(true);
  const firstFlush = host.fireNextTimer();
  const firstResult = await firstSave;
  await firstFlush;
  assert.equal(firstResult.ok, false);
  assert.equal(firstResult.errorKind, 'network');
  assert.equal(host.state.settings.launchAtStartup, false);
  assert.deepEqual(host.ipc.map(call => call.value), [true, false]);
  assert.match(host.context.settingsSaveStatus().message, /Could not reach Orbit/);

  const retry = host.context.settingsRetrySave();
  assert.equal(host.state.settings.launchAtStartup, true, 'Retry reapplies the failed edit optimistically');
  assert.deepEqual(host.ipc.map(call => call.value), [true, false, true]);
  const retryFlush = host.fireNextTimer();
  const retryResult = await retry;
  await retryFlush;
  assert.equal(retryResult.ok, true);
  assert.equal(host.state.settings.launchAtStartup, true);
  assert.equal(host.context.settingsSaveStatus().status, 'saved');
  assert.deepEqual(requests, [{ launchAtStartup: true }, { launchAtStartup: true }]);
  assert.equal(host.toastCount(), 0);
  host.dom.window.close();
});

test('two rapid edits coalesce to the final value without dropping either awaiter', async () => {
  const requests = [];
  const host = buildHost(async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return response({ ok: true });
  }, { closeToTray: true });

  const first = host.context.settingsSetCloseToTray(false);
  const second = host.context.settingsSetCloseToTray(true);
  assert.equal(host.timers.size, 1, 'the debounce keeps one pending flush');
  const flush = host.fireNextTimer();
  const [firstResult, secondResult] = await Promise.all([first, second]);
  await flush;

  assert.deepEqual(requests, [{ closeToTray: true }]);
  assert.equal(firstResult.ok, true);
  assert.equal(firstResult.superseded, true);
  assert.equal(secondResult.ok, true);
  assert.equal(secondResult.superseded, false);
  assert.equal(host.state.settings.closeToTray, true);
  host.dom.window.close();
});

test('a late older failure cannot roll back a newer successful edit', async () => {
  const firstResponse = deferred();
  const secondResponse = deferred();
  const requests = [];
  const host = buildHost((_url, options) => {
    requests.push(JSON.parse(options.body));
    return requests.length === 1 ? firstResponse.promise : secondResponse.promise;
  }, { devtoolsRemoteDebugging: false });

  const olderSave = host.context.settingsSetRemoteDebugging(true);
  const olderFlush = host.fireNextTimer();
  const newerSave = host.context.settingsSetRemoteDebugging(false);
  firstResponse.resolve(response({ error: 'older write failed' }, false, 500));
  const olderResult = await olderSave;
  await olderFlush;
  assert.equal(olderResult.ok, false);
  assert.equal(olderResult.superseded, true);
  assert.equal(host.state.settings.devtoolsRemoteDebugging, false, 'the newer local edit survives the older failure');
  assert.equal(host.context.settingsSaveStatus().status, 'saving');

  const newerFlush = host.fireNextTimer();
  secondResponse.resolve(response({ ok: true }));
  const newerResult = await newerSave;
  await newerFlush;
  assert.equal(newerResult.ok, true);
  assert.deepEqual(requests, [{ devtoolsRemoteDebugging: true }, { devtoolsRemoteDebugging: false }]);
  assert.equal(host.state.settings.devtoolsRemoteDebugging, false);
  assert.equal(host.context.settingsSaveStatus().status, 'saved');
  host.dom.window.close();
});

test('a late older success cannot overwrite a newer edit and the queued edit persists next', async () => {
  const firstResponse = deferred();
  const secondResponse = deferred();
  const requests = [];
  const persisted = { closeToTray: true };
  const host = buildHost((_url, options) => {
    const patch = JSON.parse(options.body);
    requests.push(patch);
    const pending = requests.length === 1 ? firstResponse : secondResponse;
    return pending.promise.then(result => {
      if (result.ok) Object.assign(persisted, patch);
      return result;
    });
  }, persisted);

  const olderSave = host.context.settingsSetCloseToTray(false);
  const olderFlush = host.fireNextTimer();
  const newerSave = host.context.settingsSetCloseToTray(true);
  firstResponse.resolve(response({ ok: true }));
  await olderSave;
  await olderFlush;
  assert.equal(host.state.settings.closeToTray, true, 'the older success does not repaint local state');

  const newerFlush = host.fireNextTimer();
  secondResponse.resolve(response({ ok: true }));
  await newerSave;
  await newerFlush;
  assert.deepEqual(requests, [{ closeToTray: false }, { closeToTray: true }]);
  assert.deepEqual(persisted, { closeToTray: true });
  assert.equal(host.context.settingsSaveStatus().status, 'saved');
  host.dom.window.close();
});

test('mobile setup writes only the changed field in both directions while preserving either sibling state', async () => {
  const cases = [
    ['mobileSetupSetHiddenFromSidebar', 'mobileSetupHiddenFromSidebar', false, true, 'mobileSetupAutoHideOnPair', false],
    ['mobileSetupSetHiddenFromSidebar', 'mobileSetupHiddenFromSidebar', true, false, 'mobileSetupAutoHideOnPair', true],
    ['mobileSetupSetAutoHideOnPair', 'mobileSetupAutoHideOnPair', false, true, 'mobileSetupHiddenFromSidebar', false],
    ['mobileSetupSetAutoHideOnPair', 'mobileSetupAutoHideOnPair', true, false, 'mobileSetupHiddenFromSidebar', true],
  ];

  for (const [method, key, before, after, siblingKey, sibling] of cases) {
    const persisted = { [key]: before, [siblingKey]: sibling };
    const requests = [];
    const host = buildHost(async (_url, options) => {
      const patch = JSON.parse(options.body);
      requests.push(patch);
      Object.assign(persisted, patch);
      return response({ ok: true });
    }, persisted);

    const save = host.context[method]();
    const flush = host.fireNextTimer();
    assert.equal(await save, true, method);
    await flush;
    assert.deepEqual(requests, [{ [key]: after }], `${method} sends a one-field patch`);
    assert.equal(persisted[siblingKey], sibling, `${method} preserves its sibling`);
    const reloaded = buildHost(async () => response(), persisted);
    assert.equal(reloaded.state.settings[key], after, `${method} survives reload`);
    assert.equal(reloaded.state.settings[siblingKey], sibling, `${method} sibling survives reload`);
    reloaded.dom.window.close();
    host.dom.window.close();
  }
});

test('mobile setup HTTP and network failures restore the saved field without changing its sibling', async () => {
  const cases = [
    ['mobileSetupSetHiddenFromSidebar', 'mobileSetupHiddenFromSidebar', false, 'mobileSetupAutoHideOnPair', false, async () => response({ error: 'disk failed' }, false, 500)],
    ['mobileSetupSetHiddenFromSidebar', 'mobileSetupHiddenFromSidebar', false, 'mobileSetupAutoHideOnPair', true, async () => { throw new TypeError('offline'); }],
    ['mobileSetupSetAutoHideOnPair', 'mobileSetupAutoHideOnPair', true, 'mobileSetupHiddenFromSidebar', false, async () => response({ error: 'disk failed' }, false, 500)],
    ['mobileSetupSetAutoHideOnPair', 'mobileSetupAutoHideOnPair', true, 'mobileSetupHiddenFromSidebar', true, async () => { throw new TypeError('offline'); }],
  ];

  for (const [method, key, saved, siblingKey, sibling, fetch] of cases) {
    const host = buildHost(fetch, { [key]: saved, [siblingKey]: sibling });
    const save = host.context[method]();
    const flush = host.fireNextTimer();
    assert.equal(await save, false, method);
    await flush;
    assert.equal(host.state.settings[key], saved, `${method} restores saved truth`);
    assert.equal(host.state.settings[siblingKey], sibling, `${method} keeps the sibling`);
    assert.equal(host.context.settingsSaveStatus().status, 'failed');
    assert.equal(host.dom.window.document.querySelector('#settings-save-status button')?.textContent, 'Retry');
    host.dom.window.close();
  }
});

test('General and Agent Harness fields use the shared rollback and Retry contract', async () => {
  const host = buildHost(async () => response({ error: 'write rejected' }, false, 500), {
    osNotifyOnCompletion: false,
    agentHarnesses: { codewhale: { executablePath: 'saved.exe' } },
  });

  let save = host.context.settingsSetGeneralPreference('osNotifyOnCompletion', true);
  let flush = host.fireNextTimer();
  let result = await save;
  await flush;
  assert.equal(result.ok, false);
  assert.equal(host.state.settings.osNotifyOnCompletion, false);

  vm.runInContext(HARNESS_SOURCE, host.context, { filename: 'agent-harness-settings.js' });
  save = host.context.settingsSetHarnessField('codewhale', 'executablePath', 'draft.exe');
  flush = host.fireNextTimer();
  result = await save;
  await flush;
  assert.equal(result.ok, false);
  assert.equal(host.state.settings.agentHarnesses.codewhale.executablePath, 'saved.exe');
  assert.match(host.dom.window.document.getElementById('settings-save-status').textContent, /Retry/);
  host.dom.window.close();
});

test('capture save failure rolls back to persisted truth and exposes an inline Retry', async () => {
  const host = buildHost(async () => response({ error: 'capture file locked' }, false, 500));
  host.context._capturesRememberPersisted({ retention: { desktop: { enabled: false } } });
  host.dom.window.document.body.insertAdjacentHTML('beforeend', host.context._capturesSaveStatusHtml());
  const control = host.dom.window.document.createElement('button');
  control.id = 'captures-desktop-retention';
  control.classList.add('on');
  control.setAttribute('aria-checked', 'true');
  host.dom.window.document.body.append(control);

  const result = await host.context.capturesSaveRetention('desktop', 'enabled', true, control);
  assert.equal(result.ok, false);
  assert.equal(control.classList.contains('on'), false);
  assert.equal(control.getAttribute('aria-checked'), 'false');
  const status = host.dom.window.document.getElementById('captures-save-status');
  assert.match(status.textContent, /capture file locked/);
  assert.equal(status.querySelector('button')?.textContent, 'Retry');
  host.dom.window.close();
});

test('a failed older capture write cannot roll back a newer queued edit', async () => {
  const first = deferred();
  const requests = [];
  const host = buildHost(async (_url, options) => {
    requests.push(JSON.parse(options.body));
    if (requests.length === 1) return first.promise;
    return response({ ok: true });
  });
  host.context._capturesRememberPersisted({ retention: { desktop: { enabled: false } } });
  host.dom.window.document.body.insertAdjacentHTML('beforeend', host.context._capturesSaveStatusHtml());
  const control = host.dom.window.document.createElement('button');
  control.id = 'captures-desktop-retention';
  host.dom.window.document.body.append(control);

  control.classList.add('on');
  control.setAttribute('aria-checked', 'true');
  const older = host.context.capturesSaveRetention('desktop', 'enabled', true, control);
  control.classList.remove('on');
  control.setAttribute('aria-checked', 'false');
  const newer = host.context.capturesSaveRetention('desktop', 'enabled', false, control);
  first.resolve(response({ error: 'older failed' }, false, 500));
  const [olderResult, newerResult] = await Promise.all([older, newer]);

  assert.equal(olderResult.superseded, true);
  assert.equal(newerResult.ok, true);
  assert.equal(control.classList.contains('on'), false);
  assert.deepEqual(requests, [
    { retention: { desktop: { enabled: true } } },
    { retention: { desktop: { enabled: false } } },
  ]);
  host.dom.window.close();
});

test('Integrations load failure renders Retry and repeated retry clicks issue one request', async () => {
  let requests = 0;
  const host = buildHost(async () => {
    requests++;
    return response({ error: 'integration service unavailable' }, false, 503);
  });
  const panel = host.dom.window.document.createElement('div');
  panel.id = 'integrations-panel';
  host.dom.window.document.body.append(panel);
  vm.runInContext("_renderIntegrationsPanel = function (target) { target.innerHTML = '<div id=\"integrations-loaded\">Loaded</div>'; };", host.context);

  assert.equal(await host.context.integrationsSettingsInit({ skipGithub: true }), false);
  assert.equal(requests, 1);
  assert.equal(panel.querySelector('[role="alert"]')?.textContent.includes('integration service unavailable'), true);
  assert.equal(panel.querySelector('button')?.textContent, 'Retry');

  const retryResponse = deferred();
  host.context.fetch = async () => {
    requests++;
    return retryResponse.promise;
  };
  const firstRetry = host.context.integrationsSettingsRetry(panel.querySelector('button'));
  const duplicateRetry = host.context.integrationsSettingsRetry(panel.querySelector('button'));
  assert.equal(await duplicateRetry, false);
  assert.equal(requests, 2, 'only one retry request is in flight');
  retryResponse.resolve(response({ integrations: [] }, true, 200));
  assert.equal(await firstRetry, true);
  assert.ok(panel.querySelector('#integrations-loaded'));
  host.dom.window.close();
});
