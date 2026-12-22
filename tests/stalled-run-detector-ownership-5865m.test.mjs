import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  classifyDifferentAttemptShippedEvidence,
  classifySavedReportProcessLiveness,
  classifyStalledRunLiveness,
  planStalledRunDetectorOwnership,
  planStalledRunSettlementCleanup,
  savedReportResolutionLivenessGuard,
  sameStalledRunDetectorOwnership,
} from '../src/stalled-run-detector-ownership.js';

function fixture() {
  const child = { pid: 4242 };
  const entry = {
    queueRowId: 91,
    project: 'orbit',
    sessionId: 'orbit--q91',
    launchAttemptId: 'attempt-2',
    pid: 4242,
    startTime: 20_000,
    exitCode: null,
    _child: child,
  };
  const row = {
    id: 91,
    project: 'orbit',
    status: 'running',
    verdict: null,
    cancelled_by_user: 0,
    owner_pid: 4242,
    owner_session_id: 'orbit--q91',
    launch_attempt_id: 'attempt-2',
    state_entered_at: 20_100,
    metadata: JSON.stringify({ launchAcceptedAt: new Date(20_100).toISOString() }),
  };
  const processRow = {
    id: 17,
    queue_row_id: 91,
    project: 'orbit',
    session_id: 'orbit--q91',
    pid: 4242,
    os_start_identity: '4242:current',
    started_at_ms: 20_000,
    exited_at: null,
    exit_code: null,
    exit_signal: null,
  };
  return { row, entry, activeEntry: entry, child, processRows: [processRow], processRow, sessionId: 'orbit--q91' };
}

function plan(value, patch = {}) {
  return planStalledRunDetectorOwnership({ ...value, ...patch });
}

test('exact current launch, entry, child, owner, and one process registry row are accepted', () => {
  const value = fixture();
  const result = plan(value);
  assert.equal(result.ok, true);
  assert.deepEqual(result.request, {
    queueRowId: 91,
    project: 'orbit',
    sessionId: 'orbit--q91',
    launchAttemptId: 'attempt-2',
    ownerPid: 4242,
    processRowId: 17,
    processStartedAtMs: 20_000,
    osStartIdentity: '4242:current',
    preTerminalStatus: 'running',
  });
});

test('awaiting-input ownership is opt-in and preserves the exact pre-terminal status', () => {
  const value = fixture();
  value.row.status = 'awaiting_input';
  assert.equal(plan(value).reason, 'row-not-running');

  const awaiting = plan(value, { expectedStatus: 'awaiting_input' });
  assert.equal(awaiting.ok, true);
  assert.equal(awaiting.request.preTerminalStatus, 'awaiting_input');

  value.row.status = 'running';
  assert.equal(
    plan(value, { expectedStatus: 'awaiting_input' }).reason,
    'row-status-mismatch',
  );
  assert.equal(
    plan(value, { expectedStatus: 'queued' }).reason,
    'unsupported-pre-terminal-status',
  );
});

test('every durable and in-memory owner mismatch fails closed', () => {
  const mutations = [
    value => { value.row.status = 'finalizing'; },
    value => { value.row.verdict = 'failed'; },
    value => { value.row.cancelled_by_user = 1; },
    value => { value.row.owner_pid = 4243; },
    value => { value.row.owner_session_id = 'other'; },
    value => { value.row.launch_attempt_id = null; },
    value => { value.activeEntry = { ...value.entry }; },
    value => { value.entry.queueRowId = 92; },
    value => { value.entry.project = 'other'; },
    value => { value.entry.sessionId = 'other'; },
    value => { value.entry.launchAttemptId = 'attempt-1'; },
    value => { value.entry.pid = 4243; },
    value => { value.processRow.queue_row_id = 92; },
    value => { value.processRow.project = 'other'; },
    value => { value.processRow.session_id = 'other'; },
    value => { value.processRow.pid = 4243; },
    value => { value.processRow.os_start_identity = null; },
  ];
  for (const mutate of mutations) {
    const value = fixture();
    mutate(value);
    assert.equal(plan(value).ok, false);
  }
});

// #7227 — the PTY/job wrapper's own live pid (`entry._child.pid`) is no
// longer part of the identity fence: it is a different OS process from the
// broker-granted owner (`entry.pid` / `row.owner_pid`) by design once a job
// wrapper is involved, and requiring them to match made death unprovable for
// the life of a row whenever the wrapper outlived the granted owner.
test('a diverging wrapper pid no longer blocks the exact identity match', () => {
  const value = fixture();
  value.child.pid = 99_999;
  const result = plan(value);
  assert.equal(result.ok, true);
  assert.equal(result.request.ownerPid, 4242);
});

test('terminal owners permit exact death proof but remain marked as settlement precedence', () => {
  for (const field of [
    '_operatorCancellationRequest',
    '_liveMonitorTermination',
    '_provenDeadAwaitingInput',
    '_normalExitCoordinatorStarted',
    '_completionSignalFired',
    '_ptyDetectorCloseRequested',
  ]) {
    const value = fixture();
    value.entry[field] = {};
    assert.equal(plan(value).ok, true, field);
    assert.equal(plan(value).terminalOwnerPrecedence, true, field);
  }
  const completionClose = fixture();
  completionClose.child._ptyCompletionReportRequestedClose = () => true;
  assert.equal(plan(completionClose).ok, true);
  assert.equal(plan(completionClose).terminalOwnerPrecedence, true);
  assert.equal(plan(fixture(), { cleanupStarted: true }).reason, 'cleanup-owner-precedence');
  assert.equal(plan(fixture(), { ptyClosed: true }).reason, 'cleanup-owner-precedence');
});

test('stale earlier-attempt and ambiguous registry rows are unknown', () => {
  const stale = fixture();
  stale.processRow.started_at_ms = 100_000;
  assert.equal(plan(stale).reason, 'process-registry-unbound');

  const ambiguous = fixture();
  ambiguous.processRows.push({ ...ambiguous.processRow, id: 18 });
  assert.equal(plan(ambiguous).reason, 'process-registry-ambiguous');
});

test('replacement after awaits is detected by exact object and request comparison', () => {
  const value = fixture();
  const before = plan(value);
  assert.equal(sameStalledRunDetectorOwnership(before, plan(value)), true);
  assert.equal(sameStalledRunDetectorOwnership(before, plan(value, { activeEntry: { ...value.entry } })), false);
  value.row.launch_attempt_id = 'attempt-3';
  assert.equal(sameStalledRunDetectorOwnership(before, plan(value)), false);
});

test('typed liveness accepts only durable exit or definitive exact-process proof', () => {
  const ownership = plan(fixture());
  assert.equal(classifyStalledRunLiveness({ ownership, processComparison: { verdict: 'alive', signal: 'pid-identity' } }).verdict, 'alive');
  assert.equal(classifyStalledRunLiveness({ ownership, processComparison: { verdict: 'ended', reason: 'pid-absent' } }).verdict, 'dead');
  assert.equal(classifyStalledRunLiveness({ ownership, processComparison: { verdict: 'unknown', reason: 'timeout' } }).verdict, 'unknown');

  const exited = fixture();
  exited.processRow.exited_at = 'recorded';
  assert.equal(classifyStalledRunLiveness({ ownership: plan(exited), processComparison: null }).reason, 'durable-exit-record');
});

test('saved-report liveness distinguishes alive, confirmed gone, and indeterminate', () => {
  const parked = { id: 91, project: 'orbit', status: 'finalizing_blocked' };
  assert.deepEqual(classifySavedReportProcessLiveness({
    row: parked,
    probeResult: { verdict: 'unknown', reason: 'row-not-running', observedAtMs: 10 },
    activeEntryLive: false,
  }), {
    verdict: 'dead',
    reason: 'row-not-running',
    signal: 'non-running-row-without-live-entry',
    observedAtMs: 10,
  });

  const live = classifySavedReportProcessLiveness({
    row: parked,
    probeResult: { verdict: 'unknown', reason: 'row-not-running', observedAtMs: 11 },
    activeEntryLive: true,
  });
  assert.equal(live.verdict, 'alive');
  assert.equal(live.signal, 'active-entry-child');

  const indeterminate = classifySavedReportProcessLiveness({
    row: { ...parked, status: 'running' },
    probeResult: { verdict: 'unknown', reason: 'process-registry-ambiguous', observedAtMs: 12 },
    activeEntryLive: false,
  });
  assert.deepEqual(indeterminate, {
    verdict: 'unknown', reason: 'process-registry-ambiguous', observedAtMs: 12,
  });

  assert.equal(savedReportResolutionLivenessGuard({ verdict: 'dead', reason: 'row-not-running' }).allowed, true);
  const unknownGuard = savedReportResolutionLivenessGuard(indeterminate);
  assert.equal(unknownGuard.allowed, false);
  assert.match(unknownGuard.error, /cannot prove.*exact process has exited/i);
  const liveGuard = savedReportResolutionLivenessGuard(live);
  assert.equal(liveGuard.allowed, false);
  assert.match(liveGuard.error, /still has a live agent process/i);
});

test('supersession requires a commit durably owned by a different row and launch attempt', () => {
  const value = fixture();
  const commit = 'a'.repeat(40);
  const shippedEvidence = { number: 'attempt-2', evidence: 'projection', commit };
  const currentOwnership = {
    project: 'orbit',
    commit_hash: commit,
    queue_row_id: 91,
    prompt_number: 'attempt-2',
    ownership_source: 'git-verification',
  };
  const currentOwnerRow = { ...value.row };
  assert.equal(classifyDifferentAttemptShippedEvidence({
    row: value.row,
    shippedEvidence,
    commitOwnership: currentOwnership,
    ownerRow: currentOwnerRow,
  }).reason, 'commit-owned-by-current-attempt');

  const otherOwnership = { ...currentOwnership, queue_row_id: 72 };
  const otherOwnerRow = {
    ...value.row,
    id: 72,
    launch_attempt_id: 'attempt-1',
  };
  const different = classifyDifferentAttemptShippedEvidence({
    row: value.row,
    shippedEvidence,
    commitOwnership: otherOwnership,
    ownerRow: otherOwnerRow,
  });
  assert.equal(different.superseded, true);
  assert.equal(different.evidence.ownerQueueRowId, 72);
  assert.equal(different.evidence.ownerLaunchAttemptId, 'attempt-1');

  assert.equal(classifyDifferentAttemptShippedEvidence({
    row: value.row,
    shippedEvidence: { ...shippedEvidence, commit: null },
    commitOwnership: otherOwnership,
    ownerRow: otherOwnerRow,
  }).superseded, false);
});

test('cleanup requires the exact coordinator receipt and terminal history transition', () => {
  const value = fixture();
  const receipt = {
    receiptId: 'stall:91:attempt-2:dead',
    queueRowId: 91,
    project: 'orbit',
    launchAttemptId: 'attempt-2',
    ownerPid: 4242,
    sessionId: 'orbit--q91',
    processRowId: 17,
    processStartedAtMs: 20_000,
    osStartIdentity: '4242:current',
    verdict: 'failed',
    verdictSource: 'stall_sweep',
    eventType: 'terminal',
    writeSeq: 3,
    transitionKey: 'attempt:attempt-2:failed',
  };
  const row = {
    ...value.row,
    status: 'failed',
    verdict: 'failed',
    verdict_source: 'stall_sweep',
    verdict_write_seq: 3,
    terminal_reason: JSON.stringify({
      evidence: {
        settlementReceiptId: receipt.receiptId,
        ownerPid: receipt.ownerPid,
        sessionId: receipt.sessionId,
        processRowId: receipt.processRowId,
      },
    }),
  };
  const history = { write_seq: 3, event_type: 'terminal', transition_key: receipt.transitionKey, new_verdict: 'failed' };
  assert.equal(planStalledRunSettlementCleanup({
    receipt, row, entry: value.entry, expectedEntry: value.entry, history,
  }).ok, true);
  assert.equal(planStalledRunSettlementCleanup({
    receipt, row, entry: value.entry, expectedEntry: value.entry, history, alreadyCleanedReceiptId: receipt.receiptId,
  }).reason, 'cleanup-already-applied');
  assert.equal(planStalledRunSettlementCleanup({
    receipt, row: { ...row, verdict_write_seq: 4 }, entry: value.entry, expectedEntry: value.entry, history,
  }).reason, 'settlement-receipt-mismatch');
  assert.equal(planStalledRunSettlementCleanup({
    receipt, row, entry: { ...value.entry }, expectedEntry: value.entry, history,
  }).reason, 'active-entry-replaced');
  assert.equal(planStalledRunSettlementCleanup({
    receipt, row, entry: value.entry, expectedEntry: value.entry, history: { ...history, transition_key: 'cancelled' },
  }).reason, 'settlement-history-mismatch');
  assert.equal(planStalledRunSettlementCleanup({
    receipt, row: { ...row, verdict_source: 'operator' }, entry: value.entry, expectedEntry: value.entry, history,
  }).reason, 'settlement-receipt-mismatch');
});

test('runtime stalled, result-file, ghost, and smoke paths are detector-only before coordinator settlement', async () => {
  const source = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const finalizerEntries = source.match(/event:\s*'finalizer-enter'/g) || [];
  assert.equal(finalizerEntries.length, 1);
  assert.doesNotMatch(source, /function _supersede\w*StaleShippedRow/);
  assert.match(source, /automaticDetector:\s*true/);
  assert.match(source, /automaticDetector \? \{ persistVerifiedSignal: false \}/);
  assert.match(source, /_settleStalledRunSupersededThroughCoordinator/);
  assert.match(source, /_differentAttemptStaleRunningRowShippedEvidence/);
  assert.match(source, /queueSettleStalledRunEvidenceForExactOwner/);
  assert.match(source, /queueClearStalledRunSettlementOwnershipForExactReceipt/);
  assert.match(source, /_replayStalledRunSettlementCleanup/);
  assert.match(source, /savedReportResolutionLivenessGuard\(processLiveness\)/);
  assert.match(source, /if \(!livenessGuard\.allowed\)/);
  assert.match(source, /const _stalledRunRecoveryInFlight = new Map\(\)/);
  assert.match(source, /_stalledRunRecoveryKey/);
  assert.match(
    source,
    /const existing = _stalledRunRecoveryInFlight\.get\(key\);\s*if \(existing\) return existing;/,
  );
  assert.match(source, /const fetchedCommits = projectRoot/);
  assert.match(source, /_readRunningRowReportEvidenceFromResultFile\(row, savedResultPath\)/);
  assert.equal(
    (source.match(/_releaseStalledRunningRow\(/g) || []).length,
    2,
    'only the shared recovery planner may call the canonical stalled settlement body',
  );
  const evidenceCoordinatorStart = source.indexOf('async function _settleStalledRunEvidenceThroughCoordinator');
  const reportCoordinatorStart = source.indexOf('async function _settleStalledRecoveredReportThroughCoordinator', evidenceCoordinatorStart);
  const evidenceCoordinator = source.slice(evidenceCoordinatorStart, reportCoordinatorStart);
  assert.doesNotMatch(
    evidenceCoordinator,
    /queueBeginCompletionFinalization|queueRecordCompletionReconciliationEvaluation|_persistTerminalReason/,
  );

  const resultReaderStart = source.indexOf('async function _readRunningRowReportEvidenceFromResultFile');
  const resultReaderEnd = source.indexOf('async function _finalizeRunningRowFromCompletionReport', resultReaderStart);
  const resultReader = source.slice(resultReaderStart, resultReaderEnd);
  assert.doesNotMatch(resultReader, /UPDATE prompts|queueSetPtyReportSignal|_appendCompletionEntry|releaseLock|broadcastDeployEvent/);

  const smokeStart = source.indexOf("app.post('/api/smoke/recover-dead-process'");
  const smokeEnd = source.indexOf("app.post('/api/smoke/suppress-stalled-exit", smokeStart);
  const smokeRoute = source.slice(smokeStart, smokeEnd);
  assert.match(smokeRoute, /_probeRunningRowLiveness/);
  assert.match(smokeRoute, /_releaseGateLifecycleRuntimeReady/);
  assert.doesNotMatch(smokeRoute, /entry\.(?:pid|exitCode)\s*=/);
  const suppressStart = source.indexOf("app.post('/api/smoke/suppress-stalled-exit");
  const suppressEnd = source.indexOf("app.post('/api/smoke/proven-dead-awaiting-input", suppressStart);
  const suppressRoute = source.slice(suppressStart, suppressEnd);
  assert.match(suppressRoute, /await _hydrateRegisteredAgentCliProcessIdentity/);
  assert.match(suppressRoute, /exact_process_identity_unavailable/);
  assert.match(suppressRoute, /_readStalledRunDetectorOwnership/);
  assert.match(suppressRoute, /activeEntry !== entry/);
  const hydrationStart = source.indexOf('function _hydrateRegisteredAgentCliProcessIdentity');
  const hydrationEnd = source.indexOf('async function _registerAgentCliProcess', hydrationStart);
  const hydration = source.slice(hydrationStart, hydrationEnd);
  assert.match(hydration, /registeredStartedAtMs/);
  assert.match(hydration, /started_at_ms = \?/);
  const smokeAutoApproveStart = source.indexOf('function _smokeRowAutoApprovalDecision');
  const smokeAutoApproveEnd = source.indexOf('function _smokeMetadataFromRequest', smokeAutoApproveStart);
  const smokeAutoApprove = source.slice(smokeAutoApproveStart, smokeAutoApproveEnd);
  assert.match(smokeAutoApprove, /_smokeRuntimeReady/);
  assert.doesNotMatch(smokeAutoApprove, /_smokeRuntimeIsolationReady/);
  const smokeIsolationStart = source.indexOf('function _smokeRuntimeIsolationReady');
  const smokeIsolationEnd = source.indexOf('function _releaseGateLifecycleRuntimeReady', smokeIsolationStart);
  assert.doesNotMatch(source.slice(smokeIsolationStart, smokeIsolationEnd), /releaseGateRunner/);
  const lifecycleReadyStart = smokeIsolationEnd;
  const lifecycleReadyEnd = source.indexOf('function _smokeRuntimeReady', lifecycleReadyStart);
  assert.match(source.slice(lifecycleReadyStart, lifecycleReadyEnd), /if \(!releaseGateRunner\)/);

  const startupSweepStart = source.indexOf('(async function startupOrphanSweep');
  const startupSweepEnd = source.indexOf('// Failed-ship audit sweep', startupSweepStart);
  const startupOwnershipSweep = source.slice(startupSweepStart, startupSweepEnd);
  assert.match(startupOwnershipSweep, /await _probeRunningRowLiveness/);
  assert.match(startupOwnershipSweep, /await _recoverStalledRunningRow/);
  assert.match(startupOwnershipSweep, /liveness\.verdict !== 'dead'/);
  assert.match(startupOwnershipSweep, /expectedStatus:\s*'awaiting_input'/);
  assert.match(startupOwnershipSweep, /_settleStalledRunEvidenceThroughCoordinator/);
  assert.match(startupOwnershipSweep, /_cleanupStalledRunSettlement/);
  assert.match(startupOwnershipSweep, /AWAITING_INPUT_PROCESS_ENDED/);
  assert.doesNotMatch(
    startupOwnershipSweep,
    /queueUpdateStatus|recoverStalledRunningPrompt|_staleRunningRowShippedEvidence|releaseLock|activeCodeProcesses\.(?:delete|set)|_tombstoneActiveCodeProcess|_scheduleActiveCodeProcessDeletion|broadcastDeployEvent/,
  );
  assert.doesNotMatch(startupOwnershipSweep, /_writeActivePidsFile\(\{\}\)/);
  assert.doesNotMatch(startupOwnershipSweep, /snapshot\?\.(?:ExecutablePath|CommandLine)/);
  assert.match(startupOwnershipSweep, /planStartupPidRegistryReconciliation/);
  assert.match(startupOwnershipSweep, /compareExactRegisteredProcess/);
  assert.match(startupOwnershipSweep, /removeStartupPidRegistryEntryIfExact/);
  assert.doesNotMatch(startupOwnershipSweep, /nextRegistry/);
  assert.doesNotMatch(source, /queueUpdateStatus\([^)]*['"]superseded['"]/);

  const reapStart = source.indexOf('function _markAgentCliProcessReaped');
  const reapEnd = source.indexOf('async function _forceKillPidTree', reapStart);
  const exactReap = source.slice(reapStart, reapEnd);
  assert.match(exactReap, /markExactAgentCliProcessReaped/);
  assert.doesNotMatch(exactReap, /WHERE id = \? OR pid = \?/);
  assert.doesNotMatch(exactReap, /WHERE pid = \?/);

  const monitorPostStart = source.indexOf('async function _settleLiveMonitorTerminationAfterCanonicalExit');
  const monitorPostEnd = source.indexOf('function _scheduleProvenDeadAwaitingInputSettlementRetry', monitorPostStart);
  assert.doesNotMatch(
    source.slice(monitorPostStart, monitorPostEnd),
    /_markAgentCliProcessReaped/,
  );
  const awaitingPostStart = source.indexOf('function _settleProvenDeadAwaitingInputAfterCanonicalExit');
  const awaitingPostEnd = source.indexOf('function isAgentStartupFailure', awaitingPostStart);
  assert.doesNotMatch(
    source.slice(awaitingPostStart, awaitingPostEnd),
    /_markAgentCliProcessReaped/,
  );

  const terminateStart = source.indexOf('async function _terminateExpectedAgentCliProcess');
  const terminateEnd = source.indexOf('function _hasLiveOwnerForPid', terminateStart);
  const exactTerminate = source.slice(terminateStart, terminateEnd);
  // #6475b (40c7fb379, "wire verified process ownership into production")
  // replaced this function's inline requireExactLiveIdentity('initial-check')/
  // ('pre-sigterm') fences and its own post-grace compareExactRegisteredProcess
  // re-check with a single delegation to terminateVerifiedRunnerIdentity, which
  // owns the whole verify → SIGTERM → re-verify → SIGKILL ladder (the fences
  // themselves are pinned by tests/verified-process-ownership.test.js). The
  // invariant #5865m fenced is unchanged: this reaper must never signal a PID it
  // has not proved it owns, and must not fall back to bare liveness. So pin the
  // delegation and the two refusal paths instead of the retired inline calls.
  assert.match(exactTerminate, /await terminateVerifiedRunnerIdentity\(getDb\(\), \{ queueRowId, pid \}/);
  assert.match(exactTerminate, /has no durable queue ownership; signal refused/);
  assert.match(exactTerminate, /if \(!result\.ok\)/);
  assert.match(exactTerminate, /refused by durable ownership authority/);
  assert.match(exactTerminate, /if \(!reaped\) return false/);
  assert.doesNotMatch(exactTerminate, /if \(isProcessAlive\(pid\)\)/);
  // No unfenced kill may survive the delegation: every signal this function can
  // send goes through the authority's killImpl callback.
  assert.doesNotMatch(exactTerminate, /^\s*(?:await\s+)?_forceKillPidTree\(pid\)/m);

  const ghostStart = source.indexOf('// â”€â”€ Phase 2.5: Ghost entry detection');
  const ghostEnd = source.indexOf('// â”€â”€ Phase 2.6: Waiting watchdog', ghostStart);
  const ghostRoute = source.slice(ghostStart, ghostEnd);
  const cleanupStart = source.indexOf('function _cleanupStalledRunSettlement');
  const cleanupEnd = source.indexOf('async function _releaseStalledRunningRow', cleanupStart);
  const confirmedGhost = ghostRoute.slice(ghostRoute.indexOf('if (_ghostN < 2)'));
  assert.doesNotMatch(confirmedGhost, /_ghostProbeCounts\.delete/);
  assert.match(source.slice(cleanupStart, cleanupEnd), /_ghostProbeCounts\.delete/);
});
