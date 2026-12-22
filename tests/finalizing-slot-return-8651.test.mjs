// #8651 — a finalizing run may return its own slot; everyone else is still held.
import test from 'node:test';
import assert from 'node:assert/strict';
import { scratchHoldReason } from '../src/pool-scratch-cleanup.js';

const row = (status) => ({ id: 42, status, launch_state: 'accepted', launch_attempt_id: 'a1' });
const marker = { queueRowId: 42, runToken: 'tok-1', slotId: 1 };
const args = (status, slotOwner) => ({ slotId: 1, worktreePath: 'X', marker, row: row(status), slotOwner });

test('the run returning its own slot while finalizing is not held', () => {
  assert.equal(scratchHoldReason(null, args('finalizing', { queueRowId: 42, runToken: 'tok-1' })), null);
});

test('a finalizing run is still held from any other caller', () => {
  assert.match(scratchHoldReason(null, args('finalizing', null)), /still reads finalizing/);
  assert.match(scratchHoldReason(null, args('finalizing', { queueRowId: 7, runToken: 'tok-1' })), /still reads finalizing/);
  assert.match(scratchHoldReason(null, args('finalizing', { queueRowId: 42, runToken: 'newer' })), /still reads finalizing/);
  assert.match(scratchHoldReason(null, args('finalizing', { queueRowId: 42 })), /still reads finalizing/);
});

test('a running run is held even from its own slot holder (#8482)', () => {
  assert.match(scratchHoldReason(null, args('running', { queueRowId: 42, runToken: 'tok-1' })), /still reads running/);
});
