import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';

import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import { buildProjectSlotCapacity } from '../src/project-slot-capacity.js';

const NOW = new Date('2030-01-01T12:00:00.000Z');
const slotCapacitySource = readFileSync(new URL('../src/modules/slot-capacity.js', import.meta.url), 'utf8');

function project() {
  return { settings: { worktree: { dependencyMode: 'pool', canarySlots: 2 } } };
}

function runningOwnerFixture() {
  return {
    projectSlug: 'orbit',
    projectEntry: project(),
    now: NOW,
    poolRows: [{
      slug: 'orbit', slot_id: 2, worktree_path: 'C:/pool/slot-2',
      state: 'cleanup-pending', owner_queue_row_id: 11554, owner_pid: 8080,
      owner_process_started_at: '8080:start', updated_at: NOW.toISOString(),
    }],
    lifecycleRows: [{
      queue_row_id: 11554, slug: 'orbit', state: 'running',
      ownership_json: JSON.stringify({ queueRowId: 11554, slotId: 2, runBranch: 'run/q11554' }),
      owner_pid: 8080, owner_process_started_at: '8080:start', updated_at: NOW.toISOString(),
    }],
    queueRowsById: {
      11554: { id: 11554, project: 'orbit', status: 'running', prompt_number: 7083 },
    },
    processLivenessByPid: { 8080: PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS },
  };
}

test('#7095 renders a cleanup-marked slot with its live running owner as running, not waiting', () => {
  const slot = buildProjectSlotCapacity(runningOwnerFixture()).slots.find(candidate => candidate.slotId === 2);
  assert.equal(slot.displayState, 'running');
  assert.equal(slot.currentOwner.queueRowId, 11554);
  assert.equal(slot.agentProcess.alive, true);

  const dom = new JSDOM('<!doctype html><html><body></body></html>', { runScripts: 'outside-only' });
  dom.window.eval(slotCapacitySource);
  const wait = dom.window.OrbitSlotCapacity.waitPresentation({ id: 11554, status: 'running' }, slot);
  assert.equal(wait, null);
  dom.window.close();
});

test('#7095 keeps an ownerless cleanup-pending slot and its stale needs-you condition', () => {
  const slot = buildProjectSlotCapacity({
    projectSlug: 'orbit',
    projectEntry: project(),
    now: NOW,
    poolRows: [{
      slug: 'orbit', slot_id: 2, worktree_path: 'C:/pool/slot-2', state: 'cleanup-pending',
      owner_queue_row_id: null, released_from_queue_row_id: 11553,
      last_error: 'worktree locked', updated_at: NOW.toISOString(),
    }],
    lifecycleRows: [{
      queue_row_id: 11553, slug: 'orbit', state: 'cleanup-pending',
      ownership_json: JSON.stringify({ queueRowId: 11553, slotId: 2 }),
      cleanup_error: 'worktree locked', updated_at: NOW.toISOString(),
    }],
    queueRowsById: { 11553: { id: 11553, project: 'orbit', status: 'cleanup-pending', prompt_number: 7082 } },
  }).slots.find(candidate => candidate.slotId === 2);
  assert.equal(slot.displayState, 'cleanup-pending');
  assert.equal(slot.currentOwner.queueRowId, null);

  const oldCleanup = new Date(Date.now() - (16 * 60 * 1000)).toISOString();
  const inventory = buildNeedsYouInventory({ rows: [{
    id: 11553, project: 'orbit', prompt_number: '7082', status: 'cleanup-pending',
    lifecycle_state_last_transition_at: oldCleanup,
  }] });
  assert.equal(inventory.needsYou[0]?.conditionId, 'cleanup-pending-stale');
});
