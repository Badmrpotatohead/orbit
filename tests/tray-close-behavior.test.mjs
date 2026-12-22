import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const traySource = readFileSync(new URL('../electron/tray.js', import.meta.url), 'utf8');
const start = traySource.indexOf('export function closeBehaviorTrayItem(');
const end = traySource.indexOf('\n}\n', start) + 2;
const closeBehaviorTrayItem = vm.runInNewContext(`(${traySource.slice(start, end).replace(/^export /, '')})`);

test('tray close-behaviour checkbox mirrors and flips settings.closeToTray', () => {
  const unset = closeBehaviorTrayItem({}, () => {});
  assert.equal(unset.type, 'checkbox');
  assert.equal(unset.label, 'Quit when window is closed');
  assert.equal(unset.checked, false, 'unset closeToTray means minimize to tray');
  assert.equal(closeBehaviorTrayItem({ settings: { closeToTray: true } }, () => {}).checked, false);
  assert.equal(closeBehaviorTrayItem({ settings: { closeToTray: false } }, () => {}).checked, true);

  const saved = [];
  // Electron flips item.checked before calling click.
  closeBehaviorTrayItem({}, v => saved.push(v)).click({ checked: true });
  closeBehaviorTrayItem({ settings: { closeToTray: false } }, v => saved.push(v)).click({ checked: false });
  assert.deepEqual(saved, [false, true]);
});

test('tray menu includes the close-behaviour item and saves to the key the close handler reads', () => {
  assert.match(traySource, /closeBehaviorTrayItem\(config, \(closeToTray\) => \{ saveCloseToTray\(closeToTray\); rebuildAndSet\(\); \}\)/);
  assert.match(traySource, /config\.settings\.closeToTray = Boolean\(closeToTray\)/);
  const mainSource = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  assert.match(mainSource, /cfg\.settings\?\.closeToTray === false/);
});
