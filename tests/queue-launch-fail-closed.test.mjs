import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
const spawnSource = readFileSync(join(process.cwd(), 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');

function extractFunctionSource(name) {
  const functionFileSource = name === '_spawnClaudeCodeImpl' || name === 'registerSpawnedProcess'
    ? spawnSource
    : server;
  const marker = `function ${name}`;
  const start = functionFileSource.indexOf(marker);
  assert.notEqual(start, -1, `${name} must exist`);
  const paramsStart = functionFileSource.indexOf('(', start);
  let parenDepth = 0;
  let bodyStart = -1;
  for (let i = paramsStart; i < functionFileSource.length; i++) {
    const ch = functionFileSource[i];
    if (ch === '(') parenDepth++;
    if (ch === ')') parenDepth--;
    if (parenDepth === 0) {
      bodyStart = functionFileSource.indexOf('{', i);
      break;
    }
  }
  assert.notEqual(bodyStart, -1, `${name} body must exist`);
  let depth = 0;
  for (let i = bodyStart; i < functionFileSource.length; i++) {
    const ch = functionFileSource[i];
    if (ch === '{') depth++;
    if (ch === '}') depth--;
    if (depth === 0) return functionFileSource.slice(start, i + 1);
  }
  throw new Error(`could not extract ${name}`);
}

test('spawn wrapper catches synthetic post-claim throws and marks launch failed', () => {
  const spawnWrapper = extractFunctionSource('_spawnClaudeCodeGuarded');
  assert.match(spawnWrapper, /catch \(err\) \{/);
  assert.match(spawnWrapper, /_failUnregisteredLaunchClaim\(claim, `Spawn crashed before process registration: \$\{msg\}`/);
  assert.doesNotMatch(spawnWrapper, /if \(!isFatalSpawnSetupError\(err\)\) throw err;/);
});

test('same-row launch contenders coalesce before asynchronous pre-claim recovery', () => {
  const spawnWrapper = extractFunctionSource('_spawnClaudeCodeGuarded');
  assert.match(spawnWrapper, /peekNextClaimableQueueRow\(slug\)/);
  assert.match(spawnWrapper, /_queueLaunchClaimsByRowId\.has\(targetRowKey\)/);
  assert.match(spawnWrapper, /reason: 'launch_already_in_flight'/);
  assert.ok(
    spawnWrapper.indexOf('_queueLaunchClaimsByRowId.has(targetRowKey)')
      < spawnWrapper.indexOf('const claim = {}'),
    'same-row admission must happen before a contender can enter the guarded launch body',
  );
  assert.match(spawnWrapper, /_spawnClaudeCodeImpl\(slug, source, resolvedTargetRowId, claim\)/);
});

test('post-claim successful returns fail closed when no process was registered', () => {
  const spawnWrapper = extractFunctionSource('_spawnClaudeCodeGuarded');
  assert.match(spawnWrapper, /const result = await _spawnClaudeCodeImpl\(slug, source, resolvedTargetRowId, claim\);/);
  assert.match(spawnWrapper, /await _failUnregisteredLaunchClaim\(claim, 'launch exited before process registration'\);/);

  const failHelper = extractFunctionSource('_failUnregisteredLaunchClaim');
  assert.match(server, /async function _failUnregisteredLaunchClaim/);
  assert.match(failHelper, /POST_CLAIM_NON_TERMINAL_STATUSES\.has/);
  assert.match(failHelper, /await _retireUnregisteredIsolationOwnership\(claim, r\)/);
  assert.match(failHelper, /queueRecordLaunchAttemptFailure\(claim\.rowId, msg, \{/);
  assert.ok(
    failHelper.indexOf('await _retireUnregisteredIsolationOwnership(claim, r)')
      < failHelper.indexOf('queueRecordLaunchAttemptFailure(claim.rowId, msg, {'),
    'isolation ownership must retire before the row becomes retryable',
  );
  assert.match(failHelper, /launchAttemptId: claim\.launchAttemptId \|\| r\.launch_attempt_id \|\| null/);
  assert.match(failHelper, /claim\.released = true;/);
});

test('intentional pre-spawn deferrals release the claim instead of failing closed', () => {
  const failHelper = extractFunctionSource('_failUnregisteredLaunchClaim');
  assert.match(failHelper, /claim\.released/);

  const impl = extractFunctionSource('_spawnClaudeCodeImpl');
  assert.match(impl, /const releasePreSpawnClaimToPending = \(reason, eventPayload = null\) => \{/);
  assert.match(impl, /queueReleaseLaunchClaim\(row\.id, String\(reason \|\| 'pre-spawn retry'\), \{[\s\S]{0,240}status: 'pending'/);
  assert.match(impl, /const _blastRadiusHoldReason = _parallelHoldReason\(_blastRadiusOverlapDecision\);/);
  assert.match(impl, /queueSetPreLaunchHold\(row\.id, _blastRadiusHoldReason, _blastRadiusOverlapReason/);
  assert.match(impl, /claim\.released = true;/);
  assert.match(impl, /reserveAntigravityRunClaim\(\{/);
  assert.match(impl, /releasePreSpawnClaimToPending\(reason\);/);
  assert.doesNotMatch(impl, /_runningAntigravityForSlug/);
  assert.match(impl, /releasePreSpawnClaimToPending\(retryReason, \{/);
  assert.match(impl, /if \(_prePullResult\?\.blocked\) \{/);
  assert.match(impl, /claim\.released = true;\s*releaseLock\(sessionId\);\s*return;/);
  assert.doesNotMatch(impl, /queueUpdateStatus\(row\.id, 'pending'\);/);
  assert.doesNotMatch(impl, /UPDATE prompts SET status = 'pending', started_at = NULL WHERE id = \?/);
});

test('session lock contention writes a terminal launch failure reason', () => {
  const impl = extractFunctionSource('_spawnClaudeCodeImpl');
  assert.match(impl, /const reason = `session lock held: \$\{holder\}`;/);
  assert.match(impl, /failLaunchSetup\(reason, reason\);/);
  assert.match(impl, /claim\.rowId = row\.id;/);
});

test('codex PTY silent clean exit records structured launch failure', () => {
  const impl = extractFunctionSource('_spawnClaudeCodeImpl');
  const exitHandler = extractFunctionSource('handleProcessExit');
  const lifecycleSource = `${impl}\n${exitHandler}`;
  assert.match(exitHandler, /if \(code === 0 && !signal && !exitCtx\._agentFirstOutputSeen && !exitCtx\._codexPtyFirstTurnDetected && !_codexAnchoredSessionFound\) \{/);
  assert.match(lifecycleSource, /const _codexLaunchNotAcceptedCopy = 'Launch failed — Orbit started Codex in the terminal but did not detect an accepted first turn\. No work ran, and it is safe to retry\.'/);
  assert.match(exitHandler, /reason: 'codex-pty-clean-exit-without-first-turn-or-anchor'/);
  assert.match(exitHandler, /codexCliVersion: exitCtx\._codexPtySpawnTrace\.codexCliVersion \|\| null/);
  assert.match(exitHandler, /resolvedCodexBinaryPath: exitCtx\._codexPtySpawnTrace\.resolvedCodexBinaryPath \|\| null/);
  assert.match(exitHandler, /effectiveArgv: Array\.isArray\(exitCtx\._codexPtySpawnTrace\.effectiveArgv\)/);
  assert.match(exitHandler, /ptyMode: !!exitCtx\._codexPtySpawnTrace\.ptyMode/);
  assert.match(exitHandler, /headless: !!exitCtx\._codexPtySpawnTrace\.headless/);
  assert.match(exitHandler, /cwd: exitCtx\._codexPtySpawnTrace\.cwd \|\| null/);
  assert.match(exitHandler, /projectSlug: slug/);
  assert.match(exitHandler, /queueRowId: row\.id/);
  assert.match(exitHandler, /promptBytes: exitCtx\._codexPtySpawnTrace\.promptBytes \|\| null/);
  assert.match(exitHandler, /promptHash: exitCtx\._codexPtySpawnTrace\.promptHash \|\| null/);
  assert.match(exitHandler, /liveCodexSessions: _codexLiveSessions\.count/);
  assert.match(exitHandler, /sameProjectCodexAttached: _codexLiveSessions\.sameProjectAttached/);
  assert.match(exitHandler, /anotherCodexSessionAttachedToSameProject: _codexLiveSessions\.sameProjectAttached/);
  assert.match(exitHandler, /markerExitCode: _codexPtyMarkerExit/);
  assert.match(exitHandler, /sessionJsonlResolution: _codexSessionJsonlResolution/);
  assert.match(exitHandler, /stdinClosedBeforeFirstOutput: exitCtx\._agentStdinClosedBeforeFirstOutput/);
  assert.match(exitHandler, /firstScreenTail: _codexPtyFirstScreen \|\| null/);
  assert.match(exitHandler, /stderrTail: _codexPtyStderrForLog/);
  assert.match(exitHandler, /codexCliVersion=\$\{exitCtx\._codexPtyLaunchFailure\.codexCliVersion \|\| 'unknown'\}/);
  assert.match(exitHandler, /liveCodexSessions=\$\{exitCtx\._codexPtyLaunchFailure\.liveCodexSessions \?\? 'unknown'\}/);
  assert.match(exitHandler, /sameProjectCodexAttached=\$\{exitCtx\._codexPtyLaunchFailure\.sameProjectCodexAttached \? 'true' : 'false'\}/);
  assert.match(exitHandler, /queueMarkLaunchNotAccepted\(row\.id, _launchMsg, \{/);
  assert.match(exitHandler, /state: 'LAUNCH_NOT_ACCEPTED'/);
  assert.match(exitHandler, /failureClass: 'LAUNCH_NOT_ACCEPTED'/);
  assert.match(exitHandler, /retryable: true/);
  assert.match(exitHandler, /if \(_retryEligible && _attemptAfterThisBail <= CODEX_PTY_CLEAN_BAIL_MAX_RETRIES\)/);
  assert.match(exitHandler, /_launchEntry\._launchFailureHandled = true/);
  assert.match(exitHandler, /_postExitFailure = 'codex-launch-not-accepted';/);
  assert.match(exitHandler, /const _verificationEligible = !_postExitFailure/);
  assert.match(exitHandler, /launchAccepted: exitCtx\._codexLaunchAccepted \|\| !exitCtx\._codexPtyLaunchFailure/);
  assert.doesNotMatch(exitHandler, /_codexPtyLaunchFailure[\s\S]{0,250}effectiveFinalStatus = 'completed'/);
});

test('codex PTY activity accepts a live startup before its first-turn marker', () => {
  const impl = extractFunctionSource('_spawnClaudeCodeImpl');
  assert.match(impl, /const _tryAcceptCodexPtyLaunch = \(why = 'unknown'\) => \{/);
  assert.match(impl, /if \(!_agentFirstOutputSeen\) return false;/);
  assert.match(impl, /entry\._launchAcceptedBy = 'pty-output-activity';/);
  assert.match(impl, /_tryAcceptCodexPtyLaunch\('pty-output-activity'\);/);
  assert.match(impl, /if \(!sessionJsonl\.ok \|\| sessionJsonl\.source !== 'anchor'\) \{/);
  assert.match(impl, /queueMarkLaunchRunning\(row\.id, \{[\s\S]{0,240}pid: child\.pid,[\s\S]{0,240}cwd: _agentSpawnCwd \|\| _codexRunCwd \|\| _executionRoot,[\s\S]{0,240}initialHead: _hashBefore \|\| null,/);
  assert.match(impl, /await registerSpawnedProcess\(\{/);
  assert.match(extractFunctionSource('registerSpawnedProcess'), /const markedRegisteredRunning = markLaunchRunning\(queueRowId, \{/);
});

test('codex PTY unanchored acceptance has a bounded, retryable circuit-breaker', () => {
  const impl = extractFunctionSource('_spawnClaudeCodeImpl');
  const acceptStart = impl.indexOf("const _tryAcceptCodexPtyLaunch = (why = 'unknown') => {");
  const resolverCall = impl.indexOf('_resolveCodexSessionJsonlForRun({', acceptStart);
  assert.notEqual(acceptStart, -1, 'Codex PTY acceptance helper must exist');
  assert.notEqual(resolverCall, -1, 'Codex PTY acceptance must resolve its anchored JSONL');
  assert.match(impl.slice(acceptStart, resolverCall), /if \(_codexLaunchAnchorAbandoned\) return false;/, 'abandoned launches must short-circuit before the filesystem scan');
  assert.match(impl, /ORBIT_CODEX_ANCHOR_MAX_ATTEMPTS/);
  assert.match(impl, /ORBIT_CODEX_ANCHOR_TIMEOUT_MS/);
  assert.match(impl, /let _codexLaunchAnchorAttempts = 0;/);
  assert.match(impl, /_codexLaunchAnchorAttempts \+= 1;/);
  assert.match(impl, /_codexLaunchAnchorAbandoned = true;/);
  assert.match(impl, /setImmediate\(\(\) => _abandonCodexPtyLaunchAcceptance\(\{ why, elapsedMs, sessionJsonl \}\)\);/);
  assert.match(impl, /killProcessTree\(child\?\.pid, child, `codex launch anchor acceptance abandoned:/);
  assert.match(impl, /releaseLock\(sessionId\);/);
  assert.match(impl, /queueMarkLaunchNotAccepted\(row\.id, _codexLaunchNotAcceptedCopy, \{/);
  assert.match(impl, /state: 'LAUNCH_NOT_ACCEPTED'/);
  assert.match(impl, /retryable: true/);
});

test('codex session matching rejects latest-session fallback without anchor', () => {
  const resolver = extractFunctionSource('_resolveCodexSessionJsonlForRun');
  assert.match(resolver, /latest-session fallback rejected without expected anchor/);
  assert.doesNotMatch(resolver, /if \(latest\.ok\) return latest;/);
});

test('queued spawn payload over byte ceiling fails before spawn, refuses on attempt 1, and records composition metadata', () => {
  const impl = extractFunctionSource('_spawnClaudeCodeImpl');
  assert.match(impl, /const _agentPromptComposition = \{\};/);
  assert.match(impl, /compositionMetadata: _agentPromptComposition/);
  assert.match(impl, /rowMetadata\.agentPromptComposition = _agentPromptComposition;/);
  assert.match(impl, /Queued spawn payload too large: \$\{_agentSpawnPayloadBytes\} bytes exceeds \$\{_agentSpawnPayloadCeiling\} byte ceiling/);
  // #7189 — this is deterministic (same prompt, same injected context every
  // attempt), so it must refuse on the first detection rather than spend the
  // automatic retry budget (Cadenze #292b/q11646 parked after three attempts).
  assert.match(impl, /failLaunchSetup\(_oversizeReason, _oversizeReason, \{ maxAttempts: 1 \}\)/);
  assert.match(impl, /releaseLock\(sessionId\);/);
  assert.match(impl, /return;/);
});
