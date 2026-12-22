import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  LAUNCH_PREFLIGHT_GATE_CLASSIFICATIONS,
  classifyLaunchPreflightGate,
  launchPreflightDisposition,
  resolveIsolationClaimContext,
} from '../src/spawn/spawn-claude-code.js';
import { advanceLaunchDeferral } from '../src/launch-preflight-policy.js';

const SPAWN_SOURCE = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');

function isolationOptions(candidateRow, completeHeldCommitsBeforeClaim) {
  return {
    candidateRow,
    captureStrandedWorkBeforeClaim: async () => {},
    completeHeldCommitsBeforeClaim,
    db: {},
    log: () => {},
    prepareRunClaimContext: async () => ({ enabled: true }),
    projectConfig: {},
    projectRoot: 'C:/repo',
    reconcileProjectScaffold: ({ projectConfig }) => projectConfig,
    runIndexJanitor: async () => ({ ran: false }),
    slug: 'orbit',
  };
}

async function dispatchOnePoll(rows, evaluateCandidate) {
  const deferred = [];
  for (const row of rows) {
    const result = await evaluateCandidate(row);
    if (!result.shouldContinue) return { launched: null, deferred };
    if (result.rowDeferral) {
      deferred.push(result.rowDeferral.queueRowId);
      continue;
    }
    return { launched: row.id, deferred };
  }
  return { launched: null, deferred };
}

test('one row-attributable deferral does not deny the next claimable row in the same poll', async () => {
  const rows = [{ id: 101 }, { id: 102 }];
  const result = await dispatchOnePoll(rows, row => resolveIsolationClaimContext(
    isolationOptions(row, async () => row.id === 101
      ? { safeToClaim: false, queueRowId: row.id, reason: 'held-work-not-parked' }
      : { safeToClaim: true }),
  ));

  assert.deepEqual(result, { launched: 102, deferred: [101] });
});

test('each observed row-scoped cause defers only its owning row', async t => {
  const fixtures = [
    ['failed dependency provisioning', 'dependency-provisioning', { queueRowId: 101, detail: 'slot 1 provisioning failed' }],
    ['held commits', 'held-commits', { queueRowId: 101, reason: 'held work was not safely parked' }],
    ['quarantined worktree', 'repository-quarantine', { classifications: [{ queueRowId: 101 }], reason: 'q101 worktree quarantined' }],
    ['dirty integration worktree', 'clean-worktree', { ownerQueueRowId: 101, reason: 'q101 integration worktree is dirty' }],
  ];

  for (const [name, gate, evidence] of fixtures) {
    await t.test(name, async () => {
      const rows = [{ id: 101 }, { id: 102 }];
      const result = await dispatchOnePoll(rows, async row => row.id === 101
        ? launchPreflightDisposition({ gate, candidateRow: row, evidence })
        : { shouldContinue: true });
      assert.deepEqual(result, { launched: 102, deferred: [101] });
    });
  }
});

test('an unreadable canonical ref denies the project and names why it is project-wide', async () => {
  const error = Object.assign(new Error('canonical ref refs/heads/main is unreadable'), {
    code: 'CANONICAL_REF_UNREADABLE',
  });
  const result = await resolveIsolationClaimContext({
    ...isolationOptions({ id: 101 }, async () => ({ safeToClaim: true })),
    prepareRunClaimContext: async () => { throw error; },
  });

  assert.equal(result.shouldContinue, false);
  assert.equal(result.rowDeferral, undefined);
  assert.equal(result.projectDenial.gate, 'canonical-ref');
  assert.match(result.projectDenial.whyProjectWide, /every isolated row/i);
});

test('every launch preflight gate has an asserted scope and project-wide rationale', () => {
  const expected = [
    'agent-harness',
    'blast-radius',
    'canonical-ref',
    'claim-context',
    'clean-worktree',
    'dependency-provisioning',
    'held-commits',
    'index-janitor',
    'local-tier-endpoint',
    'merge-marker-scan',
    'project-capacity',
    'project-scaffold',
    'queue-claim',
    'repository-quarantine',
    'run-context',
    'stale-row-ownership',
    'stranded-work',
    'worktree-capacity',
  ];
  assert.deepEqual(Object.keys(LAUNCH_PREFLIGHT_GATE_CLASSIFICATIONS).sort(), expected);
  for (const gate of expected) {
    const classification = classifyLaunchPreflightGate(gate);
    assert.match(classification.scope, /^(?:row-attributable|project-wide)$/);
    if (classification.scope === 'project-wide') assert.ok(classification.whyProjectWide);
  }
  assert.throws(() => classifyLaunchPreflightGate('new-unclassified-gate'), /Unclassified launch preflight gate/);
  assert.match(SPAWN_SOURCE, /const preClaimRow = targetRow \|\| peekNextClaimableQueueRow\(slug\)[\s\S]*?findRepositoryQuarantine\(projectRoot\)/);
});

test('repeated row deferrals persist a count and cross the operator threshold', () => {
  let state = null;
  const outcomes = [0, 1, 2].map(offset => {
    state = advanceLaunchDeferral(state, {
      gate: 'held-commits',
      reason: 'held work was not safely parked',
      retryDelayMs: 1,
      now: new Date(2_000 + offset),
    });
    return state;
  });
  assert.deepEqual(outcomes.map(item => item.count), [1, 2, 3]);
  assert.deepEqual(outcomes.map(item => item.surfaced), [false, false, true]);
  assert.equal(state.gate, 'held-commits');
  assert.equal(state.reason, 'held work was not safely parked');
  assert.match(SPAWN_SOURCE, /if \(recorded\.surfaced\) \{[\s\S]*?_recordAttributedRowConcern/);
});

test('the queue persists row deferral counts without changing sibling eligibility', {
  skip: !process.versions.electron,
}, async () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const configDir = mkdtempSync(join(scratchRoot, 'row-deferral-6346-'));
  // config.js refuses to default the projects root under a sandbox ORBIT_CONFIG_DIR, because
  // defaulting once wrote into the user's real project directories. The launcher normally
  // writes projectsRoot; a fixture that omits it fails the guard before the assertion runs.
  const projectsRoot = join(configDir, 'projects');
  mkdirSync(projectsRoot, { recursive: true });
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot }, null, 2));
  const previousConfigDir = process.env.ORBIT_CONFIG_DIR;
  process.env.ORBIT_CONFIG_DIR = configDir;
  let queue;
  try {
    queue = await import(`../src/queue.js?row-deferral-6346=${configDir.length}`);
    await queue.initQueue();
    const first = queue.enqueue('orbit-6346-fixture', '[Orbit] Prompt #6346 — deferred owner');
    const sibling = queue.enqueue('orbit-6346-fixture', '[Orbit] Prompt #6347 — unrelated sibling');
    // recordLaunchDeferral writes next_recheck_at as now + retryDelayMs, and dequeue skips a
    // row whose recheck is still in the future. A fixed epoch clock would put the backoff in
    // 1970, leaving the deferred row claimable and hiding the sibling-eligibility assertion.
    const deferredAt = Date.now();
    const outcomes = [0, 1, 2].map(offset => queue.recordLaunchDeferral(first, {
      gate: 'repository-quarantine',
      reason: 'owned worktree quarantined',
      retryDelayMs: 60_000,
      now: new Date(deferredAt + offset),
    }));
    assert.deepEqual(outcomes.map(item => item.count), [1, 2, 3]);
    assert.equal(outcomes[2].surfaced, true);
    assert.equal(queue.getById(first).metadata.launchDeferral.count, 3);
    assert.equal(queue.dequeue('orbit-6346-fixture').id, sibling);
  } finally {
    try { queue?.getDb()?.close(); } catch { /* process teardown is authoritative */ }
    if (previousConfigDir == null) delete process.env.ORBIT_CONFIG_DIR;
    else process.env.ORBIT_CONFIG_DIR = previousConfigDir;
    rmSync(configDir, { recursive: true, force: true });
  }
});
