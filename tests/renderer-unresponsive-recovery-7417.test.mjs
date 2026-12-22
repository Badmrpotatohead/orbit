import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  createRendererUnresponsiveRecovery,
  rendererRecoveryDialogOptions,
} from '../electron/renderer-unresponsive-recovery.js';

const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
const preloadSource = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');

function recoveryHarness({ response = 2 } = {}) {
  const calls = [];
  const window = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      reloadIgnoringCache: () => calls.push('reload'),
    },
  };
  const recovery = createRendererUnresponsiveRecovery({
    getWindow: () => window,
    showMessageBox: async (_owner, options) => {
      calls.push(['dialog', options]);
      return { response };
    },
    restartOrbit: () => calls.push('restart'),
    log: (message) => calls.push(['log', message]),
  });
  return { calls, recovery };
}

test('unresponsive startup is named and native reload never calls the renderer', async () => {
  const { calls, recovery } = recoveryHarness({ response: 0 });
  const result = await recovery.reportUnresponsive();

  assert.deepEqual(result, { action: 'reload' });
  const dialogCall = calls.find((entry) => Array.isArray(entry) && entry[0] === 'dialog');
  assert.ok(dialogCall, 'Electron-owned dialog should be presented');
  assert.match(dialogCall[1].message, /before startup became interactive/);
  assert.match(dialogCall[1].message, /stopped dispatching input/);
  assert.deepEqual(dialogCall[1].buttons, ['Reload dashboard', 'Restart Orbit', 'Keep waiting']);
  assert.equal(calls.filter((entry) => entry === 'reload').length, 1);
  assert.equal(calls.includes('restart'), false);
});

test('native restart remains available after renderer interactivity was proven', async () => {
  const { calls, recovery } = recoveryHarness({ response: 1 });
  assert.equal(recovery.markInteractive({ initialPaint: true, inputDispatched: true }), true);
  const result = await recovery.reportUnresponsive();

  assert.deepEqual(result, { action: 'restart' });
  const dialogCall = calls.find((entry) => Array.isArray(entry) && entry[0] === 'dialog');
  assert.equal(dialogCall[1].message, 'The dashboard stopped dispatching input.');
  assert.equal(calls.includes('restart'), true);
  assert.equal(calls.includes('reload'), false);
});

test('main process owns detection, native dialog, and persistent recovery controls', () => {
  assert.match(mainSource, /win\.on\('unresponsive',[\s\S]{0,240}reportUnresponsive/);
  assert.match(mainSource, /win\.on\('responsive',[\s\S]{0,160}reportResponsive/);
  assert.match(mainSource, /showMessageBox: \(owner, options\) => dialog\.showMessageBox\(owner, options\)/);
  assert.match(mainSource, /label: 'Reload Dashboard'[\s\S]{0,180}application-menu/);
  assert.match(mainSource, /label: 'Restart Orbit'[\s\S]{0,180}application-menu/);
  assert.match(mainSource, /accelerator: 'CommandOrControl\+Shift\+R'/);
  assert.match(mainSource, /accelerator: 'CommandOrControl\+Alt\+R'/);
  assert.match(preloadSource, /reportDashboardInteractive:[\s\S]{0,220}dashboard:interactive/);
});

test('native dialog copy explains its renderer independence', () => {
  const options = rendererRecoveryDialogOptions({ interactive: true });
  assert.match(options.detail, /owned by Electron, not the dashboard/);
  assert.equal(options.defaultId, 0);
  assert.equal(options.cancelId, 2);
});
