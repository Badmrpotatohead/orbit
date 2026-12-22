import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  matchOperatorCancellationSettlement,
  planLiveOperatorCancellation,
} from '../src/operator-cancellation-ownership.js';

const here = dirname(fileURLToPath(import.meta.url));
const routesSource = readFileSync(join(here, '..', 'src', 'routes', 'queue.js'), 'utf8');
const serverSource = readFileSync(join(here, '..', 'src', 'server.js'), 'utf8');

function fixture() {
  const entry = {
    slug: 'orbit',
    queueRowId: 5865,
    sessionId: 'orbit--q5865',
    launchAttemptId: 'attempt-2',
    pid: 4242,
    exitCode: null,
  };
  const row = {
    id: 5865,
    project: 'orbit',
    status: 'cancelled',
    owner_session_id: 'orbit--q5865',
    launch_attempt_id: 'attempt-2',
  };
  return { entry, row };
}

test('exact live cancellation request retains identity and requests one kill', () => {
  const { entry, row } = fixture();
  const first = planLiveOperatorCancellation({
    row,
    entry,
    activeEntry: entry,
    sessionId: entry.sessionId,
    kind: 'cancel',
    message: 'Cancelled by user.',
    archiveRowOnExit: true,
  });
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.deepEqual(first.request, {
    kind: 'cancel',
    message: 'Cancelled by user.',
    queueRowId: 5865,
    project: 'orbit',
    sessionId: 'orbit--q5865',
    launchAttemptId: 'attempt-2',
    originalPid: 4242,
    killRequested: true,
    archiveRowOnExit: true,
  });

  entry._operatorCancellationRequest = first.request;
  const duplicate = planLiveOperatorCancellation({
    row,
    entry,
    activeEntry: entry,
    sessionId: entry.sessionId,
    kind: 'cancel',
    message: 'Cancelled by user.',
    archiveRowOnExit: true,
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.request, first.request);
});

test('replacement entry and launch-attempt mismatches fail closed', () => {
  const { entry, row } = fixture();
  assert.deepEqual(
    planLiveOperatorCancellation({
      row,
      entry,
      activeEntry: { ...entry },
      sessionId: entry.sessionId,
    }),
    { ok: false, reason: 'active-entry-mismatch' },
  );
  assert.deepEqual(
    planLiveOperatorCancellation({
      row: { ...row, launch_attempt_id: 'attempt-3' },
      entry,
      activeEntry: entry,
      sessionId: entry.sessionId,
    }),
    { ok: false, reason: 'launch-attempt-mismatch' },
  );
  assert.deepEqual(
    planLiveOperatorCancellation({
      row: { ...row, launch_attempt_id: null },
      entry,
      activeEntry: entry,
      sessionId: entry.sessionId,
    }),
    { ok: false, reason: 'launch-attempt-mismatch' },
  );
});

test('ordinary cancellation archives only after the exact exit settlement', () => {
  const { entry, row } = fixture();
  entry._operatorCancellationRequest = planLiveOperatorCancellation({
    row,
    entry,
    activeEntry: entry,
    sessionId: entry.sessionId,
    archiveRowOnExit: true,
  }).request;

  const match = matchOperatorCancellationSettlement({
    row,
    entry,
    activeEntry: entry,
    sessionId: entry.sessionId,
    launchAttemptId: 'attempt-2',
    exitedPid: 4242,
  });
  assert.equal(match.ok, true);
  assert.equal(match.archiveRowOnExit, true);

  const replacement = { ...entry };
  assert.deepEqual(
    matchOperatorCancellationSettlement({
      row,
      entry,
      activeEntry: replacement,
      sessionId: entry.sessionId,
      launchAttemptId: 'attempt-2',
      exitedPid: 4242,
    }),
    { ok: false, reason: 'no-current-request' },
  );
  assert.deepEqual(
    matchOperatorCancellationSettlement({
      row,
      entry,
      activeEntry: entry,
      sessionId: entry.sessionId,
      launchAttemptId: 'attempt-2',
      exitedPid: 4343,
    }),
    { ok: false, reason: 'entry-mismatch' },
  );
  assert.deepEqual(
    matchOperatorCancellationSettlement({
      row,
      entry,
      activeEntry: entry,
      sessionId: entry.sessionId,
      launchAttemptId: null,
      exitedPid: 4242,
    }),
    { ok: false, reason: 'launch-attempt-mismatch' },
  );
});

test('force-cancel and an already absent row never request deferred archival', () => {
  const { entry, row } = fixture();
  entry._operatorCancellationRequest = planLiveOperatorCancellation({
    row,
    entry,
    activeEntry: entry,
    sessionId: entry.sessionId,
    kind: 'force-cancel',
    archiveRowOnExit: false,
  }).request;

  const retained = matchOperatorCancellationSettlement({
    row,
    entry,
    activeEntry: entry,
    sessionId: entry.sessionId,
    launchAttemptId: 'attempt-2',
    exitedPid: 4242,
  });
  assert.equal(retained.ok, true);
  assert.equal(retained.archiveRowOnExit, false);

  const missing = matchOperatorCancellationSettlement({
    row: null,
    entry,
    activeEntry: entry,
    sessionId: entry.sessionId,
    launchAttemptId: 'attempt-2',
    exitedPid: 4242,
  });
  assert.equal(missing.ok, true);
  assert.equal(missing.rowMissing, true);
  assert.equal(missing.archiveRowOnExit, false);
});

test('queue routes no longer depend on the classification-fallback finalizer', () => {
  assert.doesNotMatch(routesSource, /writeTerminalFailureCompletionEntry/);
  const cancelStart = routesSource.indexOf("app.post('/queue/:project/:id/cancel'");
  const cancelEnd = routesSource.indexOf("app.post('/queue/:project/:id/unqueue'", cancelStart);
  const cancelBody = routesSource.slice(cancelStart, cancelEnd);
  assert.doesNotMatch(cancelBody, /proc\.(?:pid|exitCode)\s*=/);
  assert.doesNotMatch(cancelBody, /activeCodeProcesses\.delete/);
  assert.match(cancelBody, /settling:\s*liveCancel\.retained/);
  assert.match(cancelBody, /!liveCancel\.retained/);
  assert.match(cancelBody, /queueArchivePrompt\(Number\(id\)\)/);
  assert.doesNotMatch(cancelBody, /queueDeletePrompt/);
});

test('API auth uses the existing common API finalization path without an early writer', () => {
  // #8579 — the server-side Apollo fallback copy of this seam is deleted; the
  // API executor in the spawn module owns the one remaining seam.
  const spawnSource = readFileSync(join(here, '..', 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  const authStart = spawnSource.indexOf('const _isAuthErr =');
  const commonStart = spawnSource.indexOf("if (_apiStatus === 'succeeded')", authStart);
  assert.notEqual(authStart, -1);
  assert.notEqual(commonStart, -1);
  const authSeam = spawnSource.slice(authStart, commonStart);
  assert.match(authSeam, /exitCode:\s*1/);
  assert.match(authSeam, /agentSummary:\s*authSummary/);
  assert.doesNotMatch(authSeam, /writeTerminalFailureCompletionEntry|queueUpdateStatus|return;/);
});

test('normal exit owns deferred cancel cleanup and route plumbing is removed', () => {
  const exitStart = serverSource.indexOf('async function handleProcessExit(exitCtx, observedCode, observedSignal)');
  const detection = serverSource.indexOf(
    'exitCtx._operatorCancellationObservedAtExit = matchOperatorCancellationSettlement({',
    exitStart,
  );
  const codexRetryBranch = serverSource.indexOf(
    'if (!exitCtx._operatorCancellationObservedAtExit',
    exitStart,
  );
  const settlement = serverSource.indexOf(
    'const _operatorCancelSettlement = matchOperatorCancellationSettlement({',
    codexRetryBranch,
  );
  assert.notEqual(exitStart, -1);
  assert.ok(detection > exitStart);
  assert.ok(codexRetryBranch > detection);
  assert.ok(settlement > codexRetryBranch);
  assert.match(
    serverSource.slice(exitStart, detection),
    /const _exitedAgentPid = exitCtx\.child\?\.pid \|\| _exitEntry\?\.pid \|\| null;/,
  );
  assert.match(serverSource, /exitedPid:\s*_exitedAgentPid/);
  assert.match(
    serverSource,
    /!exitCtx\._operatorCancellationObservedAtExit\s*&&\s*!_liveMonitorTerminationSettlement\.ok\s*&&\s*!_provenDeadAwaitingInputSettlement\.ok\s*&&\s*exitCtx\.useCodex/,
  );
  // #8579 — the post-close Apollo auth fallback (and its cancellation guard) is
  // gone; a cancelled run returns at its settlement above any auth-hold branch.
  assert.doesNotMatch(serverSource, /_claudeAuthFallbackPending|_handleAuthFallbackAfterClose/);
  assert.match(serverSource, /queueArchivePrompt\(_operatorCancelRow\.id\)/);
  assert.match(serverSource, /operator cancellation settled on process exit/);
  const mountStart = serverSource.indexOf('mountQueueRoutes({');
  const mountEnd = serverSource.indexOf('\n  });', mountStart);
  assert.notEqual(mountStart, -1);
  assert.doesNotMatch(serverSource.slice(mountStart, mountEnd), /writeTerminalFailureCompletionEntry/);
});
