import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildProjectSlotCapacity,
  slotStatusDescriptor,
} from '../src/project-slot-capacity.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const NOW = new Date('2030-01-01T12:00:00.000Z');

function project() {
  return { settings: { worktree: { dependencyMode: 'pool', canarySlots: 1 } } };
}

function poolRow(state, extras = {}) {
  return {
    slug: 'orbit',
    slot_id: 1,
    worktree_path: 'C:/repo/.worktrees/dependency-pool/slot-1',
    state,
    owner_queue_row_id: extras.ownerQueueRowId ?? null,
    owner_run_token: null,
    owner_pid: extras.ownerPid ?? null,
    owner_process_started_at: null,
    released_from_queue_row_id: null,
    repair_token: extras.repairToken ?? null,
    last_error: extras.lastError ?? null,
    updated_at: NOW.toISOString(),
  };
}

function projection(state, extras = {}) {
  return buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: project(),
    poolRows: [poolRow(state, extras)],
    now: NOW,
  });
}

function renderStrip() {
  const src = readFileSync(join(root, 'src/modules/slot-capacity.js'), 'utf8');
  const slice = (a, b) => src.slice(src.indexOf(a), src.indexOf(b));
  return new Function('openInspector', 'openSlotInspector', `
${slice('  function esc(value) {', '  function visibleSlugs(')}
${slice('  // Short, fixed-width state words.', '  function factRow(')}
return renderStrip;
`)({ slug: null, slotId: null }, () => {});
}

function renderInspector() {
  const src = readFileSync(join(root, 'src/modules/slot-capacity.js'), 'utf8');
  const start = src.indexOf('  function esc(value) {');
  const end = src.indexOf('  function openSlotInspector(');
  return new Function('global', 'openInspector', `
${src.slice(start, end)}
return renderInspector;
`)({}, { actionError: null });
}

function element() {
  return { innerHTML: '', hidden: false, dataset: {}, getAttribute: () => 'orbit', querySelectorAll: () => [] };
}

test('rebuild states keep their own in-progress vocabulary and return to available', () => {
  const render = renderStrip();
  for (const [state, label] of [
    ['preparing', 'preparing'],
    ['rebuilding', 'rebuilding'],
    ['native_verifying', 'native verify'],
  ]) {
    const slot = projection(state).slots[0];
    assert.equal(slot.displayState, state);
    assert.equal(slot.statusLabel, label);
    assert.equal(slot.statusInProgress, true);
    assert.equal(slot.statusNeedsAttention, false);
    assert.equal(slotStatusDescriptor(slot).label, label);
    assert.doesNotMatch(slot.stripSegment, /stale|stuck|blocked/i);
    const rendered = element();
    render(rendered, { visible: true, occupancy: { configured: 1, available: 0 }, slots: [slot] });
    assert.match(rendered.innerHTML, new RegExp(label));
    assert.doesNotMatch(rendered.innerHTML, /stale|stuck|blocked/i);
  }

  const available = projection('available').slots[0];
  assert.equal(available.statusLabel, 'available');
  assert.equal(available.statusInProgress, false);
  assert.equal(available.statusNeedsAttention, false);
});

test('only an unavailable slot without a repair claim is attention-worthy', () => {
  const needsRepair = projection('unavailable', { lastError: 'install failed' }).slots[0];
  const repairing = projection('unavailable', { repairToken: 'repair-1' }).slots[0];

  assert.equal(needsRepair.statusLabel, 'unavailable');
  assert.equal(needsRepair.statusNeedsAttention, true);
  assert.equal(repairing.statusLabel, 'unavailable');
  assert.equal(repairing.statusNeedsAttention, false);
});

test('reclaimed pool copies render neutrally as not needed yet and do not raise attention', () => {
  const reclaimed = projection('reclaimed').slots[0];
  assert.equal(reclaimed.displayState, 'reclaimed');
  assert.equal(reclaimed.statusKey, 'reclaimed');
  assert.equal(reclaimed.statusLabel, 'Not needed yet');
  assert.equal(reclaimed.statusInProgress, false);
  assert.equal(reclaimed.statusNeedsAttention, false);
  assert.equal(reclaimed.occupiesSlot, false);
  assert.equal(reclaimed.forceReleaseAvailable, false);
  assert.equal(reclaimed.tooltip, 'This copy was removed to save disk space. Orbit rebuilds it automatically when a second run needs it.');
  assert.equal(slotStatusDescriptor(reclaimed).needsAttention, false);

  const rendered = element();
  renderStrip()(rendered, {
    visible: true,
    occupancy: { configured: 1, available: 0 },
    slots: [reclaimed],
  });
  assert.match(rendered.innerHTML, /pw-slot-cell is-reclaimed/);
  assert.match(rendered.innerHTML, /Not needed yet/);
  assert.match(rendered.innerHTML, /1 not needed yet/);
  assert.match(rendered.innerHTML, /title="This copy was removed to save disk space\. Orbit rebuilds it automatically when a second run needs it\."/);
  assert.doesNotMatch(rendered.innerHTML, /pw-slot-alert|is-blocked|is-stale|missing/i);

  const panel = { hidden: true, innerHTML: '', dataset: {}, querySelector: () => null };
  renderInspector()(panel, { project: 'orbit', slots: [reclaimed] }, reclaimed.slotId);
  assert.match(panel.innerHTML, /This copy was removed to save disk space\. Orbit rebuilds it automatically when a second run needs it\./);
  assert.doesNotMatch(panel.innerHTML, /data-slot-force-release|Guarded operator recovery unavailable|Terminate listed holder processes/);
});

test('slot summary counts reclaimed, available, and occupied capacity separately', () => {
  const available = projection('available').slots[0];
  const inUse = {
    ...available,
    slotId: 3,
    displayState: 'running',
    poolState: 'owned',
    statusKey: 'running',
    statusLabel: 'running',
    statusNeedsAttention: false,
    occupiesSlot: true,
    currentOwner: { queueRowId: 17, text: '#8364' },
  };
  const reclaimed = projection('reclaimed').slots[0];
  const slots = [
    { ...available, slotId: 1 },
    { ...available, slotId: 2 },
    inUse,
    { ...reclaimed, slotId: 4 },
    { ...reclaimed, slotId: 5 },
  ];
  const mixed = element();
  renderStrip()(mixed, { visible: true, occupancy: { configured: 5, available: 2 }, slots });
  assert.match(mixed.innerHTML, /2 available · 1 in use · 2 not needed yet/);

  const noFreeCopies = element();
  renderStrip()(noFreeCopies, {
    visible: true,
    occupancy: { configured: 5, available: 0 },
    slots: [{ ...inUse, slotId: 1 }, ...[2, 3, 4, 5].map(slotId => ({ ...reclaimed, slotId }))],
  });
  assert.match(noFreeCopies.innerHTML, /1 in use · 4 not needed yet/);
});

test('blocked and unavailable slots remain attention-worthy even with an owner', () => {
  for (const state of ['blocked', 'unavailable']) {
    const slot = projection(state, { ownerQueueRowId: 17, lastError: 'repair failed' }).slots[0];
    assert.equal(slot.statusNeedsAttention, true, state);
    assert.equal(slotStatusDescriptor(slot).needsAttention, true, state);
    const rendered = element();
    renderStrip()(rendered, {
      visible: true,
      occupancy: { configured: 1, available: 0 },
      slots: [slot],
    });
    assert.match(rendered.innerHTML, /pw-slot-alert/, state);
    assert.match(rendered.innerHTML, /repair failed/, state);
  }
});

test('slot chips, summary counts, and attention copy use the same status vocabulary', () => {
  const render = renderStrip();
  const states = ['available', 'preparing', 'native_verifying', 'available']
    .map((state) => projection(state).slots[0]);
  const rendered = element();
  render(rendered, {
    visible: true,
    occupancy: { configured: states.length, available: 2 },
    slots: states.map((slot, index) => ({ ...slot, slotId: index + 1 })),
  });

  assert.match(rendered.innerHTML, /preparing/);
  assert.match(rendered.innerHTML, /native verify/);
  assert.match(rendered.innerHTML, /2 available · 2 in use/);
  assert.doesNotMatch(rendered.innerHTML, /stale|stuck|blocked/i);

  const unavailable = element();
  render(unavailable, {
    visible: true,
    occupancy: { configured: 1, available: 0 },
    slots: [{ ...projection('unavailable').slots[0] }],
  });
  assert.match(unavailable.innerHTML, /1 unavailable/);
  assert.match(unavailable.innerHTML, /pw-slot-alert/);
});
