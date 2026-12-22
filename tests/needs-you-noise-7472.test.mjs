// #7472 — Needs You counts decisions, not housekeeping. Measured 2026-09-13:
// 38 of 40 open items were read-only session branches, canary fixtures,
// Orbit's own completion-log dirt, clean checkouts behind, and weeks-old WIP.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildNeedsYouInventory,
  evaluateNeedsYouAdmission,
  isOrbitCanaryProject,
  STALE_UNCOMMITTED_WORK_MS,
} from '../src/needs-you.js';
import { STALL_DETECTOR_CONDITIONS } from '../src/autonomy-stall-detector.js';

const BEHIND = STALL_DETECTOR_CONDITIONS.find(condition => condition.id === 'canonical-checkout-behind');

function incident({ id, project, conditionId, alarmedAt, metadata = {} }) {
  return {
    id,
    project,
    condition_id: conditionId,
    instance_key: `${project}:C:/Sivants Projects/${project}`,
    entity: `${project} canonical checkout (main)`,
    diagnosis: `${project} ${conditionId}`,
    alarmed_at: alarmedAt,
    metadata_json: JSON.stringify(metadata),
  };
}

const iso = msAgo => new Date(Date.now() - msAgo).toISOString();

test('canary projects are recognized and never enter the Needs You count (#7472)', () => {
  assert.equal(isOrbitCanaryProject('canary-a'), true);
  assert.equal(isOrbitCanaryProject('canary-b2'), true);
  assert.equal(isOrbitCanaryProject('cadenze'), false);
  assert.equal(isOrbitCanaryProject('my-canary-app'), false);

  const inventory = buildNeedsYouInventory({
    incidents: [
      incident({ id: 1, project: 'canary-a', conditionId: 'default-branch-ahead', alarmedAt: iso(60_000), metadata: { branch: 'master', upstream: 'origin/master', ahead: 3 } }),
      incident({ id: 2, project: 'tellsafe', conditionId: 'default-branch-ahead', alarmedAt: iso(60_000), metadata: { branch: 'main', upstream: 'origin/main', ahead: 1 } }),
    ],
  });
  assert.deepEqual(inventory.needsYou.map(item => item.project), ['tellsafe']);
  assert.ok(inventory.reference.some(item => item.project === 'canary-a'), 'the canary alarm stays visible as System activity');
});

test('a behind checkout blocked only by Orbit\'s own completion-log append is not a decision (#7472)', () => {
  const onlyLog = evaluateNeedsYouAdmission({
    policyKey: 'incident:canonical-checkout-behind',
    project: 'orbit',
    actions: [{ type: 'sync-checkout' }],
    metadata: { dirtyPaths: ['COMPLETION_LOG.md'] },
  });
  assert.equal(onlyLog.admitted, false);

  const realEdits = evaluateNeedsYouAdmission({
    policyKey: 'incident:canonical-checkout-behind',
    project: 'sivants-api',
    actions: [{ type: 'sync-checkout' }],
    metadata: { trackedDirtyPaths: ['COMPLETION_LOG.md', 'src/index.js'] },
  });
  assert.equal(realEdits.admitted, true, 'real uncommitted edits alongside the log still need the operator');
});

test('week-old uncommitted work folds into one summary decision; fresh dirt stays individual (#7472)', () => {
  const stale = STALE_UNCOMMITTED_WORK_MS + 60_000;
  const inventory = buildNeedsYouInventory({
    incidents: [
      incident({ id: 11, project: 'maddie', conditionId: 'canonical-worktree-dirty', alarmedAt: iso(stale), metadata: { branch: 'main', paths: ['CLAUDE.md'], dirtyCount: 1 } }),
      incident({ id: 12, project: 'qubic', conditionId: 'canonical-worktree-dirty', alarmedAt: iso(stale * 2), metadata: { branch: 'main', paths: ['ORBIT.md'], dirtyCount: 1 } }),
      incident({ id: 13, project: 'sivants-api', conditionId: 'canonical-worktree-dirty', alarmedAt: iso(60_000), metadata: { branch: 'main', paths: ['src/index.js'], dirtyCount: 1 } }),
    ],
  });
  const summary = inventory.needsYou.filter(item => item.conditionId === 'stale-uncommitted-work');
  assert.equal(summary.length, 1, 'exactly one summary decision');
  assert.deepEqual(summary[0].metadata.projects, ['maddie', 'qubic']);
  assert.match(summary[0].title, /2 projects have uncommitted work older than a week/);

  const individualDirty = inventory.needsYou.filter(item => item.conditionId === 'canonical-worktree-dirty').map(item => item.project);
  assert.ok(!individualDirty.includes('maddie') && !individualDirty.includes('qubic'), 'stale projects no longer count individually');
  assert.ok(inventory.reference.some(item => item.project === 'maddie'), 'stale detail remains under System activity');
});

function behindState(slug, overrides = {}) {
  return {
    slug,
    path: `C:/Sivants Projects/${slug}`,
    branch: 'main',
    currentBranch: 'main',
    upstream: 'origin/main',
    ahead: 0,
    behind: 12,
    dirtyPaths: [],
    trackedDirtyPaths: [],
    untrackedPaths: [],
    ...overrides,
  };
}

// #7591 changed what "cannot" means here. A dirty behind checkout used to be
// refused by the narrow auto-advance and left to alarm; the automatic sync
// parks the uncommitted work to refs/salvage first, so it IS synced now. What
// still holds the sync back is an active run — it waits for idle rather than
// interrupting an agent — and a sync the git state itself refuses.
test('the detector fast-forwards clean behind checkouts and alarms only when it cannot (#7472)', async () => {
  const synced = [];
  const context = {
    projects: {
      clean: { path: 'C:/Sivants Projects/clean' },
      dirty: { path: 'C:/Sivants Projects/dirty' },
      busy: { path: 'C:/Sivants Projects/busy' },
      refused: { path: 'C:/Sivants Projects/refused' },
    },
    projectHasActiveRun: slug => slug === 'busy',
    syncCanonicalCheckout: async ({ projectSlug, expectedBranch, expectedUpstream }) => {
      synced.push({ projectSlug, expectedBranch, expectedUpstream });
      if (projectSlug === 'refused') throw new Error('Canonical checkout synchronization was refused (fast-forward-failed).');
      return { ok: true, lastReconciliationAction: 'fast-forwarded' };
    },
    log: () => {},
    gitStates: async () => ({
      states: [
        behindState('clean'),
        behindState('dirty', { dirtyPaths: ['src/app.js'], trackedDirtyPaths: ['src/app.js'] }),
        behindState('busy'),
        behindState('refused'),
      ],
    }),
  };
  const { candidates, reconcileScope } = await BEHIND.detect(context);

  assert.deepEqual(candidates.map(candidate => candidate.project).sort(), ['busy', 'dirty', 'refused']);
  assert.deepEqual(synced.map(call => call.projectSlug).sort(), ['clean', 'refused'], 'dirty and active-run checkouts are never synced');
  assert.deepEqual(synced[0], { projectSlug: synced[0].projectSlug, expectedBranch: 'main', expectedUpstream: 'origin/main' });
  assert.ok(reconcileScope.projects.has('clean'), 'an advanced project stays in scope so its old alarm clears');
});

test('the detector leaves Orbit\'s own checkout for the operator', async () => {
  let calls = 0;
  const { candidates } = await BEHIND.detect({
    projects: { orbit: { path: 'C:/Sivants Projects/Orbit' } },
    isOrbitOwnCheckout: root => root === 'C:/Sivants Projects/Orbit',
    syncCanonicalCheckout: async () => { calls += 1; return { ok: true }; },
    gitStates: async () => ({ states: [behindState('orbit')] }),
  });

  assert.equal(calls, 0);
  assert.deepEqual(candidates.map(candidate => candidate.project), ['orbit']);
});

test('without a sync capability the behind alarm is unchanged (#7472)', async () => {
  const { candidates } = await BEHIND.detect({ gitStates: async () => ({ states: [behindState('book')] }) });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].metadata.behind, 12);
});
