import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// The dashboard went blank after the Windows display slept: Chromium's native
// occlusion state stayed "covered", so the page view stayed hidden and never
// delivered a frame. Orbit turns the calculation off at startup on Windows.
const electronSource = readFileSync(resolve('electron/main.js'), 'utf8');

test('Windows startup disables native window occlusion before app ready', () => {
  const switchIndex = electronSource.indexOf("appendSwitch('disable-features', 'CalculateNativeWinOcclusion')");
  assert.ok(switchIndex > 0, 'main.js must disable CalculateNativeWinOcclusion');
  const guard = electronSource.lastIndexOf("if (process.platform === 'win32')", switchIndex);
  assert.ok(guard > 0 && switchIndex - guard < 120, 'the switch must be limited to Windows');
  const ready = electronSource.indexOf('app.whenReady(');
  assert.ok(ready === -1 || switchIndex < ready, 'command-line switches must be appended before app.whenReady');
});

test('only one disable-features switch exists, because Chromium keeps the last one', () => {
  const matches = electronSource.match(/appendSwitch\(\s*['"]disable-features['"]/g) || [];
  assert.equal(matches.length, 1);
});
