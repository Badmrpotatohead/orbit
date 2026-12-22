// #7491 — a user-initiated quit asks for confirmation while prompts are running.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  countRunningPrompts,
  createQuitConfirmation,
  quitConfirmationDialogOptions,
} from '../electron/quit-confirmation.js';

function harness({ items, response = 1, loadError = null }) {
  const calls = { quit: 0, dialogs: [] };
  const requestQuit = createQuitConfirmation({
    loadActiveItems: async () => { if (loadError) throw loadError; return items; },
    showMessageBox: async (options) => { calls.dialogs.push(options); return { response }; },
    quit: () => { calls.quit += 1; },
  });
  return { requestQuit, calls };
}

test('only executing rows count as running (#7491)', () => {
  assert.equal(countRunningPrompts([
    { status: 'running' }, { status: 'launching' }, { status: 'awaiting_input' },
    { status: 'queued' }, { status: 'pending' }, { status: 'completed' }, {},
  ]), 3);
  assert.equal(countRunningPrompts(null), 0);
});

test('no running prompts quits immediately without a dialog (#7491)', async () => {
  const { requestQuit, calls } = harness({ items: [{ status: 'queued' }] });
  const result = await requestQuit('tray');
  assert.deepEqual(result, { quit: true, count: 0, asked: false });
  assert.equal(calls.quit, 1);
  assert.equal(calls.dialogs.length, 0);
});

test('running prompts ask, and Cancel keeps Orbit open (#7491)', async () => {
  const { requestQuit, calls } = harness({ items: [{ status: 'running' }, { status: 'running' }], response: 1 });
  const result = await requestQuit('tray');
  assert.equal(result.quit, false);
  assert.equal(calls.quit, 0);
  assert.equal(calls.dialogs.length, 1);
  assert.equal(calls.dialogs[0].message, '2 prompts are still running.');
  assert.equal(calls.dialogs[0].cancelId, 1);
  assert.equal(calls.dialogs[0].defaultId, 1, 'Enter must not quit by accident');
});

test('Quit anyway quits (#7491)', async () => {
  const { requestQuit, calls } = harness({ items: [{ status: 'running' }], response: 0 });
  const result = await requestQuit('app:quit');
  assert.deepEqual(result, { quit: true, count: 1, asked: true });
  assert.equal(calls.quit, 1);
});

test('an unreadable queue never traps the operator (#7491)', async () => {
  const unavailable = harness({ items: null });
  assert.equal((await unavailable.requestQuit('tray')).quit, true);
  const thrown = harness({ items: [], loadError: new Error('offline') });
  assert.equal((await thrown.requestQuit('tray')).quit, true);
  assert.equal(thrown.calls.dialogs.length, 0);
});

test('repeated quit requests share one dialog (#7491)', async () => {
  let release;
  const calls = { quit: 0, dialogs: 0 };
  const requestQuit = createQuitConfirmation({
    loadActiveItems: async () => [{ status: 'running' }],
    showMessageBox: () => { calls.dialogs += 1; return new Promise((resolve) => { release = resolve; }); },
    quit: () => { calls.quit += 1; },
  });
  const first = requestQuit('tray');
  const second = requestQuit('window-close');
  await new Promise((resolve) => setImmediate(resolve));
  release({ response: 0 });
  await Promise.all([first, second]);
  assert.equal(calls.dialogs, 1);
  assert.equal(calls.quit, 1);
});

test('singular wording (#7491)', () => {
  assert.equal(quitConfirmationDialogOptions(1).message, '1 prompt is still running.');
});

test('main.js routes every user quit entry through the confirmation (#7491)', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.match(source, /ipcMain\.on\('app:quit', \(\) => \{ void _requestUserQuit\('app:quit'\); \}\);/);
  assert.match(source, /setQuitHandler\(\(\) => \{ void _requestUserQuit\('tray'\); \}\);/);
  assert.match(source, /void _requestUserQuit\('window-close'\);/);
  assert.doesNotMatch(source, /setQuitHandler\(performQuit\)/);
});
