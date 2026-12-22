import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearHeavyOp,
  clearHeavyOpsByLabel,
  getCurrentHeavyOp,
  getOpenHeavyOpLabels,
  setHeavyOp,
  updateHeavyOpLabel,
} from '../src/heavy-op-breadcrumb.js';

test('clearing an older heavy operation does not resurrect it later', () => {
  const first = setHeavyOp('pre-pull:git-stash-list-age:danceos');
  const second = setHeavyOp('active-operation');

  clearHeavyOp(first);
  assert.equal(getCurrentHeavyOp({ staleMs: 60_000 })?.label, 'active-operation');

  clearHeavyOp(second);
  assert.equal(getCurrentHeavyOp({ staleMs: 60_000 }), null);
});

test('stale heavy operation is cleared after the stale threshold', () => {
  const op = setHeavyOp('stale-heavy-op');
  op.startedAt = Date.now() - 5_000;

  assert.equal(getCurrentHeavyOp({ staleMs: 1_000 }), null);
});

test('active heavy operation label can be updated for phase telemetry', () => {
  const op = setHeavyOp('/queue/all:db-query');

  assert.equal(updateHeavyOpLabel(op, '/queue/all:serialization'), true);
  assert.equal(getCurrentHeavyOp({ staleMs: 60_000 })?.label, '/queue/all:serialization');

  clearHeavyOp(op);
});

test('phase attribution preserves base ownership and base-label cleanup', () => {
  const baseLabel = 'agent-spawn:orbit:queue-runner:10464';
  const phaseLabel = `${baseLabel}:launch:worktree-preparation`;
  const op = setHeavyOp(baseLabel);

  assert.equal(updateHeavyOpLabel(op, phaseLabel), true);
  assert.deepEqual(new Set(getOpenHeavyOpLabels()), new Set([phaseLabel, baseLabel]));
  assert.equal(clearHeavyOpsByLabel(baseLabel), 1);
  assert.equal(getCurrentHeavyOp({ staleMs: 60_000 }), null);
  assert.equal(clearHeavyOpsByLabel(baseLabel), 0, 'eventual owner cleanup remains idempotent');
});
