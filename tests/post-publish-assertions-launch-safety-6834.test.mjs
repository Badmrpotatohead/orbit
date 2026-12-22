import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { withLaunchSubprocessGuard } from '../src/launch-subprocess-guard.js';
import {
  applySettlementVerdictGates,
  runPostPublishAssertions,
} from '../src/post-publish-assertions.js';
import { defaultRunGit } from '../src/worktree-run-isolation.js';

test('a throwing post-publish assertion fails closed without aborting its guarded launch', async () => {
  let launchContinued = false;
  const assertions = await withLaunchSubprocessGuard(async () => {
    const result = await runPostPublishAssertions({
      projectRoot: process.cwd(),
      canonicalRef: 'refs/heads/master',
      runBranch: 'run/q6834',
      runCommits: ['a'.repeat(40)],
      expectsCommit: true,
      now: () => '2026-08-30T00:00:00.000Z',
      runGit: async () => {
        throw Object.assign(new Error('simulated async assertion failure'), { code: 'SIMULATED_ASSERTION_FAILURE' });
      },
    });
    launchContinued = true;
    return result;
  });

  assert.equal(launchContinued, true, 'the surrounding spawn must continue after assertion containment');
  assert.equal(assertions.passed, false);
  assert.equal(assertions.firstFailure.name, 'assertion-execution');
  assert.equal(assertions.firstFailure.code, 'SIMULATED_ASSERTION_FAILURE');
  const gated = applySettlementVerdictGates({ verdict: 'shipped', postPublishAssertions: assertions });
  assert.equal(gated.verdict, 'partial', 'a contained assertion failure must never grade as shipped');
  assert.equal(gated.terminalReason.state, 'NEEDS_RECOVERY');
  assert.equal(gated.terminalReason.evidence.failingCheck, 'assertion-execution');
});

test('the queued-launch guard still rejects sync Git if it is reintroduced', async () => {
  await withLaunchSubprocessGuard(async () => {
    assert.throws(
      () => defaultRunGit(process.cwd(), ['rev-parse', '--is-inside-work-tree']),
      /Synchronous subprocess spawnSync \(git\) is forbidden during queued launch/,
    );
  });
});

test('retry-recovery settlement prepares assertion evidence before writing its verdict', () => {
  const spawnSource = readFileSync(join(process.cwd(), 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  const queueSource = readFileSync(join(process.cwd(), 'src', 'queue.js'), 'utf8');
  const workerSource = readFileSync(join(process.cwd(), 'src', 'git-executor-worker.js'), 'utf8');

  assert.match(spawnSource, /await queueUpdateStatusWithGitEvidence\(row\.id, _status,/);
  assert.match(workerSource, /postPublishAssertions = await runPostPublishAssertions\(\{/);
  assert.doesNotMatch(queueSource, /runPostPublishAssertions\(/,
    'the synchronous verdict writer must not retain an assertion Git fallback');
  assert.match(queueSource, /postPublishAssertionUnavailable\(/,
    'missing async evidence must be recorded as unavailable');
  assert.doesNotMatch(queueSource, /ASYNC_GIT_EVIDENCE_UNAVAILABLE[\s\S]{0,500}passed:\s*false/,
    'missing async evidence must never be manufactured into a failed assertion');
});
