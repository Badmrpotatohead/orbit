import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { resolveDisplayedOutcome } from '../src/displayed-outcome.js';
import { projectLaunchFailureEvidence } from '../src/launch-failure-pipeline-evidence.js';
import { projectPipelineOutcome } from '../src/pipeline-error-authority.js';
import actionPolicyModule from '../src/modules/pipeline-action-policy.cjs';

const root = path.resolve(import.meta.dirname, '..');
const actionPolicy = actionPolicyModule?.default || actionPolicyModule;

function pausedLaunchFixture() {
  return {
    id: 6770,
    queueRowId: 6770,
    project: 'orbit',
    status: 'launch_failed',
    verdict: null,
    launch_state: 'paused_launch_failed',
    launch_stage: 'spawn_retry_exhausted',
    launch_stage_reason: 'agent executable was unavailable',
    launch_failure_count: 3,
    error: 'ENOENT: agent executable was unavailable',
    metadata: {
      launchRetry: {
        attempt: 3,
        maxAttempts: 3,
        failureStage: 'process_spawn',
        failureReason: 'agent executable was unavailable',
        state: 'paused_launch_failed',
      },
    },
    terminal_reason: {
      state: 'LAUNCH_FAILED',
      headline: 'Launch paused after 3 automatic attempts',
      retryable: true,
      evidence: {
        source: 'launch-retry-coordinator',
        failureStage: 'process_spawn',
        failureReason: 'agent executable was unavailable',
        attempt: 3,
        maxAttempts: 3,
      },
    },
  };
}

test('#6770 recoverable launch pause is actionable without a terminal verdict', () => {
  const row = pausedLaunchFixture();
  const evidence = projectLaunchFailureEvidence(row);
  assert.deepEqual({
    stage: evidence.stage,
    reason: evidence.reason,
    attempt: evidence.attempt,
    maxAttempts: evidence.maxAttempts,
    lastError: evidence.lastError,
    retryable: evidence.retryable,
    recoverablePause: evidence.recoverablePause,
  }, {
    stage: 'process_spawn',
    reason: 'agent executable was unavailable',
    attempt: 3,
    maxAttempts: 3,
    lastError: 'ENOENT: agent executable was unavailable',
    retryable: true,
    recoverablePause: true,
  });

  const displayed = resolveDisplayedOutcome({ row, terminalReason: row.terminal_reason });
  assert.equal(displayed.verdict, null);
  assert.equal(displayed.retryable, true);

  const item = { ...row, terminalReason: row.terminal_reason, launchFailureEvidence: evidence, retryable: displayed.retryable };
  const outcome = projectPipelineOutcome(item);
  assert.equal(outcome.kind, 'actionable_failure');
  assert.equal(outcome.actionAvailable, true);
  assert.equal(outcome.finalState, 'LAUNCH_FAILED');
  item.pipelineOutcome = outcome;
  assert.equal(actionPolicy.evaluatePipelineAction('retry', item).allowed, true);
  assert.equal(item.verdict, null);
});

test('#6770 a status-only launch label does not manufacture an actionable failure', () => {
  const row = { status: 'launch_failed', verdict: null };
  assert.equal(projectLaunchFailureEvidence(row), null);
  assert.equal(projectPipelineOutcome(row).kind, 'neutral');
  assert.equal(actionPolicy.evaluatePipelineAction('retry', row).allowed, false);
});

test('#6863 a shipped retry successor cannot be relabeled as a stale launch failure', () => {
  const outcome = projectPipelineOutcome({
    status: 'completed',
    displayStatus: 'completed',
    verdict: 'shipped',
    finalState: 'SHIPPED',
    retryable: false,
    launch_state: 'paused_launch_failed',
    metadata: { launchRetry: { state: 'paused_launch_failed' } },
    replaced_by_queue_id: 11303,
  });
  assert.equal(outcome.kind, 'resolved');
  assert.equal(outcome.actionAvailable, false);
  assert.equal(outcome.finalState, 'SHIPPED');

  const linkedPredecessor = projectPipelineOutcome({
    ...pausedLaunchFixture(),
    replaced_by_queue_id: 11303,
  });
  assert.equal(linkedPredecessor.kind, 'resolved');
  assert.equal(linkedPredecessor.actionAvailable, false);
});

test('#6863 a genuinely paused row without final state remains actionable', () => {
  const outcome = projectPipelineOutcome(pausedLaunchFixture());
  assert.equal(outcome.kind, 'actionable_failure');
  assert.equal(outcome.actionAvailable, true);
  assert.equal(outcome.finalState, 'LAUNCH_FAILED');
});

test('#6770 Pipeline card presents canonical evidence and the supported retry route', () => {
  const source = readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');
  assert.match(source, /data-rp-launch-failure-evidence/);
  assert.match(source, /Recoverable launch pause — retry available/);
  for (const label of ['Stage', 'Attempts', 'Reason', 'Last error']) assert.match(source, new RegExp(`\\['${label}'`));
  assert.match(source, /rpPipelineRetryFailedPrompt\(\$\{item\.queueRowId\}\)/);
  assert.match(source, /_rpFetchWithOptimisticTimeout\(`\/queue\/\$\{queueRowId\}\/retry`/);
});
