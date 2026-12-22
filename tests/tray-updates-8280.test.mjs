import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const traySource = readFileSync(new URL('../electron/tray.js', import.meta.url), 'utf8');
const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`export function ${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} should exist`);
  const braceStart = source.indexOf(') {', match.index) + 2;
  assert.ok(braceStart >= 2, `${name} should have a function body`);
  let depth = 0;
  for (let index = braceStart; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') depth -= 1;
    if (depth === 0) return source.slice(match.index, index + 1).replace(/^export /, '');
  }
  throw new Error(`Could not extract ${name}`);
}

const trayItems = vm.runInNewContext(`(${extractFunction(traySource, 'updatesTrayItems')})`, { app: { isPackaged: true } });

test('#8280 tray update item reflects packaged updater states and invokes shared actions', () => {
  const checks = [];
  const applies = [];
  const actions = { checkNow: () => checks.push('check'), applyDownloadedUpdate: () => applies.push('apply') };
  const itemFor = status => trayItems(status, actions, true)[0];

  for (const state of ['idle', 'error']) {
    const item = itemFor({ state });
    assert.equal(item.label, 'Check for updates');
    assert.notEqual(item.enabled, false);
    item.click();
  }
  assert.equal(itemFor({ state: 'checking' }).label, 'Checking for updates…');
  assert.equal(itemFor({ state: 'checking' }).enabled, false);
  assert.equal(itemFor({ state: 'downloading', availableVersion: '2.4.1', percent: 38 }).label, 'Downloading 2.4.1… 38%');
  assert.equal(itemFor({ state: 'downloading', availableVersion: '2.4.1', percent: 38 }).enabled, false);

  const ready = itemFor({ state: 'downloaded', availableVersion: '2.4.1' });
  assert.equal(ready.label, 'Restart to update to 2.4.1');
  ready.click();
  const blocked = itemFor({ state: 'downloaded', availableVersion: '2.4.1', waitingPromptCount: 3 });
  assert.equal(blocked.label, 'Update ready, waiting for 3 prompts to finish');
  assert.equal(blocked.enabled, false);

  assert.deepEqual(checks, ['check', 'check']);
  assert.deepEqual(applies, ['apply']);
  assert.equal(trayItems({ state: 'downloaded' }, actions, false).length, 0);
  assert.match(mainSource, /applyDownloadedUpdate:\s*\(\)\s*=>\s*_applyDownloadedUpdateWithQueueGate\('tray-apply'\)/);
  assert.match(mainSource, /ipcMain\.handle\('updates:checkNow',\s*_checkForUpdatesNow\)/);
  assert.match(mainSource, /result\?\.reason === 'queue-busy'[\s\S]*?waitingPromptCount: result\.count/);
  assert.match(traySource, /\.\.\.updatesTrayItems\(_updatesTrayState, _updatesTrayActions\),\s*\{\s*label: 'Quit Orbit'/);
  assert.match(mainSource, /updateUpdatesTray\(_updatesStatus\);/);
});

test('#8280 every updater status update rebuilds the tray menu', () => {
  const rebuilds = [];
  const context = {
    _updatesTrayState: { state: 'idle' },
    _updatesTrayActions: {},
    _rebuildAndSet: () => rebuilds.push('rebuilt'),
  };
  vm.runInNewContext(`${extractFunction(traySource, 'updateUpdatesTray')}; updateUpdatesTray({ state: 'checking' }); updateUpdatesTray({ state: 'downloaded' });`, context);
  assert.deepEqual(rebuilds, ['rebuilt', 'rebuilt']);
});
