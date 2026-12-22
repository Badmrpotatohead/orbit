import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';

import {
  LAUNCH_ISOLATION_PHASE_TIMEOUT_MS,
  resetProjectLaunchHousekeepingCache,
  resolveIsolationClaimContext,
} from '../src/spawn/spawn-claude-code.js';

// #7220 shares a clean housekeeping run per project for its TTL. Both tests use
// the same project, so without a reset the timeout test reuses the first test's
// clean run and its index-janitor stub never runs.
beforeEach(() => resetProjectLaunchHousekeepingCache());

const common = {
  candidateRow: { id: 7011, project: 'orbit' },
  db: {},
  log: () => {},
  projectConfig: {},
  projectRoot: 'C:/fixture/orbit',
  reconcileProjectScaffold: async ({ projectConfig }) => projectConfig,
  slug: 'orbit',
};

test('#7011 passes one bounded worker budget through every launch-isolation Git phase', async () => {
  const calls = [];
  const runGit = async () => ({ ok: true, status: 0, stdout: '', stderr: '' });
  const result = await resolveIsolationClaimContext({
    ...common,
    runGit,
    runIndexJanitor: async options => {
      calls.push(['index-janitor', options]);
      return { ran: false, reason: 'index-clean' };
    },
    completeHeldCommitsBeforeClaim: async (_root, _slug, options) => {
      calls.push(['held-commits', options]);
      return { safeToClaim: true };
    },
    captureStrandedWorkBeforeClaim: async (_root, _slug, options) => {
      calls.push(['stranded-work', options]);
    },
    prepareRunClaimContext: async options => {
      calls.push(['prepare-claim', options]);
      return { enabled: true };
    },
  });

  assert.equal(result.shouldContinue, true);
  assert.deepEqual(calls.map(([phase]) => phase), [
    'index-janitor', 'held-commits', 'stranded-work', 'prepare-claim',
  ]);
  assert.equal(calls[0][1].timeoutMs, LAUNCH_ISOLATION_PHASE_TIMEOUT_MS);
  assert.equal(calls[1][1].timeoutMs, LAUNCH_ISOLATION_PHASE_TIMEOUT_MS);
  assert.equal(calls[1][1].runGit, runGit);
  assert.equal(calls[2][1].timeoutMs, LAUNCH_ISOLATION_PHASE_TIMEOUT_MS);
  assert.equal(calls[2][1].runGit, runGit);
  assert.equal(calls[3][1].runGit, runGit);
});

test('#7011 rejects a simulated 30s Git worker timeout without a main-loop hold', async () => {
  let turnRan = false;
  const turn = new Promise(resolve => setImmediate(() => { turnRan = true; resolve(); }));
  const result = await resolveIsolationClaimContext({
    ...common,
    runIndexJanitor: async ({ timeoutMs }) => {
      assert.ok(timeoutMs < 30_000, 'the 30s child must be terminated before it can freeze a launch');
      await turn;
      const error = new Error(`git worker child timed out after ${timeoutMs}ms`);
      error.code = 'ETIMEDOUT';
      throw error;
    },
    completeHeldCommitsBeforeClaim: async () => { throw new Error('must not run after index timeout'); },
    captureStrandedWorkBeforeClaim: async () => { throw new Error('must not run after index timeout'); },
    prepareRunClaimContext: async () => { throw new Error('must not run after index timeout'); },
  });

  assert.equal(turnRan, true, 'the event loop turns while the slow child is pending');
  assert.equal(result.shouldContinue, false);
  assert.equal(result.projectDenial.gate, 'index-janitor');
  assert.match(String(result.error?.message), /timed out after 25000ms/);
});
