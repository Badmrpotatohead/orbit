import { createReportCaptureWindow, DEFAULT_BASE_BYTES } from './report-capture-window.js';
import { NEEDS_INPUT_SENTINEL_RE, findIdleNeedsInputSentinel, isIgnoredNeedsInputQuestion } from './needs-input.js';

// Adoption restores the inputs of the existing process-exit coordinator. It
// does not settle a row: the same handleProcessExit used at launch owns that.
export function createAdoptedProcessExitContext({ row, entry, projectConfig, lifecycle, logWriter, worktreeConfig, clearRunOwner }) {
  const metadata = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
  const isolation = metadata.worktreeRunIsolation;
  const ownership = lifecycle?.ownership || metadata.worktreeRunOwnership || isolation;
  const isolatedWorktree = isolation?.worktreePath || ownership?.worktreePath || null;
  const runner = entry.runner;
  const context = {
    row: { ...row, metadata }, rowMetadata: metadata, child: entry._child,
    claim: { launchAttemptId: row.launch_attempt_id, runToken: entry._verifiedOwnership?.runToken },
    sessionId: entry.sessionId, slug: entry.slug, runner,
    projectConfig, projectRoot: projectConfig.path, promptDesc: entry.promptDesc,
    effectiveModel: entry.resolvedModel, isClaude: runner === 'claude',
    useCodex: runner === 'codex', useAntigravity: runner === 'antigravity',
    _spawnedEntry: entry, _spawnTimeIso: row.started_at,
    _hashBefore: ownership?.baselineCommit || null,
    _isolatedRunWorktree: isolatedWorktree,
    _isolationClaimCtx: ownership ? { ...ownership, worktreeConfig } : null,
    _executionRoot: isolatedWorktree || entry._executionRoot || projectConfig.path,
    _guardRetirement: metadata.worktreeGuardRetirement || null,
    _projPsettings: projectConfig.settings || {}, _rawComplexity: entry._complexity,
    _isCoordinatorPrompt: row.coordinator_answer === 1,
    _coordSubtaskId: null, _exitHandled: false,
    _codexLaunchAccepted: runner === 'codex',
    _agentFirstOutputSeen: false, _assistantText: '', stderrBuf: '', stdoutTail: '',
    _stdoutLineBuf: '', _sentinelDetected: false, _sentinelQuestion: '',
    _reportWindow: createReportCaptureWindow(), SENTINEL_RE: NEEDS_INPUT_SENTINEL_RE,
    _spawnDecisionRecord: metadata.spawnDecision || { spawnMode: 'pty', ptyFallbackReason: null },
    logWriter,
    // Broker PTYs have no server-local Antigravity sandbox to retire.
    _cleanupAgyIsolationAfterExit: async () => {},
    _finalizeIsolatedRunAfterExit: () => { if (isolatedWorktree) clearRunOwner(); },
    extractNeedsInputQuestion: text => String(text || '').trim(),
  };
  context.checkSentinel = text => {
    if (context._sentinelDetected) return;
    const found = findIdleNeedsInputSentinel(text);
    if (!found || isIgnoredNeedsInputQuestion(found.question)) return;
    context._sentinelDetected = true;
    context._sentinelQuestion = found.question || '';
  };
  // Attach before broker replay. The wrapper drains replay and final-screen
  // capture before emitting exit, exactly as it does for spawned sessions.
  context.child.stdout.on('data', chunk => {
    const text = String(chunk);
    context._agentFirstOutputSeen ||= text.length > 0;
    entry._hadOutput ||= text.length > 0;
    context.stdoutTail = (context.stdoutTail + text).slice(-DEFAULT_BASE_BYTES);
    context._reportWindow.append(text);
    if (context._reportWindow.closed) {
      const report = context._reportWindow.value();
      if (report.includes('</completion_report>')) context.child._setCapturedCompletionReport?.(report);
    }
  });
  return context;
}
