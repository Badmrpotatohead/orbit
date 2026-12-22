import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const DASHBOARD_SOURCE = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const MAIN_SOURCE = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

function section(startMarker, endMarker) {
  const start = DASHBOARD_SOURCE.indexOf(startMarker);
  const end = DASHBOARD_SOURCE.indexOf(endMarker, start);
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing end marker: ${endMarker}`);
  return DASHBOARD_SOURCE.slice(start, end);
}

const HOTKEY_SOURCE = section('var HOTKEY_LABELS = {', '// ── Sivants Account Panel');
const BACKUP_SOURCE = section('// ── Backup Export / Import', '// ── Access Tokens management');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

async function settle() {
  await new Promise(setImmediate);
  await new Promise(setImmediate);
}

function buildHost({ hotkeys, backup, confirm = () => true } = {}) {
  const dom = new JSDOM(`
    <div id="hotkeys-bindings-list"></div>
    <div id="modal" class="hidden"><h2 id="modal-title"></h2><div id="modal-body"></div></div>
  `);
  const toasts = [];
  const timers = [];
  const context = vm.createContext({
    console,
    document: dom.window.document,
    KeyboardEvent: dom.window.KeyboardEvent,
    confirm,
    state: {},
    showToast(message, type) { toasts.push({ message, type }); },
    esc(value) {
      return String(value ?? '')
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');
    },
    userSafeErrorMessage(error, fallback) { return error?.message || fallback; },
    _isWebTunnelSession() { return false; },
    setTimeout(callback) { timers.push(callback); return timers.length; },
    clearTimeout() {},
  });
  context.window = context;
  context.globalThis = context;
  context.orbit = { isElectron: true, hotkeys: hotkeys || {}, backup: backup || {}, send() {} };
  context.openModal = (title, html) => {
    dom.window.document.getElementById('modal-title').textContent = title;
    dom.window.document.getElementById('modal-body').innerHTML = html;
    dom.window.document.getElementById('modal').className = 'flex';
  };
  context.closeModal = () => {
    dom.window.document.getElementById('modal').className = 'hidden';
  };
  vm.runInContext(HOTKEY_SOURCE, context, { filename: 'dashboard-hotkeys.js' });
  vm.runInContext(BACKUP_SOURCE, context, { filename: 'dashboard-backup.js' });
  vm.runInContext("_hotkeyConfig = { snip: 'Control+Shift+Q', snipAlt: 'F3', apolloAi: 'Control+`' }; _hotkeyDefaults = { snip: 'Control+Shift+Q', snipAlt: 'F3', apolloAi: 'Control+`' };", context);
  context.hotkeysPanelRender();
  return { context, dom, timers, toasts };
}

function press(host, key = 'K', options = { ctrlKey: true }) {
  host.dom.window.document.dispatchEvent(new host.dom.window.KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...options,
  }));
}

function mountApplyControls(host) {
  host.context.openModal('Confirm Import', `
    <p id="backup-apply-error" class="hidden"></p>
    <button id="backup-apply-btn">Import</button>
    <button id="backup-apply-dismiss-btn">Cancel</button>
  `);
  vm.runInContext("_backupImportTmpDir = 'C:\\\\tmp\\\\orbit-import';", host.context);
}

function mountCreateControls(host, paths = ['C:\\one', 'C:\\two']) {
  host.context.openModal('Import Complete', `
    <div id="import-dir-results" class="hidden"></div>
    <div id="import-dir-actions"><button id="import-create-dirs-btn">Create Directories</button><button id="import-skip-dirs-btn">Skip</button></div>
  `);
  vm.runInContext(`_importMissingPaths = ${JSON.stringify(paths)};`, host.context);
}

test('hotkey bind succeeds and cancellation stays quiet', async () => {
  const calls = [];
  const host = buildHost({ hotkeys: { rebind: async (...args) => { calls.push(args); return { ok: true }; } } });

  assert.equal(host.context.hotkeyStartRebind('snip'), true);
  press(host, 'Escape', {});
  await settle();
  assert.equal(calls.length, 0);
  assert.equal(host.toasts.length, 0);
  assert.equal(host.dom.window.document.querySelector('#hotkey-badge-snip').textContent, 'Control+Shift+Q');

  host.context.hotkeyStartRebind('snip');
  press(host);
  await settle();
  assert.deepEqual(calls, [['snip', 'Control+K']]);
  assert.equal(host.dom.window.document.querySelector('#hotkey-badge-snip').textContent, 'Control+K');
  assert.equal(host.dom.window.document.querySelector('button[onclick="hotkeyStartRebind(\'snip\')"]').disabled, false);
  host.dom.window.close();
});

test('hotkey conflict cancel is quiet and confirmed reassignment clears then binds', async () => {
  const cancelledCalls = [];
  const cancelled = buildHost({
    confirm: () => false,
    hotkeys: { rebind: async (...args) => { cancelledCalls.push(args); return { ok: false, conflict: 'snipAlt' }; } },
  });
  cancelled.context.hotkeyStartRebind('snip');
  press(cancelled);
  await settle();
  assert.deepEqual(cancelledCalls, [['snip', 'Control+K']]);
  assert.equal(cancelled.toasts.length, 0);
  assert.equal(cancelled.dom.window.document.querySelector('#hotkey-badge-snip').textContent, 'Control+Shift+Q');
  cancelled.dom.window.close();

  const reassignedCalls = [];
  const responses = [{ ok: false, conflict: 'snipAlt' }, { ok: true }, { ok: true }];
  const reassigned = buildHost({ hotkeys: { rebind: async (...args) => { reassignedCalls.push(args); return responses.shift(); } } });
  reassigned.context.hotkeyStartRebind('snip');
  press(reassigned);
  await settle();
  assert.deepEqual(reassignedCalls, [
    ['snip', 'Control+K'], ['snipAlt', ''], ['snip', 'Control+K'],
  ]);
  assert.equal(reassigned.dom.window.document.querySelector('#hotkey-badge-snip').textContent, 'Control+K');
  assert.equal(reassigned.dom.window.document.querySelector('#hotkey-badge-snipAlt').textContent, '—');
  assert.equal(reassigned.toasts.length, 0);
  reassigned.dom.window.close();
});

test('hotkey returned failure and rejected first bind restore the controls with one error', async () => {
  for (const rebind of [
    async () => ({ ok: false, error: 'Shortcut is reserved' }),
    async () => { throw new Error('IPC disconnected'); },
  ]) {
    const host = buildHost({ hotkeys: { rebind } });
    host.context.hotkeyStartRebind('snip');
    press(host);
    assert.equal(host.dom.window.document.querySelector('#hotkey-badge-snip').textContent, 'Registering...');
    await settle();
    assert.equal(host.toasts.length, 1);
    assert.equal(host.toasts[0].type, 'error');
    assert.equal(host.dom.window.document.querySelector('#hotkey-badge-snip').textContent, 'Control+Shift+Q');
    assert.equal(host.dom.window.document.querySelector('button[onclick="hotkeyStartRebind(\'snip\')"]').disabled, false);
    host.dom.window.close();
  }
});

test('rejected conflict clear reports uncertainty without attempting the new bind', async () => {
  const calls = [];
  const host = buildHost({ hotkeys: { rebind: async (...args) => {
    calls.push(args);
    if (calls.length === 1) return { ok: false, conflict: 'snipAlt' };
    throw new Error('clear IPC rejected');
  } } });
  host.context.hotkeyStartRebind('snip');
  press(host);
  await settle();
  assert.deepEqual(calls, [['snip', 'Control+K'], ['snipAlt', '']]);
  assert.equal(host.toasts.length, 1);
  assert.match(host.toasts[0].message, /may be unchanged|review the bindings/i);
  assert.equal(host.dom.window.document.querySelector('#hotkey-badge-snip').textContent, 'Control+Shift+Q');
  host.dom.window.close();
});

test('rejected conflict retry restores the prior binding and reports one recovery error', async () => {
  const calls = [];
  const host = buildHost({ hotkeys: { rebind: async (...args) => {
    calls.push(args);
    if (calls.length === 1) return { ok: false, conflict: 'snipAlt' };
    if (calls.length === 2) return { ok: true };
    if (calls.length === 3) throw new Error('retry IPC rejected');
    return { ok: true };
  } } });
  host.context.hotkeyStartRebind('snip');
  press(host);
  await settle();
  assert.deepEqual(calls, [
    ['snip', 'Control+K'], ['snipAlt', ''], ['snip', 'Control+K'], ['snipAlt', 'F3'],
  ]);
  assert.equal(host.toasts.length, 1);
  assert.match(host.toasts[0].message, /restored/i);
  assert.equal(host.dom.window.document.querySelector('#hotkey-badge-snipAlt').textContent, 'F3');
  host.dom.window.close();
});

test('backup picker keeps cancellation quiet and reports returned or rejected failures once', async () => {
  const cases = [
    { response: { ok: false, cancelled: true }, errors: 0 },
    { response: { ok: false, error: 'Picker unavailable' }, errors: 1 },
    { error: new Error('IPC disconnected'), errors: 1 },
  ];
  for (const item of cases) {
    const host = buildHost({ backup: { importPickFile: async () => {
      if (item.error) throw item.error;
      return item.response;
    } } });
    assert.equal(await host.context._runBackupImport(), false);
    assert.equal(host.toasts.length, item.errors);
    assert.equal(host.dom.window.document.getElementById('modal').className, 'hidden');
    host.dom.window.close();
  }

  const pending = deferred();
  let calls = 0;
  const gated = buildHost({ backup: { importPickFile: async () => { calls++; return pending.promise; } } });
  const first = gated.context._runBackupImport();
  assert.equal(await gated.context._runBackupImport(), false);
  assert.equal(calls, 1);
  pending.resolve({ ok: false, cancelled: true });
  assert.equal(await first, false);
  assert.equal(gated.toasts.length, 0);
  gated.dom.window.close();
});

test('backup analyze preserves passphrase and restores Continue for wrong passphrase, failure, and rejection', async () => {
  const cases = [
    { response: { ok: false, errorClass: 'wrong-passphrase' }, message: /Wrong passphrase/ },
    { response: { ok: false, errorClass: 'invalid-manifest' }, message: /invalid manifest/ },
    { error: new Error('analyze IPC rejected'), message: /Could not analyze this backup/ },
  ];
  for (const item of cases) {
    const host = buildHost({ backup: {
      importPickFile: async () => ({ ok: true, filePath: 'C:\\backup.orbitbackup' }),
      importAnalyze: async () => {
        if (item.error) throw item.error;
        return item.response;
      },
    } });
    await host.context._runBackupImport();
    const pass = host.dom.window.document.getElementById('backup-import-pass');
    pass.value = 'typed secret';
    assert.equal(await host.context.runBackupAnalyze(), false);
    assert.equal(pass.value, 'typed secret');
    assert.equal(host.dom.window.document.getElementById('backup-import-btn').disabled, false);
    assert.equal(host.dom.window.document.getElementById('backup-import-btn').textContent.trim(), 'Continue');
    assert.match(host.dom.window.document.getElementById('backup-import-error').textContent, item.message);
    host.dom.window.close();
  }
});

test('backup analyze maps every native error class to safe retryable copy', async () => {
  const cases = [
    ['file-not-found', /could not be found/i],
    ['unreadable-file', /could not be read/i],
    ['not-orbit-backup', /not an Orbit backup/i],
    ['missing-manifest', /missing its manifest/i],
    ['invalid-manifest', /invalid manifest/i],
    ['truncated-archive', /incomplete or truncated/i],
    ['wrong-passphrase', /Wrong passphrase/i],
  ];
  for (const [errorClass, message] of cases) {
    const host = buildHost({ backup: {
      importPickFile: async () => ({ ok: true, filePath: 'C:\\backup.orbitbackup' }),
      importAnalyze: async () => ({ ok: false, errorClass }),
    } });
    await host.context._runBackupImport();
    const pass = host.dom.window.document.getElementById('backup-import-pass');
    pass.value = 'typed secret';
    assert.equal(await host.context.runBackupAnalyze(), false);
    assert.equal(pass.value, 'typed secret');
    assert.equal(host.dom.window.document.getElementById('backup-import-btn').disabled, false);
    assert.match(host.dom.window.document.getElementById('backup-import-error').textContent, message);
    assert.doesNotMatch(host.dom.window.document.getElementById('backup-import-error').textContent, /backup\.orbitbackup|typed secret|electron-ipc/i);
    host.dom.window.close();
  }
});

test('backup analyze gates duplicate clicks and advances once on success', async () => {
  const pending = deferred();
  let calls = 0;
  const host = buildHost({ backup: {
    importPickFile: async () => ({ ok: true, filePath: 'C:\\backup.orbitbackup' }),
    importAnalyze: async () => { calls++; return pending.promise; },
  } });
  await host.context._runBackupImport();
  host.dom.window.document.getElementById('backup-import-pass').value = 'typed secret';
  const first = host.context.runBackupAnalyze();
  assert.equal(await host.context.runBackupAnalyze(), false);
  assert.equal(calls, 1);
  assert.equal(host.dom.window.document.getElementById('backup-import-btn').disabled, true);
  assert.equal(host.dom.window.document.getElementById('backup-import-dismiss-btn').disabled, true);
  pending.resolve({
    ok: true,
    tmpDir: 'C:\\tmp\\orbit-import',
    slugsToSkip: [],
    vaultSkipCount: 0,
    projectCount: 1,
    vaultEntryCount: 2,
    contextFileCount: 3,
  });
  assert.equal(await first, true);
  assert.equal(host.dom.window.document.getElementById('modal-title').textContent, 'Confirm Import');
  assert.ok(host.dom.window.document.getElementById('backup-apply-btn'));
  host.dom.window.close();
});

test('backup apply returned failure is retryable while rejection is honestly uncertain', async () => {
  const returned = buildHost({ backup: { importApply: async () => ({ ok: false, error: 'Config was locked' }) } });
  mountApplyControls(returned);
  assert.equal(await returned.context.runBackupApply(), false);
  assert.equal(returned.dom.window.document.getElementById('backup-apply-btn').disabled, false);
  assert.equal(returned.dom.window.document.getElementById('backup-apply-btn').textContent, 'Import');
  assert.match(returned.dom.window.document.getElementById('backup-apply-error').textContent, /Config was locked/);
  assert.equal(returned.dom.window.document.getElementById('modal-title').textContent, 'Confirm Import');
  returned.dom.window.close();

  const rejected = buildHost({ backup: { importApply: async () => { throw new Error('apply IPC rejected'); } } });
  mountApplyControls(rejected);
  assert.equal(await rejected.context.runBackupApply(), false);
  assert.equal(rejected.dom.window.document.getElementById('backup-apply-btn').disabled, true);
  assert.equal(rejected.dom.window.document.getElementById('backup-apply-btn').textContent, 'Outcome Unknown');
  assert.equal(rejected.dom.window.document.getElementById('backup-apply-dismiss-btn').textContent, 'Dismiss');
  assert.match(rejected.dom.window.document.getElementById('backup-apply-error').textContent, /may have completed|Do not retry automatically/i);
  rejected.dom.window.close();
});

test('backup apply gates duplicates and shows success only after a confirmed response', async () => {
  const pending = deferred();
  let calls = 0;
  const host = buildHost({ backup: { importApply: async () => { calls++; return pending.promise; } } });
  mountApplyControls(host);
  const first = host.context.runBackupApply();
  assert.equal(await host.context.runBackupApply(), false);
  assert.equal(calls, 1);
  assert.equal(host.dom.window.document.getElementById('backup-apply-dismiss-btn').disabled, true);
  pending.resolve({ ok: true, projectsAdded: 1, vaultEntriesAdded: 2, contextFilesAdded: 3, pathWarnings: [] });
  assert.equal(await first, true);
  assert.equal(host.dom.window.document.getElementById('modal-title').textContent, 'Import Complete');
  assert.match(host.dom.window.document.getElementById('modal-body').textContent, /Import applied successfully/);
  host.dom.window.close();
});

test('create directories keeps mixed results recoverable and scopes retry to failed paths', async () => {
  const host = buildHost({ backup: { createMissingDirs: async () => [
    { path: 'C:\\one', ok: true },
    { path: 'C:\\two', ok: false, error: 'Access denied' },
  ] } });
  mountCreateControls(host);
  assert.equal(await host.context.importCreateDirs(), false);
  assert.equal(host.dom.window.document.getElementById('import-dir-actions').classList.contains('hidden'), false);
  assert.equal(host.dom.window.document.getElementById('import-create-dirs-btn').textContent, 'Retry Failed Directories');
  assert.match(host.dom.window.document.getElementById('import-dir-results').textContent, /created.*Access denied/s);
  assert.equal(vm.runInContext('JSON.stringify(_importMissingPaths)', host.context), JSON.stringify(['C:\\two']));
  assert.equal(host.toasts.length, 0);
  host.dom.window.close();
});

test('create directories gates duplicates, recovers from rejection, and confirms success', async () => {
  const rejected = buildHost({ backup: { createMissingDirs: async () => { throw new Error('create IPC rejected'); } } });
  mountCreateControls(rejected);
  assert.equal(await rejected.context.importCreateDirs(), false);
  assert.equal(rejected.dom.window.document.getElementById('import-dir-actions').classList.contains('hidden'), false);
  assert.equal(rejected.dom.window.document.getElementById('import-create-dirs-btn').textContent, 'Retry Safely');
  assert.match(rejected.dom.window.document.getElementById('import-dir-results').textContent, /may already exist|safe to retry/i);
  assert.equal(rejected.toasts.length, 0);
  rejected.dom.window.close();

  const pending = deferred();
  let calls = 0;
  const success = buildHost({ backup: { createMissingDirs: async () => { calls++; return pending.promise; } } });
  mountCreateControls(success, ['C:\\one']);
  const first = success.context.importCreateDirs();
  assert.equal(await success.context.importCreateDirs(), false);
  assert.equal(calls, 1);
  pending.resolve([{ path: 'C:\\one', ok: true }]);
  assert.equal(await first, true);
  assert.equal(success.toasts.length, 0, 'success waits for the existing confirmation delay');
  success.timers.at(-1)();
  assert.deepEqual(success.toasts, [{ message: '1 directory created', type: 'success' }]);
  success.dom.window.close();
});

test('hotkey IPC treats an empty accelerator as an explicit clear', () => {
  const handlerStart = MAIN_SOURCE.indexOf("ipcMain.handle('hotkeys:rebind'");
  const handlerEnd = MAIN_SOURCE.indexOf("ipcMain.handle('hotkeys:restoreDefaults'", handlerStart);
  const handler = MAIN_SOURCE.slice(handlerStart, handlerEnd);
  const clearBranch = handler.indexOf('if (!newAccelerator)');
  const registerCall = handler.indexOf('globalShortcut.register(newAccelerator');
  assert.ok(clearBranch > 0 && registerCall > clearBranch, 'clear must return before Electron registration');
  assert.match(handler.slice(clearBranch, registerCall), /hotkeys\[action\] = ''[\s\S]*return \{ ok: true \}/);
});
