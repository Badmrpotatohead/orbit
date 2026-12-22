import test from 'node:test';
import assert from 'node:assert/strict';

import {
  evaluateRunningRowRecovery,
  evaluateTrackedRunningRowRecovery,
  markPtyStreamActivity,
  PTY_STREAM_ACTIVITY_THROTTLE_MS,
  RUNNING_ROW_ACTIVITY_SOURCE_PROMPT_LOG,
  RUNNING_ROW_DEAD_PROCESS_GRACE_MS,
  RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS,
  RUNNING_ROW_MIN_RECOVERY_AGE_MS,
  resolveRunningRowProcessState,
} from '../src/running-row-activity.js';

const NOW = Date.parse('2026-07-11T12:00:00.000Z');
const STALL_TIMEOUT_MS = 5 * 60 * 1000;

test('recent throttled PTY stream activity keeps a live row out of recovery', () => {
  const entry = { pid: 1234, exitCode: null, lastActivityTime: NOW - STALL_TIMEOUT_MS - 1, _hadOutput: false };
  assert.equal(markPtyStreamActivity(entry, NOW), true);
  assert.equal(entry._hadOutput, true);

  const decision = evaluateRunningRowRecovery({
    nowMs: NOW,
    activityMs: entry.lastActivityTime,
    stallTimeoutMs: STALL_TIMEOUT_MS,
  });
  assert.equal(decision.recover, false);

  assert.equal(markPtyStreamActivity(entry, NOW + PTY_STREAM_ACTIVITY_THROTTLE_MS), false);
  assert.equal(entry.lastActivityTime, NOW + PTY_STREAM_ACTIVITY_THROTTLE_MS);
});

test('every PTY chunk advances the in-memory clock while durable writes stay throttled', () => {
  const entry = { pid: 1234, exitCode: null, lastActivityTime: NOW - 10_000, _hadOutput: false };
  assert.equal(markPtyStreamActivity(entry, NOW), true);
  assert.equal(markPtyStreamActivity(entry, NOW + 100), false);
  assert.equal(entry.lastActivityTime, NOW + 100);
  assert.equal(entry._hadOutput, true);
  assert.equal(entry._lastPtyActivityPersistMs, NOW);
});

test('stale row with prompt-log growth since the prior tick is not recovered', () => {
  const decision = evaluateRunningRowRecovery({
    nowMs: NOW,
    activityMs: NOW - (10 * 60 * 1000),
    stallTimeoutMs: STALL_TIMEOUT_MS,
    promptLogStats: [{ path: 'codex.log', previousSize: 1000, size: 1400, mtimeMs: NOW - 1000 }],
  });

  assert.equal(decision.recover, false);
  assert.equal(decision.source, RUNNING_ROW_ACTIVITY_SOURCE_PROMPT_LOG);
});

test('stale row with no output and no prompt-log growth is recovered', () => {
  const decision = evaluateRunningRowRecovery({
    nowMs: NOW,
    activityMs: NOW - (10 * 60 * 1000),
    stallTimeoutMs: STALL_TIMEOUT_MS,
    promptLogStats: [{ path: 'claude.log', previousSize: 1400, size: 1400, mtimeMs: NOW - (8 * 60 * 1000) }],
  });

  assert.equal(decision.recover, true);
});

test('confirmed dead process bypasses recent stream activity after the settle floor', () => {
  const decision = evaluateRunningRowRecovery({
    nowMs: NOW,
    activityMs: NOW - 1000,
    stallTimeoutMs: STALL_TIMEOUT_MS,
    processConfirmedDead: true,
    processDeadAtMs: NOW - RUNNING_ROW_DEAD_PROCESS_GRACE_MS - 1,
    deadProcessGraceMs: RUNNING_ROW_DEAD_PROCESS_GRACE_MS,
  });

  assert.deepEqual(decision, { recover: true, source: 'confirmed-dead-process' });
});

test('confirmed dead process remains protected during the settle floor', () => {
  const decision = evaluateRunningRowRecovery({
    nowMs: NOW,
    activityMs: NOW - (10 * 60 * 1000),
    stallTimeoutMs: STALL_TIMEOUT_MS,
    processConfirmedDead: true,
    processDeadAtMs: NOW - RUNNING_ROW_DEAD_PROCESS_GRACE_MS + 1,
    deadProcessGraceMs: RUNNING_ROW_DEAD_PROCESS_GRACE_MS,
  });

  assert.deepEqual(decision, { recover: false, source: 'dead-process-settle' });
});

test('confirmed dead process requires a valid positive death timestamp', () => {
  for (const processDeadAtMs of [0, -1, Number.NaN]) {
    const decision = evaluateRunningRowRecovery({
      nowMs: NOW,
      activityMs: NOW - (10 * 60 * 1000),
      stallTimeoutMs: STALL_TIMEOUT_MS,
      processConfirmedDead: true,
      processDeadAtMs,
      deadProcessGraceMs: RUNNING_ROW_DEAD_PROCESS_GRACE_MS,
    });
    assert.deepEqual(decision, { recover: false, source: 'dead-process-settle' });
  }
});

test('omitted or false process death evidence preserves every legacy return shape', () => {
  const cases = [
    {
      args: { activityMs: NOW - 1000 },
      expected: { recover: false, source: 'stream', activityMs: NOW - 1000 },
    },
    {
      args: {
        activityMs: NOW - (10 * 60 * 1000),
        promptLogStats: [{ path: 'codex.log', previousSize: 10, size: 20, mtimeMs: NOW - 1000 }],
      },
      expected: {
        recover: false,
        source: RUNNING_ROW_ACTIVITY_SOURCE_PROMPT_LOG,
        activityMs: NOW - 1000,
        detail: 'codex.log',
      },
    },
    {
      args: { activityMs: NOW - (10 * 60 * 1000) },
      expected: { recover: true, source: null, activityMs: NOW - (10 * 60 * 1000) },
    },
    {
      args: { activityMs: NOW + 61_000 },
      expected: { recover: true, source: null, activityMs: NOW + 61_000 },
    },
    {
      args: { activityMs: Number.NaN },
      expected: { recover: true, source: null, activityMs: 0 },
    },
  ];

  for (const { args, expected } of cases) {
    const baseArgs = { nowMs: NOW, stallTimeoutMs: STALL_TIMEOUT_MS, ...args };
    assert.deepEqual(evaluateRunningRowRecovery(baseArgs), expected);
    assert.deepEqual(evaluateRunningRowRecovery({ ...baseArgs, processConfirmedDead: false }), expected);
  }
});

test('resolveRunningRowProcessState distinguishes positive death evidence from ambiguity', () => {
  const exitObservedAt = NOW - 60_000;
  assert.deepEqual(resolveRunningRowProcessState({
    exitCode: 0,
    _deadObservedAt: exitObservedAt,
  }, { nowMs: NOW, isProcessAlive: () => true }), {
    state: 'confirmed_dead',
    deadObservedAtMs: exitObservedAt,
    reason: 'exit-code',
  });

  const tombstonedAt = NOW - 70_000;
  assert.deepEqual(resolveRunningRowProcessState({
    exitCode: null,
    _tombstonedAt: tombstonedAt,
  }, { nowMs: NOW, isProcessAlive: () => true }), {
    state: 'confirmed_dead',
    deadObservedAtMs: tombstonedAt,
    reason: 'tombstone',
  });

  assert.deepEqual(resolveRunningRowProcessState({
    pid: 1234,
    exitCode: null,
    _deadProbes: 1,
  }, { nowMs: NOW, isProcessAlive: () => false }), {
    state: 'suspected_dead',
    deadObservedAtMs: 0,
    reason: 'pid-probe',
  });
  assert.deepEqual(resolveRunningRowProcessState({
    pid: 1234,
    exitCode: null,
    _deadProbes: 2,
    _deadObservedAt: exitObservedAt,
  }, { nowMs: NOW, isProcessAlive: () => false }), {
    state: 'confirmed_dead',
    deadObservedAtMs: exitObservedAt,
    reason: 'pid-probe-confirmed',
  });
  assert.deepEqual(resolveRunningRowProcessState({ pid: null, exitCode: null }, { nowMs: NOW }), {
    state: 'unknown',
    deadObservedAtMs: 0,
    reason: 'missing-pid',
  });
  assert.deepEqual(resolveRunningRowProcessState(null, { nowMs: NOW }), {
    state: 'unknown',
    deadObservedAtMs: 0,
    reason: 'missing-entry',
  });
});

test('tracked recovery only fast-paths settled, old-enough, confirmed death', () => {
  const staleActivityMs = NOW - (10 * 60 * 1000);
  const settledDeathAtMs = NOW - RUNNING_ROW_DEAD_PROCESS_GRACE_MS - 1;
  const eligible = evaluateTrackedRunningRowRecovery({
    entry: { exitCode: 1, _deadObservedAt: settledDeathAtMs },
    runningMs: RUNNING_ROW_MIN_RECOVERY_AGE_MS,
    nowMs: NOW,
    activityMs: NOW - 1000,
    stallTimeoutMs: STALL_TIMEOUT_MS,
  });
  assert.equal(eligible.deadFastPathEligible, true);
  assert.deepEqual(eligible.decision, { recover: true, source: 'confirmed-dead-process' });

  const missingEntry = evaluateTrackedRunningRowRecovery({
    entry: null,
    runningMs: RUNNING_ROW_MIN_RECOVERY_AGE_MS,
    nowMs: NOW,
    activityMs: NOW - 1000,
    stallTimeoutMs: STALL_TIMEOUT_MS,
  });
  assert.equal(missingEntry.processState.state, 'unknown');
  assert.equal(missingEntry.decision.recover, false);

  const firstFailedProbe = evaluateTrackedRunningRowRecovery({
    entry: { pid: 1234, exitCode: null, _deadProbes: 1 },
    runningMs: RUNNING_ROW_MIN_RECOVERY_AGE_MS,
    nowMs: NOW,
    activityMs: NOW - 1000,
    stallTimeoutMs: STALL_TIMEOUT_MS,
    isProcessAlive: () => false,
  });
  assert.equal(firstFailedProbe.processState.state, 'suspected_dead');
  assert.equal(firstFailedProbe.decision.recover, false);

  const tooYoung = evaluateTrackedRunningRowRecovery({
    entry: { exitCode: 1, _deadObservedAt: settledDeathAtMs },
    runningMs: RUNNING_ROW_MIN_RECOVERY_AGE_MS - 1,
    nowMs: NOW,
    activityMs: NOW - 1000,
    stallTimeoutMs: STALL_TIMEOUT_MS,
  });
  assert.equal(tooYoung.deadFastPathEligible, false);
  assert.equal(tooYoung.decision.recover, false);

  const unsettledDeath = evaluateTrackedRunningRowRecovery({
    entry: { exitCode: 1, _deadObservedAt: NOW - RUNNING_ROW_DEAD_PROCESS_GRACE_MS + 1 },
    runningMs: RUNNING_ROW_MIN_RECOVERY_AGE_MS,
    nowMs: NOW,
    activityMs: staleActivityMs,
    stallTimeoutMs: STALL_TIMEOUT_MS,
  });
  assert.deepEqual(unsettledDeath.decision, { recover: false, source: 'dead-process-settle' });
});

test('live Codex and Claude rows with prior PTY output are never stall-sweep kill eligible', () => {
  for (const runner of ['codex', 'claude']) {
    const result = evaluateTrackedRunningRowRecovery({
      entry: { runner, pid: 1234, exitCode: null, _hadOutput: true },
      runningMs: RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS * 4,
      nowMs: NOW,
      activityMs: NOW - RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS * 2,
      stallTimeoutMs: STALL_TIMEOUT_MS,
      promptLogStats: [],
      isProcessAlive: () => true,
    });
    assert.equal(result.processState.state, 'alive');
    assert.equal(result.liveRecoveryEligible, false);
    assert.equal(result.decision.recover, false);
    assert.equal(result.decision.source, 'live-pty-output-protected');
  }
});

test('live process with any prompt-log output is protected even when its clock is stale', () => {
  const result = evaluateTrackedRunningRowRecovery({
    entry: { pid: 1234, exitCode: null, _hadOutput: false },
    runningMs: RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS * 2,
    nowMs: NOW,
    activityMs: NOW - RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS * 2,
    stallTimeoutMs: STALL_TIMEOUT_MS,
    promptLogStats: [{ path: 'agent.log', size: 1, previousSize: 1, mtimeMs: NOW - RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS }],
    isProcessAlive: () => true,
  });
  assert.equal(result.liveRecoveryEligible, false);
  assert.equal(result.decision.source, 'live-prompt-log-output-protected');
});

test('truly hung live process remains recoverable only after the conservative zero-output window', () => {
  const base = {
    entry: { pid: 1234, exitCode: null, _hadOutput: false },
    nowMs: NOW,
    activityMs: NOW - RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS,
    stallTimeoutMs: STALL_TIMEOUT_MS,
    promptLogStats: [{ path: 'agent.log', size: 0, previousSize: 0, mtimeMs: NOW - RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS }],
    isProcessAlive: () => true,
  };
  const protectedResult = evaluateTrackedRunningRowRecovery({
    ...base,
    runningMs: RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS - 1,
  });
  assert.equal(protectedResult.decision.recover, false);
  assert.equal(protectedResult.decision.source, 'live-zero-output-grace');

  const recoverable = evaluateTrackedRunningRowRecovery({
    ...base,
    runningMs: RUNNING_ROW_LIVE_ZERO_OUTPUT_RECOVERY_MS,
  });
  assert.equal(recoverable.liveRecoveryEligible, true);
  assert.equal(recoverable.decision.recover, true);
  assert.equal(recoverable.decision.source, 'live-zero-output-timeout');
});
