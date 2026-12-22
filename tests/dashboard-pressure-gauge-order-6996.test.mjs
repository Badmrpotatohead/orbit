import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settings = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
const orderSource = readFileSync(new URL('../src/modules/pressure-gauge-order.js', import.meta.url), 'utf8');

test('pressure gauge order is shared by the rail and settings panels', () => {
  const context = { window: { document: null } };
  vm.runInNewContext(orderSource, context);
  assert.deepEqual(Array.from(context.window.orbitPressureGaugeOrder()), ['system', 'machine', 'pc']);
  const machine = { dataset: { pressureGaugeKey: 'machine' } };
  const system = { dataset: { pressureGaugeKey: 'system' } };
  const root = {
    children: [machine, system],
    appendChild(child) {
      this.children = this.children.filter((candidate) => candidate !== child);
      this.children.push(child);
    },
    setAttribute(name, value) {
      this[name] = value;
    },
  };
  context.window.orbitPressureGaugePairInit(root);
  assert.deepEqual(root.children, [system, machine]);
  assert.equal(root['aria-label'], 'Orbit, host and PC pressure gauges');
  assert.match(dashboard, /<script src="modules\/pressure-gauge-order\.js"><\/script>[\s\S]*?<script src="modules\/settings\.js">/);
  assert.match(dashboard, /data-pressure-gauge-key="system"[\s\S]*data-pressure-gauge-key="machine"/);
  assert.match(dashboard, /aria-label="Orbit, host and PC pressure gauges"/);
  assert.match(orderSource, /pressureGaugePairInit\(global\.document\.querySelector\('\.pressure-gauge-pair'\)\)/);
  assert.match(settings, /const pressureGaugePanels = \{[\s\S]*system:[\s\S]*machine:/);
  assert.match(settings, /_st2SectionLabel\('Orbit'\)/);
  assert.match(settings, /_st2SectionLabel\('Host'\)/);
  assert.match(settings, /const pressureGaugePanelsHtml = orbitPressureGaugeOrder\(\)[\s\S]*\.map\(\(key\) => pressureGaugePanels\[key\]\)/);
  assert.ok(settings.indexOf('id="system-pressure-settings-disabled"') < settings.indexOf('id="machine-pressure-settings-disabled"'));
  assert.ok(settings.indexOf('id="system-pressure-settings-details"') < settings.indexOf('id="machine-pressure-settings-details"'));
});

test('pressure gauge updater targets remain present and populate live values', () => {
  const systemIds = [
    'system-pressure-settings-level',
    'system-pressure-settings-dominant',
    'system-pressure-settings-heap',
    'system-pressure-settings-loop',
    'system-pressure-settings-backlog',
    'system-pressure-settings-history',
    'system-pressure-settings-advice',
  ];
  const machineIds = [
    'machine-pressure-settings-level',
    'machine-pressure-settings-dominant',
    'machine-pressure-settings-ram',
    'machine-pressure-settings-cpu',
    'machine-pressure-settings-uptime',
    'machine-pressure-settings-spawn-latency',
    'machine-pressure-settings-commit-charge',
    'machine-pressure-settings-paged-pool',
    'machine-pressure-settings-history',
    'machine-pressure-settings-advice',
  ];
  for (const id of [...systemIds, ...machineIds]) {
    assert.match(settings, new RegExp(`id="${id}"`));
  }
  for (const id of systemIds.slice(0, 5).concat(machineIds.slice(0, 8))) {
    assert.match(dashboard, new RegExp(`setText\\('${id}',`));
  }
  assert.match(dashboard, /systemPressureSettingsRender\(\)[\s\S]*if \(!pressure\) return;/);
  assert.match(dashboard, /machinePressureSettingsRender\(\)[\s\S]*if \(!pressure\) return;/);
});
