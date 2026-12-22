import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const monitor = readFileSync(new URL('../src/machine-pressure-monitor.js', import.meta.url), 'utf8');
const probe = readFileSync(new URL('../src/machine-pressure-probe.js', import.meta.url), 'utf8');

test('machine pressure is a separate, opt-in labeled gauge with distinct fill treatment', () => {
  assert.match(dashboard, /machinePressureIndicator: false/);
  assert.match(dashboard, /id="machine-pressure-widget"[^>]*style="display:none"/);
  assert.match(dashboard, /ORBIT/);
  assert.match(dashboard, /HOST/);
  assert.equal((dashboard.match(/class="machine-pressure-segment"/g) || []).length, 10);
  assert.match(dashboard, /repeating-linear-gradient\(135deg/);
  assert.match(dashboard, /machinePressureIndicatorEnabled\(\)/);
  assert.match(dashboard, /fetch\('\/api\/machine-pressure'/);
  assert.match(dashboard, /clearInterval\(_machinePressureTimer\)/);
});

test('machine settings expose all pressure metrics, advice, history, and separate toggle', () => {
  assert.match(settings, /_st2ToggleRow\('machinePressureIndicator', 'Machine pressure indicator'/);
  for (const id of ['machine-pressure-settings-level', 'machine-pressure-settings-dominant', 'machine-pressure-settings-ram', 'machine-pressure-settings-cpu', 'machine-pressure-settings-uptime', 'machine-pressure-settings-spawn-latency', 'machine-pressure-settings-commit-charge', 'machine-pressure-settings-paged-pool', 'machine-pressure-settings-history', 'machine-pressure-settings-advice']) {
    assert.match(settings, new RegExp(`id="${id}"`));
  }
});

test('machine pressure history bars use widget status colors for red and amber levels', () => {
  assert.match(dashboard, /sample\.level === 'red' \? \(globalThis\.orbitThemeColor\?\.\('--parchment-red'\) \?\? 'var\(--parchment-red\)'\)/);
  assert.match(dashboard, /sample\.level === 'amber' \? \(globalThis\.orbitThemeColor\?\.\('--parchment-yellow'\) \?\? 'var\(--parchment-yellow\)'\)/);
  assert.match(dashboard, /globalThis\.orbitThemeColor\?\.\('--theme-longtail-861f125402'\) \?\? 'var\(--theme-longtail-861f125402\)'/);
});

test('server uses a cached machine-pressure route while the sampler owns asynchronous probes', () => {
  assert.match(server, /createMachinePressureMonitor/);
  assert.match(server, /app\.get\('\/api\/machine-pressure',[\s\S]*getSnapshot\(\)/);
  assert.match(server, /onMachinePressureSettingChanged/);
  assert.doesNotMatch(monitor, /from 'node:child_process'/);
  assert.match(monitor, /probeFactory = createMachinePressureProbe/);
  assert.match(probe, /new WorkerImpl\(new URL\('\.\/machine-pressure-probe-worker\.js'/);
  assert.match(monitor, /setImmediate\(\(\) =>/);
  assert.match(probe, /Get-CimInstance/);
  assert.match(dashboard, /spawn .*commit .*paged pool/);
});
