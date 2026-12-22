import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decideDependencyLaunch,
  resolveDependencySatisfaction,
} from '../src/dependency-satisfaction.js';
import { resolveTerminalStatusFromProjection } from '../src/routes/queue.js';

test('partial queue status with a real implementation commit launches an approved dependent', () => {
  const dependency = resolveDependencySatisfaction({
    dependency: '5156',
    queueRows: [{ id: 5156, status: 'partial' }],
    projectionEntry: {
      number: '5156',
      status: 'partial',
      finalState: 'SHIPPED',
      commit: '9508920a',
      hasImplementationCommit: true,
      flags: ['db-partial-git-shipped'],
    },
  });

  assert.equal(dependency.satisfied, true);
  assert.equal(dependency.reason, 'implementation-commit');
  assert.equal(
    resolveTerminalStatusFromProjection(
      { status: 'partial', promptNumberParsed: true, promptNumber: '5156' },
      {
        number: '5156',
        status: 'partial',
        finalState: 'SHIPPED',
        commit: '9508920a',
        hasImplementationCommit: true,
        flags: ['db-partial-git-shipped'],
      },
    )?.status,
    'completed',
    'the card/history path consumes the same dependency evidence',
  );
  assert.deepEqual(
    decideDependencyLaunch([dependency], { approved: true, freeSlotAvailable: true }),
    {
      ready: true,
      action: 'launch',
      nextStatus: 'pending',
      reason: 'dependencies-satisfied-and-approved',
      approvalAuthority: 'legacy-approved',
      preserveApproval: true,
      waitingFor: [],
    },
  );
});

test('failed dependency without an implementation commit stays explicitly approved and blocked', () => {
  const dependency = resolveDependencySatisfaction({
    dependency: '5156',
    queueRows: [{ id: 5156, status: 'failed' }],
    projectionEntry: {
      number: '5156',
      status: 'failed',
      finalState: 'FAILED',
      commit: null,
      hasImplementationCommit: false,
    },
  });
  const decision = decideDependencyLaunch([dependency], { approved: true, freeSlotAvailable: true });

  assert.equal(dependency.satisfied, false);
  assert.equal(decision.action, 'hold');
  assert.equal(decision.nextStatus, 'waiting');
  assert.equal(decision.preserveApproval, true);
  assert.match(decision.waitingFor[0], /Dependency #5156 is failed/);
});

test('an active retry keeps dependents blocked even when the superseded parent projection looks shipped', () => {
  const result = resolveDependencySatisfaction({
    dependency: '5932',
    queueRows: [
      {
        id: 10198,
        status: 'superseded',
        replaced_by_queue_id: 10242,
      },
      {
        id: 10242,
        status: 'pending',
        parent_queue_row_id: 10198,
        authoritative_prompt_number: '5932',
      },
    ],
    projectionEntry: {
      number: '5932',
      status: 'superseded',
      finalState: 'SUPERSEDED_BY_OPERATOR',
      commit: '06fba8caa',
    },
    logShipped: true,
    // The durable terminal-reason store can still expose the failed parent's
    // prior verdict. The replacement link owns retry lineage.
    getTerminalReason: rowId => rowId === 10198 ? { state: 'EVIDENCE_INCOMPLETE' } : null,
  });

  assert.equal(result.satisfied, false);
  assert.equal(result.resolvedState, 'PENDING');
  assert.equal(result.reason, 'queue-successor-pending');
  assert.match(result.message, /Dependency #5932 successor is pending/);
});

test('a completed retry satisfies the dependency lineage', () => {
  const result = resolveDependencySatisfaction({
    dependency: '5932',
    queueRows: [
      {
        id: 10198,
        status: 'superseded',
        replaced_by_queue_id: 10242,
      },
      {
        id: 10242,
        status: 'completed',
        parent_queue_row_id: 10198,
        authoritative_prompt_number: '5932',
        commit_verified_hash: 'b'.repeat(40),
      },
    ],
  });

  assert.equal(result.satisfied, true);
  assert.equal(result.resolvedState, 'COMPLETED');
  assert.equal(result.reason, 'successor-completed');
  assert.equal(result.commit, 'b'.repeat(40));
});

test('a superseded dependency with no active retry keeps its prior completed-elsewhere behavior', () => {
  const result = resolveDependencySatisfaction({
    dependency: '5932',
    queueRows: [{ id: 10198, status: 'superseded' }],
    projectionEntry: {
      number: '5932',
      status: 'superseded',
      finalState: 'SUPERSEDED_BY_OPERATOR',
      commit: 'c'.repeat(40),
    },
  });

  assert.equal(result.satisfied, true);
  assert.equal(result.resolvedState, 'SUPERSEDED_BY_OPERATOR');
  assert.equal(result.reason, 'projection-shipped');
});

test('finalizing never releases a dependent before the final verdict', () => {
  const result = resolveDependencySatisfaction({
    dependency: '5932',
    queueRows: [{
      id: 10242,
      status: 'finalizing',
      commit_verified_hash: 'd'.repeat(40),
    }],
    projectionEntry: {
      number: '5932',
      status: 'shipped',
      finalState: 'SHIPPED',
      commit: 'd'.repeat(40),
      hasImplementationCommit: true,
    },
    logShipped: true,
  });

  assert.equal(result.satisfied, false);
  assert.equal(result.resolvedState, 'FINALIZING');
  assert.equal(result.reason, 'queue-finalizing');
});
