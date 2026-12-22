import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const serverSource = readFileSync(resolve('src/server.js'), 'utf8');
const reportedCommitVerificationSource = readFileSync(resolve('src/reported-commit-verification.js'), 'utf8');

function functionBody(name) {
  const markerRe = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`, 'm');
  const marker = markerRe.exec(serverSource);
  assert.ok(marker, `expected to find function ${name}`);
  let parenDepth = 0;
  let open = -1;
  for (let i = serverSource.indexOf('(', marker.index); i < serverSource.length; i += 1) {
    const ch = serverSource[i];
    if (ch === '(') parenDepth += 1;
    if (ch === ')') parenDepth -= 1;
    if (parenDepth === 0) {
      open = serverSource.indexOf('{', i);
      break;
    }
  }
  assert.notEqual(open, -1, `expected function ${name} to have a body`);
  let depth = 0;
  for (let i = open; i < serverSource.length; i += 1) {
    const ch = serverSource[i];
    if (ch === '{') depth += 1;
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return serverSource.slice(open, i + 1);
    }
  }
  assert.fail(`unterminated function body for ${name}`);
}

test('completion-log targeted reconcile is admitted through a governor, never raw', () => {
  // #8579 deleted completion-note enrichment (the note_enrichment AI job), and
  // with it _drainEnrichmentQueue and its coalesce key. It must not return.
  assert.doesNotMatch(serverSource, /function _drainEnrichmentQueue\(|COMPLETION_LOG_ENRICHMENT_LABEL/);

  // #6991 moved the targeted post-integration write off the IO Governor and onto the
  // background repository-maintenance governor, which paces repository work at one
  // task globally with a 500ms gap. The invariant this test exists for is unchanged:
  // the write is admitted through a governor under its own label and coalesce key,
  // never fired straight from the debounce timer. Pin the admission, not the queue.
  const targeted = functionBody('scheduleTargetedCompletionLogReconcile');
  assert.match(targeted, /enqueueBackgroundRepositoryMaintenance\(coalesceKey,/);
  assert.match(targeted, /taskType:\s*COMPLETION_LOG_TARGETED_RECONCILE_LABEL/);
  assert.match(targeted, /_completionLogTargetedReconcileCoalesceKey\(slug,\s*queueRowId\)/);
});

test('log-only shipped heal remains governed but recurring reconciliation cannot enqueue it', () => {
  const scheduler = functionBody('_scheduleLogOnlyShippedHealFromProjection');
  assert.match(scheduler, /_ioGovernor\.run\(app\._completionLogLogOnlyHealLabel/);
  assert.match(scheduler, /app\._completionLogLogOnlyHealCoalesceKey\(slug\)/);
  assert.match(scheduler, /_reconcileLogOnlyShippedFromProjection\(reason,\s*\{\s*slug\s*\}\)/);
  assert.match(scheduler, /maxRuntimeMs:\s*2\s*\*\s*60\s*\*\s*1000/);

  const stuckPartials = functionBody('_reconcileStuckPartialsFromProjection');
  assert.doesNotMatch(stuckPartials, /_scheduleLogOnlyShippedHealFromProjection\s*\(/);
  assert.doesNotMatch(stuckPartials, /_ioGovernor\.run|COMPLETION_LOG_LOG_ONLY_HEAL_LABEL/);
  assert.doesNotMatch(stuckPartials, /await\s+_reconcileLogOnlyShippedFromProjection/);
  assert.match(stuckPartials, /status = 'failed' AND commit_verified_hash IS NOT NULL/);
  // #7130 (de70dd3b6) routed the promotion through the canonical settlement writer:
  // the stuck-partials pass now settles via queueBeginCompletionFinalization(r.id, …)
  // and still stamps the row with markRowReconciled, so a verified-commit failure is
  // still promoted and the row is still not rescanned. Only the writer's name moved.
  assert.match(stuckPartials, /queueBeginCompletionFinalization\(r\.id, \{[\s\S]*markRowReconciled\(r\.id\)/);
});

test('explicit log-only shipped scan stays governed and observe-only', () => {
  const reconcileBody = functionBody('_reconcileLogOnlyShippedFromProjection');
  const schedulerBody = functionBody('_scheduleLogOnlyShippedHealFromProjection');
  assert.match(schedulerBody, /_ioGovernor\.run\(app\._completionLogLogOnlyHealLabel/);
  assert.match(schedulerBody, /coalesceKey/);
  assert.match(reconcileBody, /void publishState;\s*void status;/);
  assert.doesNotMatch(reconcileBody, /updateCompletionLogEntry\s*\(/);
  assert.doesNotMatch(reconcileBody, /_broadcastDeploy\s*\(/);
});

test('finalization directly verifies a reported prompt commit before deciding failure', () => {
  const verifier = functionBody('_verifyReportedCommitDirectlyForPrompt');
  assert.match(verifier, /verifyReportedCommitDirectly\(\{/);
  assert.match(verifier, /sameCommitHash:\s*_sameCommitHash/);
  assert.match(verifier, /isReachableFromHead:\s*_commitReachableFromHeadAsync/);
  assert.match(verifier, /queueSetPtyCommitVerifiedSignal\(queueRowId/);
  assert.match(reportedCommitVerificationSource, /sameCommitHash\?\.\(commit\.hash, reportedHash\)/);
  assert.match(reportedCommitVerificationSource, /isReachableFromHead\?\.\(projectRoot, commit\.hash\)/);
  assert.match(reportedCommitVerificationSource, /promptCommitMessageRegex\?\.\(promptNumber\)/);
  assert.match(reportedCommitVerificationSource, /files\.length === 0/);
  assert.match(reportedCommitVerificationSource, /files\.every\(isCompletionLogOnlyFilePath\)/);

  const finalizer = functionBody('_finalizeQueueStatusThroughGitVerdict');
  assert.match(finalizer, /await _verifyReportedCommitDirectlyForPrompt\(/);
  assert.match(finalizer, /rawCommits = \[\.\.\.rawCommits, _reportedVerification\.commit\]/);
});

test('terminal completion-log writers remain outside IO Governor admission', () => {
  // #7607 deleted _appendCoordinatorChildCompletionEntry together with the
  // unreachable Markdown export inside _appendCompletionEntry: it appended into
  // COMPLETION_LOG.archive.md inside the registered checkout, and its only
  // caller was that export. A writer that no longer exists cannot be admitted,
  // and it must not come back.
  assert.doesNotMatch(
    serverSource,
    /function _appendCoordinatorChildCompletionEntry\(/,
    'the retired coordinator-child completion writer must not return',
  );
  for (const name of ['_appendCompletionEntry']) {
    const body = functionBody(name);
    assert.doesNotMatch(body, /_ioGovernor\.run|completionLog\.enrichment|completionLog\.targetedReconcile|completionLog\.logOnlyHeal/);
  }
  assert.doesNotMatch(
    serverSource,
    /function writeTerminalFailureCompletionEntry\(/,
    'the retired direct terminal-failure writer must not return',
  );
});

test('completion-log repair coalescing keys include project and row identity', () => {
  const targetedKey = functionBody('_completionLogTargetedReconcileCoalesceKey');
  assert.match(targetedKey, /slug/);
  assert.match(targetedKey, /queueRowId/);
  assert.match(targetedKey, /COMPLETION_LOG_TARGETED_RECONCILE_LABEL/);

  const logOnlyHealKey = functionBody('_completionLogLogOnlyHealCoalesceKey');
  assert.match(logOnlyHealKey, /slug/);
  assert.match(logOnlyHealKey, /COMPLETION_LOG_LOG_ONLY_HEAL_LABEL/);
  assert.match(serverSource, /app\._completionLogLogOnlyHealCoalesceKey\s*=\s*_completionLogLogOnlyHealCoalesceKey/);
  assert.match(serverSource, /app\._completionLogLogOnlyHealLabel\s*=\s*COMPLETION_LOG_LOG_ONLY_HEAL_LABEL/);
  assert.match(serverSource, /app\._promptNumberFromRow\s*=\s*promptNumberFromRow/);
});

test('projection cache rendering path is not routed through log-only heal governance', () => {
  for (const name of [
    '_rebuildProjectionCache',
    '_scheduleProjectionRebuild',
    '_scheduleProjectionRebuildForState',
    '_projectionStatusEntriesCacheOnly',
  ]) {
    const body = functionBody(name);
    assert.doesNotMatch(body, /COMPLETION_LOG_LOG_ONLY_HEAL_LABEL|completionLog\.logOnlyHeal/);
  }
});
