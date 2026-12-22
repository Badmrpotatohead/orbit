// #6709. The settlement landing worker's budget was a flat 30s, which the
// Orbit repo (74 linked worktrees) exceeded on every single row -- auto-landing
// was structurally impossible there. The budget now scales with the repo's
// linked-worktree count, read from the filesystem without spawning Git. These
// tests exercise the probe against fabricated .git layouts only; no real Git
// repositories and no Orbit database are involved.

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SETTLEMENT_RECONCILIATION_WORKER_BUDGET_MS,
  SETTLEMENT_WORKER_BUDGET_MAX_MS,
  SETTLEMENT_WORKER_BUDGET_PER_WORKTREE_MS,
  settlementWorkerBudgetForRepo,
} from '../src/worktree-recovery-spine.js';

function makeMainCheckout(linkedWorktrees) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-budget-scale-'));
  fs.mkdirSync(path.join(root, '.git'), { recursive: true });
  for (let i = 0; i < linkedWorktrees; i += 1) {
    fs.mkdirSync(path.join(root, '.git', 'worktrees', `wt-${i}`), { recursive: true });
  }
  return root;
}

test('a repo with no linked worktrees keeps the flat base budget', t => {
  const root = makeMainCheckout(0);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(settlementWorkerBudgetForRepo(root), SETTLEMENT_RECONCILIATION_WORKER_BUDGET_MS);
});

test('the budget grows per linked worktree', t => {
  const root = makeMainCheckout(74);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const expected = Math.min(
    SETTLEMENT_WORKER_BUDGET_MAX_MS,
    SETTLEMENT_RECONCILIATION_WORKER_BUDGET_MS + 74 * SETTLEMENT_WORKER_BUDGET_PER_WORKTREE_MS,
  );
  assert.equal(settlementWorkerBudgetForRepo(root), expected);
  assert.ok(expected > SETTLEMENT_RECONCILIATION_WORKER_BUDGET_MS,
    'the Orbit-sized repo must receive strictly more than the flat budget');
});

test('the budget is capped for pathological worktree counts', t => {
  const root = makeMainCheckout(500);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(settlementWorkerBudgetForRepo(root), SETTLEMENT_WORKER_BUDGET_MAX_MS);
});

test('a linked worktree resolves its main repository worktree count', t => {
  const root = makeMainCheckout(5);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const linked = path.join(root, 'linked-checkout');
  fs.mkdirSync(linked, { recursive: true });
  fs.writeFileSync(
    path.join(linked, '.git'),
    `gitdir: ${path.join(root, '.git', 'worktrees', 'wt-0')}\n`,
  );
  assert.equal(
    settlementWorkerBudgetForRepo(linked),
    SETTLEMENT_RECONCILIATION_WORKER_BUDGET_MS + 5 * SETTLEMENT_WORKER_BUDGET_PER_WORKTREE_MS,
  );
});

test('an unreadable or absent repository falls back to the flat base budget', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-budget-missing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(
    settlementWorkerBudgetForRepo(path.join(root, 'does-not-exist')),
    SETTLEMENT_RECONCILIATION_WORKER_BUDGET_MS,
  );
  assert.equal(settlementWorkerBudgetForRepo(null), SETTLEMENT_RECONCILIATION_WORKER_BUDGET_MS);
});
