import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';

import { waitForStartupOnlineWithRetry } from '../electron/startup-online-retry.js';
import { createServerFailureRecord } from '../src/server-failure-record.js';
import { createStartupFailurePayload, formatStartupDiagnostics } from '../src/startup-failure-diagnostics.js';

const MODULE_FAILURE = String.raw`Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@sentry/browser-utils' imported from C:\Users\Alpha Tester\AppData\Local\Programs\Orbit\resources\app.asar\src\server.js`;

test('an immediately exiting child produces a terminal verdict without retries or a live process', async () => {
  const child = spawn(process.execPath, ['-e', `console.error(${JSON.stringify(MODULE_FAILURE)}); process.exit(23)`], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const pid = child.pid;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  let terminal = false;
  const logs = [];
  const cleanupCalls = [];
  const result = await waitForStartupOnlineWithRetry({
    graceMs: 90_000,
    waitForOnline: async () => {
      const code = await exited;
      assert.equal(code, 23);
      terminal = true;
      return false;
    },
    isTerminal: () => terminal,
    getDiagnostics: () => `code=23 signal=null\n[stderr] ${stderr.trim()}`,
    onTerminal: async evidence => {
      cleanupCalls.push(evidence);
      return { ok: true, alreadyStopped: true };
    },
    log: line => logs.push(line),
  });

  assert.equal(result.ready, false);
  assert.equal(result.terminal, true);
  assert.equal(result.retryCount, 0);
  assert.equal(cleanupCalls.length, 1);
  assert.match(logs.join('\n'), /terminal failure/);
  assert.match(logs.join('\n'), /code=23/);
  assert.match(logs.join('\n'), /@sentry\/browser-utils/);
  assert.throws(() => process.kill(pid, 0), /ESRCH|no such process|not found/i);
});

test('exit record and clipboard diagnostics retain module identity but redact the user home', () => {
  const before = {
    generation: 'boot-7390',
    diedAt: '2026-09-10T12:00:00.000Z',
    code: 23,
    signal: null,
    reason: 'Orbit server child exited before becoming online (code=23, signal=null)',
    output: `[stderr] ${MODULE_FAILURE}\nAuthorization: Bearer secret-token-value`,
  };
  const after = createServerFailureRecord(before);
  assert.equal(after.version, 3);
  assert.equal(after.errorClass, 'ERR_MODULE_NOT_FOUND');
  assert.equal(after.offendingModule, '@sentry/browser-utils');
  assert.match(after.importer, /app\.asar\\src\\server\.js/);
  assert.doesNotMatch(JSON.stringify(after), /Alpha Tester|secret-token-value/);
  assert.match(after.output, /@sentry\/browser-utils/);

  const payload = createStartupFailurePayload(after);
  assert.equal(payload.errorClass, 'ERR_MODULE_NOT_FOUND');
  assert.equal(payload.offendingModule, '@sentry/browser-utils');
  assert.equal(payload.exitCode, 23);

  const clipboard = formatStartupDiagnostics(after);
  assert.match(clipboard, /Failure: ERR_MODULE_NOT_FOUND — @sentry\/browser-utils/);
  assert.match(clipboard, /Exit: code=23 signal=null/);
  assert.match(clipboard, /Captured child output \(bounded, redacted\)/);
  assert.match(clipboard, /Authorization: \[REDACTED:bearer-token\]/);
  assert.doesNotMatch(clipboard, /Alpha Tester|secret-token-value/);
});

test('Startup Failed UI exposes diagnostic identity, copy control, and light/dark styling', async () => {
  const [loading, main, preload] = await Promise.all([
    readFile(new URL('../electron/loading.html', import.meta.url), 'utf8'),
    readFile(new URL('../electron/main.js', import.meta.url), 'utf8'),
    readFile(new URL('../electron/preload.cjs', import.meta.url), 'utf8'),
  ]);
  assert.match(loading, /id="failure-class"/);
  assert.match(loading, /id="failure-module"/);
  assert.match(loading, /id="copy-diagnostics-btn"/);
  assert.match(loading, /prefers-color-scheme:dark/);
  assert.match(loading, /failure\.offendingModule/);
  assert.match(main, /surfaced terminal startup failure in loading screen/);
  assert.doesNotMatch(main, /suppressing startup failure while loading screen is visible/);
  assert.match(main, /clipboard\.writeText\(diagnostics\)/);
  assert.match(preload, /copyDiagnostics: \(\) => ipcRenderer\.invoke\('startup:copy-diagnostics'\)/);
});

test('packaged sidecar diagnostics use direct flags and silence dotenv startup tips', async () => {
  const [manager, main, server] = await Promise.all([
    readFile(new URL('../src/server-manager.js', import.meta.url), 'utf8'),
    readFile(new URL('../electron/main.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/server.js', import.meta.url), 'utf8'),
  ]);
  assert.match(manager, /if \(isPackaged\) delete env\.NODE_OPTIONS/);
  assert.match(manager, /'--report-on-fatalerror'/);
  assert.doesNotMatch(manager, /childEnv\.NODE_OPTIONS = merged/);
  assert.match(manager, /Child exited: code=\$\{record\.code \?\? 'null'\} signal=\$\{record\.signal \?\? 'null'\}/);
  assert.match(main, /quiet: true/);
  assert.match(server, /dotenvConfig\(\{ quiet: true \}\)/);
});
