import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  WORKTREE_RUNNER_FAMILIES,
  evaluateGuardRetirementTelemetry,
  guardRetirementDecision,
  isSanctionedIsolatedExecutionRoot,
} from '../src/worktree-guard-retirement.js';
import { provisionProtectedRunLaunch } from '../src/protected-run-launch.js';
import { protectedGuardIsRetired } from '../src/queue-finalization.js';

function greenRows() {
  let id = 1;
  const rows = [{ id: id++, eventType: 'retirement-canary-started', metadata: {} }];
  for (const runnerFamily of WORKTREE_RUNNER_FAMILIES) {
    rows.push({ id: id++, eventType: 'runner-isolation-confirmed', metadata: { runnerFamily } });
  }
  for (let n = 0; n < 3; n += 1) rows.push({ id: id++, eventType: 'cleanup-success', metadata: {} });
  rows.push({ id: id++, eventType: 'conflict-handled', metadata: {} });
  return rows;
}

test('Phase 6 telemetry gate is fail-closed for empty or incomplete evidence', () => {
  assert.equal(evaluateGuardRetirementTelemetry([]).green, false);
  const rows = greenRows().filter(row => row.metadata?.runnerFamily !== 'self-build');
  const result = evaluateGuardRetirementTelemetry(rows);
  assert.equal(result.green, false);
  assert.deepEqual(result.missingRunnerFamilies, ['self-build']);
});

test('incidents and cleanup failures prevent retirement inside the active canary window', () => {
  for (const eventType of ['cross-run-contamination', 'lost-commit', 'cleanup-failure', 'provisioning-failure']) {
    const rows = greenRows();
    rows.push({ id: 99, eventType, metadata: {} });
    assert.equal(evaluateGuardRetirementTelemetry(rows).green, false, eventType);
  }
});

test('a fresh complete canary window satisfies every retirement checklist item', () => {
  const result = evaluateGuardRetirementTelemetry([
    { id: 1, eventType: 'lost-commit', metadata: {} },
    ...greenRows().map(row => ({ ...row, id: row.id + 10 })),
  ]);
  assert.equal(result.green, true);
  assert.deepEqual(result.missingRunnerFamilies, []);
});

test('guard retirement is permanent regardless of isolation mode, telemetry, or execution root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'orbit-phase6-'));
  const runRoot = join(root, '.worktrees', 'run-q5518');
  try {
    assert.equal(isSanctionedIsolatedExecutionRoot(root, root), false);
    assert.equal(isSanctionedIsolatedExecutionRoot(root, join(root, '..', 'foreign')), false);
    assert.equal(isSanctionedIsolatedExecutionRoot(root, runRoot), true);
    const preferred = { settings: { worktree: { isolation: 'preferred', dependencyMode: 'pool' } } };
    assert.equal(guardRetirementDecision({ projectConfig: preferred, canonicalRoot: root, executionRoot: root, telemetryRows: greenRows() }).enabled, true);
    assert.equal(guardRetirementDecision({ projectConfig: preferred, canonicalRoot: root, executionRoot: runRoot, telemetryRows: [] }).enabled, true);
    const disabled = { settings: { worktree: { isolation: 'disabled' } } };
    const decision = guardRetirementDecision({ projectConfig: disabled, canonicalRoot: root, executionRoot: runRoot, telemetryRows: [] });
    assert.equal(decision.enabled, true);
    assert.equal(decision.reason, 'guard-retired-permanently');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('every launch is guard-free: no token, no env, no lineage ledger', async () => {
  const snapshot = { snapshotId: 'snapshot-1', rootQueueRowId: 5518, head: 'abc1234' };
  const launch = await provisionProtectedRunLaunch({
    row: { id: 5518 },
    repositoryRoot: process.cwd(),
    ensureSnapshot: async () => ({ snapshot }),
  });
  assert.equal(launch.guardRetired, true);
  assert.equal(launch.protectedRun, null);
  assert.deepEqual(launch.env, {});
  assert.equal(launch.rootSnapshot, snapshot);
});

test('finalization treats the guard as permanently retired for every row', () => {
  assert.equal(protectedGuardIsRetired(), true);
  assert.equal(protectedGuardIsRetired({}), true);
  assert.equal(protectedGuardIsRetired({ protectedGuardRetirement: {
    enabled: false, isolationMode: 'disabled', reason: 'legacy-shared-tree-project',
  } }), true);
});
