import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeFinalizeRunVerdict, computeFinalVerdict } from '../src/queue-finalization.js';
import { buildResult } from '../src/run-result.js';
import {
  executeLatchedLiveMonitorTermination,
  matchLiveMonitorTerminationAtExit,
  planLiveMonitorPostSettlement,
  planLiveMonitorTermination,
  resolveLiveMonitorExitForCoordinator,
  revalidateLiveMonitorTermination,
} from '../src/live-monitor-termination.js';

function fixture() {
  const launchAttemptId = '11111111-1111-4111-8111-111111111111';
  const sessionId = 'orbit--q7';
  const row = {
    id: 7,
    project: 'orbit',
    status: 'running',
    owner_pid: 4242,
    owner_session_id: sessionId,
    launch_attempt_id: launchAttemptId,
  };
  const entry = {
    slug: 'orbit',
    queueRowId: 7,
    sessionId,
    launchAttemptId,
    pid: 4242,
    exitCode: null,
  };
  return { row, entry, activeEntry: entry, sessionId, launchAttemptId };
}

test('live monitor latches exact durable ownership before one kill request', () => {
  const state = fixture();
  const planned = planLiveMonitorTermination({
    ...state,
    kind: 'quota',
    reason: 'Provider quota reached',
    provider: 'gemini',
    quotaText: 'quota reached',
    requestedAt: '2026-07-27T00:00:00.000Z',
  });
  assert.equal(planned.action, 'terminate');
  state.entry._liveMonitorTermination = planned.request;
  assert.deepEqual(revalidateLiveMonitorTermination({
    ...state,
    request: planned.request,
  }), { ok: true, request: planned.request });
  assert.equal(
    planLiveMonitorTermination({
      ...state,
      kind: 'quota',
      reason: 'Provider quota reached',
    }).action,
    'duplicate',
  );
});

test('liveness watchdog termination is attributable and requests recovered-work surfacing', () => {
  const state = fixture();
  const planned = planLiveMonitorTermination({
    ...state,
    kind: 'liveness-watchdog',
    reason: 'Session terminated by liveness watchdog: all observable activity quiet; pty-output was the last observed signal',
    event: { type: 'runaway', reason: 'liveness-watchdog', quietSignal: 'pty-output' },
  });
  assert.equal(planned.action, 'terminate');
  assert.equal(planned.request.kind, 'liveness-watchdog');
  assert.equal(planned.request.event.quietSignal, 'pty-output');
  state.row.status = 'failed';
  const settlement = planLiveMonitorPostSettlement({ row: state.row, request: planned.request });
  assert.equal(settlement.action, 'settle');
  assert.equal(settlement.surfaceRecoveredWork, true);

  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  assert.match(serverSource, /preserveDirtyRunWorktree as _isoPreserveDirtyRunWorktree/);
  assert.match(serverSource, /Watchdog terminated run · work preserved in/);
  assert.match(serverSource, /quietSignal: request\.event\?\.quietSignal/);
  assert.match(pipelineSource, /Terminated by liveness watchdog · quiet signal:/);
});

test('replacement entries, owners, attempts, PIDs, and terminal rows fail closed', () => {
  for (const mutate of [
    state => { state.activeEntry = { ...state.entry }; },
    state => { state.row.owner_pid = 9999; },
    state => { state.row.owner_session_id = 'replacement'; },
    state => { state.row.launch_attempt_id = '22222222-2222-4222-8222-222222222222'; },
    state => { delete state.entry.sessionId; },
    state => { state.entry.pid = 9999; },
    state => { state.row.status = 'completed'; },
  ]) {
    const state = fixture();
    mutate(state);
    assert.equal(
      planLiveMonitorTermination({
        ...state,
        kind: 'inactivity',
        reason: 'inactivity timeout',
      }).action,
      'refuse',
    );
  }
});

test('exit settlement binds the observed child PID and preserves evidence precedence', async () => {
  const state = fixture();
  const planned = planLiveMonitorTermination({
    ...state,
    kind: 'max-runtime',
    reason: 'maximum runtime exceeded',
  });
  state.entry._liveMonitorTermination = planned.request;
  assert.equal(matchLiveMonitorTerminationAtExit({
    ...state,
    exitedPid: 9999,
  }).ok, false);
  assert.equal(matchLiveMonitorTerminationAtExit({
    ...state,
    exitedPid: 4242,
  }).ok, true);
  let synchronousExitObserved = false;
  const executed = await executeLatchedLiveMonitorTermination({
    entry: state.entry,
    request: planned.request,
    revalidate: () => revalidateLiveMonitorTermination({
      ...state,
      request: planned.request,
    }),
    terminate: () => {
      synchronousExitObserved = matchLiveMonitorTerminationAtExit({
        ...state,
        exitedPid: 4242,
      }).ok;
      planned.request.exitObserved = synchronousExitObserved;
      assert.equal(planned.request.killSent, false);
    },
  });
  assert.equal(executed.ok, true);
  assert.equal(synchronousExitObserved, true);
  assert.equal(planned.request.killSent, true);

  const refusedState = fixture();
  const refusedPlan = planLiveMonitorTermination({
    ...refusedState,
    kind: 'max-runtime',
    reason: 'maximum runtime exceeded',
  });
  refusedState.entry._liveMonitorTermination = refusedPlan.request;
  const refused = await executeLatchedLiveMonitorTermination({
    entry: refusedState.entry,
    request: refusedPlan.request,
    revalidate: () => revalidateLiveMonitorTermination({
      ...refusedState,
      request: refusedPlan.request,
    }),
    terminate: () => false,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'kill-not-accepted');
  assert.equal(refusedState.entry._liveMonitorTermination, undefined);
  assert.equal(refusedPlan.request.killAttempted, false);

  const throwingState = fixture();
  const throwingPlan = planLiveMonitorTermination({
    ...throwingState,
    kind: 'max-runtime',
    reason: 'maximum runtime exceeded',
  });
  throwingState.entry._liveMonitorTermination = throwingPlan.request;
  const threwAfterExit = await executeLatchedLiveMonitorTermination({
    entry: throwingState.entry,
    request: throwingPlan.request,
    revalidate: () => revalidateLiveMonitorTermination({
      ...throwingState,
      request: throwingPlan.request,
    }),
    terminate: () => {
      throwingPlan.request.exitObserved = true;
      throw new Error('wrapper threw after synchronous exit');
    },
  });
  assert.equal(threwAfterExit.ok, true);
  assert.equal(threwAfterExit.acceptedByObservedExit, true);
  assert.equal(throwingState.entry._liveMonitorTermination, throwingPlan.request);
  assert.equal(throwingPlan.request.killSent, true);

  assert.deepEqual(resolveLiveMonitorExitForCoordinator({
    rawExitCode: 0,
    rawSignal: null,
    request: planned.request,
    row: state.row,
  }), {
    exitCode: 124,
    signal: null,
    forcedFailure: true,
    completedEvidenceWon: false,
  });
  assert.deepEqual(resolveLiveMonitorExitForCoordinator({
    rawExitCode: 143,
    rawSignal: 'SIGTERM',
    request: planned.request,
    row: state.row,
  }), {
    exitCode: 143,
    signal: 'SIGTERM',
    forcedFailure: false,
    completedEvidenceWon: false,
  });
  assert.deepEqual(resolveLiveMonitorExitForCoordinator({
    rawExitCode: 143,
    rawSignal: 'SIGTERM',
    request: planned.request,
    row: {
      ...state.row,
      report_status: 'Shipped',
      commit_verified_hash: 'a'.repeat(40),
    },
  }), {
    exitCode: 0,
    signal: null,
    forcedFailure: false,
    completedEvidenceWon: true,
  });
});

test('run result preserves typed monitor and recovered-work evidence', async () => {
  const result = buildResult({
    queueRowId: 7,
    promptNumber: '5865k1',
    project: 'orbit',
    exitCode: 124,
    commits: [],
    expectsCommit: true,
    killedByMonitor: true,
    monitorTermination: {
      kind: 'inactivity',
      reason: 'inactivity timeout',
      originalPid: 4242,
    },
    recoveredWork: {
      stashRef: 'stash@{0}',
      stashSha: 'a'.repeat(40),
      stashFiles: ['src/server.js'],
      matchedBy: 'queue-row',
    },
    timestamp: '2026-07-27T00:00:00.000Z',
  });
  assert.equal(result.killedByMonitor, true);
  assert.equal(result.monitorTermination.kind, 'inactivity');
  assert.equal(result.recoveredWork.stashRef, 'stash@{0}');

  const verdict = await computeFinalVerdict({
    result,
    prompt: {
      id: 7,
      project: 'orbit',
      prompt_number: '5865k1',
      content: '[Orbit] PROMPT #5865k1 — monitor settlement',
      expected_outcome: 'commit',
    },
  });
  assert.equal(verdict.status, 'partial');
  assert.equal(verdict.category, 'no_commit');
  assert.match(verdict.summary, /Work recovered, not committed/);
  assert.ok(verdict.reasons.includes('recovered-work-not-committed'));

  const resultDir = mkdtempSync(join(tmpdir(), 'orbit-monitor-result-5865k1-'));
  try {
    const resultPath = join(resultDir, 'run.result.json');
    writeFileSync(resultPath, JSON.stringify(result), 'utf8');
    const integrated = await computeFinalizeRunVerdict(7, resultPath, {
      row: {
        id: 7,
        prompt_number: '5865k1',
        content: '[Orbit] PROMPT #5865k1 — monitor settlement',
        expected_outcome: 'commit',
      },
      projectRoot: process.cwd(),
      slug: 'orbit',
    });
    assert.equal(integrated.verdict.status, 'partial');
    assert.ok(integrated.verdict.reasons.includes('recovered-work-not-committed'));
  } finally {
    rmSync(resultDir, { recursive: true, force: true });
  }
});

test('monitor evidence precedence is shipped report plus commit, then partial evidence, then failure', async () => {
  const prompt = {
    id: 7,
    number: '5865',
    project: 'orbit',
    prompt_number: '5865',
    content: '[Orbit] PROMPT #5865 — monitor settlement',
    started_at: '2026-07-27T00:00:00.000Z',
    projectPath: tmpdir(),
    expected_outcome: 'commit',
    expectsCommit: true,
  };
  const ownedCommit = {
    hash: 'b'.repeat(40),
    message: '[Orbit] PROMPT #5865 — monitor settlement',
    committedAt: '2026-07-27T00:01:00.000Z',
    files: ['src/server.js'],
  };
  const shippedReport = [
    '<completion_report>',
    'STATUS: Shipped',
    'SUMMARY: Monitor-safe work completed.',
    'FILES: src/server.js',
    `COMMIT: ${ownedCommit.hash}`,
    'NOTES: Verified.',
    '</completion_report>',
  ].join('\n');

  const shipped = await computeFinalVerdict({
    prompt,
    isCommitReachable: () => true,
    result: {
      exitCode: 143,
      signal: 'SIGTERM',
      killedByMonitor: true,
      expectsCommit: true,
      commits: [ownedCommit],
      completionReport: shippedReport,
    },
  });
  assert.equal(shipped.status, 'completed');
  assert.ok(shipped.reasons.includes('monitor-termination-completion-evidence'));

  const commitOnly = await computeFinalVerdict({
    prompt,
    isCommitReachable: () => true,
    result: {
      exitCode: 143,
      signal: 'SIGTERM',
      killedByMonitor: true,
      expectsCommit: true,
      commits: [ownedCommit],
    },
  });
  assert.equal(commitOnly.status, 'partial');

  const reportOnly = await computeFinalVerdict({
    prompt,
    isCommitReachable: () => true,
    result: {
      exitCode: 143,
      signal: 'SIGTERM',
      killedByMonitor: true,
      expectsCommit: true,
      commits: [],
      completionReport: shippedReport,
    },
  });
  assert.equal(reportOnly.status, 'partial');
  assert.notEqual(reportOnly.status, 'completed');

  const noEvidence = await computeFinalVerdict({
    prompt,
    isCommitReachable: () => true,
    result: {
      exitCode: 124,
      signal: null,
      killedByMonitor: true,
      expectsCommit: true,
      commits: [],
    },
  });
  assert.equal(noEvidence.status, 'failed');
});

test('monitor side effects wait for canonical settlement and run at most once', () => {
  const state = fixture();
  const request = planLiveMonitorTermination({
    ...state,
    kind: 'quota',
    reason: 'quota reached',
  }).request;
  assert.deepEqual(
    planLiveMonitorPostSettlement({ row: state.row, request }),
    { action: 'wait', reason: 'canonical-settlement-pending' },
  );
  const settled = planLiveMonitorPostSettlement({
    row: { ...state.row, status: 'failed', owner_pid: null, owner_session_id: null },
    request,
  });
  assert.equal(settled.action, 'settle');
  assert.equal(settled.quotaFallback, true);
  assert.equal(settled.surfaceRecoveredWork, true);
  request.postSettlementDone = true;
  assert.equal(
    planLiveMonitorPostSettlement({
      row: { ...state.row, status: 'failed' },
      request,
    }).action,
    'duplicate',
  );
});

test('server latches monitor evidence before kill and keeps monitor paths writer-free', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const helperStart = source.indexOf('function _requestLiveMonitorTermination(');
  const helperEnd = source.indexOf('async function _settleLiveMonitorTerminationAfterCanonicalExit', helperStart);
  assert.ok(helperStart >= 0 && helperEnd > helperStart);
  const helper = source.slice(helperStart, helperEnd);
  assert.ok(
    helper.indexOf('entry._liveMonitorTermination = request')
      < helper.indexOf('executeLatchedLiveMonitorTermination({'),
  );
  assert.doesNotMatch(
    helper,
    /queueUpdateStatus|writeTerminalFailureCompletionEntry|releaseLock|unregisterActivePid|_dropOrphanedAutostashForSlug|_markAgentCliProcessReaped|broadcastDeployEvent/,
  );

  for (const [containingSource, anchor] of [
    [spawnSource, 'Per-session max-time cap'],
    [spawnSource, '10-minute no-output dead session detection'],
    [spawnSource, 'Cost tracking: extract token usage'],
    [source, 'Phase 1.6: Universal observed-liveness watchdog'],
    [source, 'Phase 1.7: activity-based inactivity plus a human runtime-review checkpoint'],
  ]) {
    const start = containingSource.indexOf(anchor);
    assert.ok(start >= 0, anchor);
    const block = containingSource.slice(start, start + 9000);
    assert.doesNotMatch(block, /_deadSessionHandled\s*=\s*true/, anchor);
  }
  assert.match(
    source,
    /matchLiveMonitorTerminationAtExit\(\{[\s\S]{0,300}entry:\s*_spawnedEntry,[\s\S]{0,100}activeEntry:\s*_exitEntry/,
  );
  assert.match(
    source,
    /if\s*\(!_liveMonitorTerminationSettlement\.ok\s*&&\s*!_isKilledExit\)/,
  );
  assert.match(
    source,
    /requireFailedStatus:\s*true,[\s\S]{0,150}requiredLaunchAttemptId:\s*request\.launchAttemptId/,
  );
  assert.match(spawnSource, /'close' did not fire 2s after 'exit'[\s\S]{0,500}handleProcessExit\(_processExitContext, code, signal\)/);
});
