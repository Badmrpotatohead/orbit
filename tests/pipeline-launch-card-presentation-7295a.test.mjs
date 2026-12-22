import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const slotCapacitySource = readFileSync(new URL('../src/modules/slot-capacity.js', import.meta.url), 'utf8');
const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const cssSource = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

const presentationContext = vm.createContext({});
for (const file of ['pipeline-item-contract.js', 'pipeline-store.js']) {
  vm.runInContext(readFileSync(new URL(`../src/modules/${file}`, import.meta.url), 'utf8'), presentationContext);
}
const present = presentationContext.OrbitPipelineStore.derivePresentation;

function slot(overrides = {}) {
  return {
    slotId: 2,
    poolState: 'owned',
    displayState: 'stale',
    blockingReason: 'terminated process pid 57324; queue card still launching',
    currentForOwner: true,
    currentOwner: { queueRowId: 11885, text: '#7293' },
    agentProcess: { pid: 57324, alive: false },
    stripSegment: 'S2 unavailable - terminated process pid 57324; queue card still launching',
    ...overrides,
  };
}

function slotHarness(slots = [slot()]) {
  const context = {
    document: {
      readyState: 'loading',
      hidden: false,
      addEventListener() {},
      getElementById() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
    },
    CSS: { escape: value => String(value) },
    CustomEvent: class {},
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    queueMicrotask,
    setTimeout() { return 1; },
    setInterval() { return 1; },
  };
  context.window = context;
  context.globalThis = context;
  vm.runInNewContext(slotCapacitySource, context, { filename: 'slot-capacity.js' });
  context.OrbitSlotCapacity.cache.set('orbit', { slots });
  return context;
}

test('launching row state cannot be replaced or painted as a slot failure', () => {
  const api = slotHarness().OrbitSlotCapacity;
  const row = {
    queueRowId: 11885,
    status: 'launching',
    ownerPid: 53876,
    launchStage: 'registered_running',
  };

  assert.equal(api.truthfulStatusOverride, undefined);
  assert.equal(api.cardContextHtml(row), '');
  const badge = api.cardBadgeHtml(row);
  assert.match(badge, />Slot S2</);
  assert.doesNotMatch(badge, /unavailable|terminated|is-blocked|is-stale/i);
  assert.equal(present(row).cardClass, 'rp-pipeline-card rp-running');
  assert.match(pipelineSource, /const spinner = isRunning \|\| isLaunching/);
  assert.equal(present(row).badge.className, 'rp-badge-running');
  assert.doesNotMatch(cssSource, /\.rp-slot-badge\.is-(?:stale|blocked|cleanup)/);
});

test('termination notice is fenced by both queue-row ownership and owner pid', () => {
  const api = slotHarness().OrbitSlotCapacity;
  const wrongRow = api.cardContextHtml({ queueRowId: 11884, status: 'launching', ownerPid: 57324 });
  const wrongPid = api.cardContextHtml({ queueRowId: 11885, status: 'launching', ownerPid: 53876 });
  const exactPid = api.cardContextHtml({ queueRowId: 11885, status: 'launching', ownerPid: 57324 });

  assert.equal(wrongRow, '');
  assert.equal(wrongPid, '');
  assert.match(exactPid, /data-rp-slot-context/);
  assert.match(exactPid, /Slot S2 · terminated process pid 57324/);
});

test('header summary counts authoritative pool states and keeps unavailable slots visible', () => {
  const api = slotHarness().OrbitSlotCapacity;
  const element = {
    innerHTML: '', hidden: false, dataset: {},
    getAttribute: name => name === 'data-pw-slot-capacity' ? 'orbit' : null,
    querySelectorAll: () => [],
  };
  const slots = [
    slot(),
    slot({ slotId: 1, poolState: 'available', displayState: 'available', currentForOwner: false, currentOwner: null, agentProcess: { pid: null, alive: null }, stripSegment: 'S1 available' }),
    slot({ slotId: 3, poolState: 'unavailable', displayState: 'unavailable', currentForOwner: false, currentOwner: null, agentProcess: { pid: null, alive: null }, blockingReason: 'native modules failed', stripSegment: 'S3 unavailable - native modules failed' }),
  ];

  api.renderStrip(element, { visible: true, revision: 'r1', occupancy: { configured: 3, available: 0 }, slots });

  assert.match(element.innerHTML, /1 of 3 available · 1 owned · 1 unavailable/);
  assert.doesNotMatch(element.innerHTML, /pw-slot-summary">[^<]*2 unavailable/);
  assert.match(element.innerHTML, /pw-slot-alert[^>]*>1 unavailable</);
});

test('a real failed row retains the existing loud failure presentation', () => {
  assert.equal(present({ status: 'failed' }).cardClass, 'rp-pipeline-card rp-failed');
  assert.match(present({ status: 'failed' }).badge.label, /failed/i);
  assert.match(cssSource, /\.rp-pipeline-card\.rp-failed\s*\{[^}]*border-color:[^}]*background:/);
});
