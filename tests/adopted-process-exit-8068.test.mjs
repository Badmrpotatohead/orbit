import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { createAdoptedProcessExitContext } from '../src/adopted-process-exit-context.js';
import { settleObservedProcessExit } from '../src/broker-exit-delivery.js';
import { parseCompletionReport } from '../src/completion-log.js';
import { normalizeCompletionReport } from '../src/completion-report-ingestion.js';
import { restoreStashTransactionally } from '../src/stash-restore-engine.js';
import { git, spawnGit } from './helpers/git.mjs';

const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const adoptionStart = server.indexOf('      if (brokerSession) {\n        const entry = activeCodeProcesses.get(item.sessionId);');
const adoptionEnd = server.indexOf('\n      if (row) attachRunReport', adoptionStart);
const exitStart = server.indexOf('  async function handleProcessExit(exitCtx, observedCode, observedSignal)');
const exitEnd = server.indexOf('\n  let _spawnClaudeCodeImplementation', exitStart);

function fixture(id = 1) {
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.pid = 40000 + id; child._ptyMode = true;
  let captured = '';
  child._setCapturedCompletionReport = text => { captured = text; };
  child._ptyScrollback = ({ includeCapturedReport } = {}) => includeCapturedReport ? captured : '';
  const ownership = { runToken: `run-${id}`, baselineCommit: 'a'.repeat(40), runBranch: `run/test-${id}`, worktreePath: `/fixture/run-${id}` };
  const row = { id, project: 'fixture', status: 'running', prompt_number: String(id), launch_attempt_id: `attempt-${id}`,
    started_at: '2026-10-06T00:00:00Z', content: '[Fixture] Prompt #1 — exit regression',
    metadata: JSON.stringify({ worktreeRunIsolation: ownership, worktreeGuardRetirement: { mode: 'retired' } }) };
  const entry = { sessionId: `session-${id}`, slug: 'fixture', runner: 'codex', pid: child.pid, exitCode: null,
    queueRowId: id, promptDesc: 'exit regression', _child: child, _verifiedOwnership: { runToken: ownership.runToken } };
  const projectConfig = { path: '/fixture/canonical' };
  const worktreeConfig = { isolation: 'required' };
  let cleared = 0;
  const context = createAdoptedProcessExitContext({ row, entry, projectConfig, worktreeConfig,
    lifecycle: { ownership }, clearRunOwner: () => cleared++ });
  return { child, row, entry, context, ownership, projectConfig, worktreeConfig, cleared: () => cleared };
}

test('adoption restores the exact attempt, original baseline and worktree for normal integration', () => {
  const f = fixture();
  assert.equal(f.context.claim.launchAttemptId, f.row.launch_attempt_id);
  assert.equal(f.context.claim.runToken, f.ownership.runToken);
  assert.equal(f.context._hashBefore, f.ownership.baselineCommit);
  assert.equal(f.context._executionRoot, f.ownership.worktreePath);
  assert.equal(f.context._isolatedRunWorktree, f.ownership.worktreePath);
  assert.equal(f.context.projectRoot, f.projectConfig.path);
  assert.equal(f.context._isolationClaimCtx.worktreeConfig, f.worktreeConfig);
  assert.equal(f.context._spawnTimeIso, f.row.started_at);
  f.context._finalizeIsolatedRunAfterExit(); assert.equal(f.cleared(), 1);
});

test('replayed report survives output larger than both the normal tail and PTY scrollback', () => {
  const f = fixture();
  const report = `<completion_report>\nSTATUS: Shipped\nIMPLEMENTATION: complete\nMISSING_SCOPE: none\nVERIFICATION_STATUS: verified\nSUMMARY: adopted report\nFILES: src/example.js\nCOMMIT: ${'b'.repeat(40)}\nNOTES: none\nVERIFICATION: none declared\nTOKENS: unknown\n</completion_report>`;
  for (const chunk of [report.slice(0, 15), report.slice(15), 'trailing repaint\n'.repeat(30000)]) f.child.stdout.emit('data', chunk);
  assert.equal(f.context._reportWindow.closed, true);
  const parsed = parseCompletionReport(f.child._ptyScrollback({ includeCapturedReport: true }));
  assert.equal(parsed.partial, false, JSON.stringify(parsed));
  assert.equal(normalizeCompletionReport(parsed).commit, 'b'.repeat(40));
  assert.ok(f.context.stdoutTail.length <= 8192);
  assert.equal(f.entry._hadOutput, true);
});

test('broker exit enters the spawned coordinator with intact PID and closes the job only after settlement', async () => {
  assert.ok(adoptionStart > 0 && adoptionEnd > adoptionStart);
  const f = fixture(); const calls = []; let resolveFinalization;
  const finalization = new Promise(resolve => { resolveFinalization = resolve; });
  const sandbox = {
    item: { sessionId: f.entry.sessionId, slug: f.entry.slug, queueId: f.row.id, pid: f.entry.pid },
    row: f.row, brokerSession: { sessionId: 'broker-session', cols: 80, rows: 24, processTree: { runKey: 'job-1' },
      proxy: { closeProcessTreeJob: async reason => calls.push({ key: 'job-1', reason }) } },
    settleObservedProcessExit,
    activeCodeProcesses: new Map([[f.entry.sessionId, f.entry]]), config: { projects: { fixture: f.projectConfig } },
    _registerLiveProcessHandle: () => {}, createAdoptedProcessExitContext,
    _isoGetRunLifecycle: () => ({ ownership: f.ownership }), _isoWorktreeConfigForProject: () => f.worktreeConfig,
    _isoClearRunOwnerProcess: () => {}, getDb: () => ({}), createPromptLogWriter: () => null,
    promptNumberDisplayFromRow: row => row.prompt_number, log: () => {},
    handleProcessExit: async (context, code, signal) => {
      calls.push({ context, code, signal });
      assert.equal(context._spawnedEntry.pid, f.child.pid);
      assert.equal(context._spawnedEntry.exitCode, null, 'only the shared coordinator records exit');
      await finalization;
    },
    getProcessTreeAuthority: () => ({ close: async (key, reason) => calls.push({ key, reason }) }),
  };
  vm.runInNewContext(server.slice(adoptionStart, adoptionEnd), sandbox);
  // Use the actual callback from server hydration, including a null-code signal.
  const callback = f.child.listeners('exit')[0];
  const pending = callback(null, 'SIGTERM');
  await Promise.resolve();
  assert.equal(calls.length, 1); assert.equal(calls[0].signal, 'SIGTERM');
  assert.equal(calls[0].context.claim.launchAttemptId, f.row.launch_attempt_id);
  f.entry._child = null;
  resolveFinalization(); await pending;
  assert.deepEqual(calls[1], { key: 'job-1', reason: 'run-end-observed-close' });
  assert.doesNotMatch(server.slice(adoptionStart, adoptionEnd), /_recoverStalledRunningRow|_probeRunningRowLiveness|_markAgentCliProcessExited/);
});

function exitHarness(f) {
  const logs = []; const integrated = []; const reports = []; const phases = [];
  const timer = { phase: async (name, fn) => { phases.push(name); return fn(); }, phaseSync: (_name, fn) => fn(), finish() {} };
  const sandbox = {
    console, Date, setTimeout, clearTimeout, clearInterval, process, JSON, Buffer,
    log: text => logs.push(text), config: { settings: {} }, activeCodeProcesses: new Map([[f.entry.sessionId, f.entry]]),
    queueGetById: () => f.row, getDb: () => ({ prepare: () => ({ get: () => ({}) }) }),
    queueMergeMetadata() {},
    queueBeginCompletionFinalization: (_id, options) => assert.fail(`shared finalizer threw: ${options.error}\n${logs.join('\n')}`), queueIsTerminalStatus: () => false,
    _recordFinalizationTrace: event => logs.push(event.detail), observeJobLifecycleEvent() {},
    _plannedIdlePtyTeardowns: new Set(), isPlannedIdleTeardownExit: () => false,
    createSettlementTimer: () => timer, nullSettlementTimer: () => timer,
    matchOperatorCancellationSettlement: () => ({ ok: false }), matchLiveMonitorTerminationAtExit: () => ({ ok: false }),
    matchProvenDeadAwaitingInputAtExit: () => ({ ok: false }),
    resolveAuthoritativeExitObservation: ({ wrapperExitCode, wrapperSignal }) => ({ code: wrapperExitCode, signal: wrapperSignal,
      layer: 'broker', reason: 'exit', observations: { wrapper: { code: wrapperExitCode, signal: wrapperSignal }, agentMarker: {} } }),
    buildRunProcessExitDiagnostic: () => ({}), readBrokerTerminationObservation: () => null,
    recordRunProcessExitDiagnostic() {}, processExitDiagnosticSummary: () => 'fixture',
    releaseVerifiedRunnerProcess() {}, _markAgentCliProcessExited() {}, _deleteApiUsagePendingSession() {},
    _ioGovernor: null, runMarkedPromptVerification: async () => [], acquirePromptFinalizationLock: () => ({ release() {} }),
    _isoIntegrateRun: async args => { integrated.push(args); return { state: 'integrated', result: {
      implementationCommit: 'b'.repeat(40), integrationCommit: 'b'.repeat(40) } }; },
    _isoCleanupRunWorktree: async () => ({ ok: true }), _isoWorktreeConfigForProject: () => f.worktreeConfig,
    _emitIsolationTelemetry() {}, _isoRecordTelemetry: () => ({}), _scheduleFleetEpisodeForRow() {}, isProcessAlive: () => false,
    promptNumberDisplayFromRow: row => row.prompt_number, promptNumberFromRow: row => row.prompt_number,
    resolveFinalizationProjectRoot: () => ({ ok: true }), getLatestGitCommit: async () => ({ hash: 'b'.repeat(40) }),
    _attributePromptCommitFromRunWindow: async () => ({ attributed: { hash: 'b'.repeat(40) }, commits: [] }),
    detectClaudeFailure: () => null, readFileSync: () => { throw new Error('fixture has no manifest'); }, join: (...parts) => parts.join('/'),
    detectsUnansweredQuestion: () => false, finalNonEmptyLine: text => text.trim().split('\n').at(-1), isDirectQuestionLine: () => false,
    checkRunReportOnExit() {}, resolveCodexRunAnchorFromRow: () => ({ ok: false }),
    recoverStructuredReport: async ({ logTailText }) => normalizeCompletionReport(parseCompletionReport(logTailText)),
    acceptPtyScrollbackCompletionReport: async () => ({ ok: true }),
    _extractRawCompletionReportBlock: text => text, normalizeCompletionReportStatus: status => status.toLowerCase() === 'shipped' ? 'completed' : status.toLowerCase(),
    parseCompletionReport, _persistCompletionReportTokens() {}, normalizeCompletionReport,
    _runResultNeedsInputFromRow: () => ({ pending: false }), isAuditPromptRequiringArtifact: () => false,
    _ensureTerminalReportRecovery: async ({ ptyReport }) => { reports.push(ptyReport); return { allowTerminalWriter: true, kind: 'valid-report' }; },
    readQueueRowForFinalization: () => f.row, PROMPT_FINAL_STATUSES: new Set(),
    completeProcessExitPostprocessing: async ctx => { reports.push(ctx._ptyReport); },
    releaseLock() {}, releaseFileLocksByQueueRow: () => ({ released: 0 }),
  };
  vm.createContext(sandbox);
  vm.runInContext(`${server.slice(exitStart, exitEnd)}\nthis.handle = handleProcessExit;`, sandbox);
  return { handle: sandbox.handle, logs, integrated, reports, phases };
}

test('three adopted attempts reach normal integration and PTY report ingestion, with duplicate exits suppressed', async () => {
  for (const id of [1, 2, 3]) {
    const f = fixture(id); const harness = exitHarness(f);
    f.child.stdout.emit('data', `<completion_report>\nSTATUS: Shipped\nIMPLEMENTATION: complete\nMISSING_SCOPE: none\nVERIFICATION_STATUS: verified\nSUMMARY: adopted row ${id}\nFILES: src/example.js\nCOMMIT: ${'b'.repeat(40)}\nNOTES: none\nVERIFICATION: none declared\nTOKENS: unknown\n</completion_report>`);
    await harness.handle(f.context, 0, null);
    assert.equal(harness.integrated.length, 1, harness.logs.join('\n'));
    assert.equal(harness.integrated[0].queueRowId, id);
    assert.equal(harness.integrated[0].projectRoot, f.projectConfig.path);
    assert.equal(harness.reports.length, 2, harness.logs.join('\n'));
    assert.equal(harness.reports[0].commit, 'b'.repeat(40));
    assert.equal(harness.reports[1].summary, `adopted row ${id}`);
    assert.ok(harness.logs.some(line => line.includes('finalizer=normal-exit reason=agent-process-exit')));
    assert.equal(f.entry.pid, null);
    await harness.handle(f.context, 0, null);
    assert.equal(harness.integrated.length, 1);
    assert.equal(harness.reports.length, 2);
  }
});

test('a report delivered before restart reaches the normal coordinator without a fresh PTY report', async () => {
  const f = fixture(); const harness = exitHarness(f);
  const report = normalizeCompletionReport({ STATUS: 'Shipped', SUMMARY: 'delivered before restart', COMMIT: 'b'.repeat(40) });
  f.row.metadata = JSON.stringify({ ...JSON.parse(f.row.metadata), deliveredRunReport: {
    launchAttemptId: f.row.launch_attempt_id, report, text: 'durable delivery',
  } });
  await harness.handle(f.context, 0, null);
  assert.equal(harness.integrated.length, 1);
  assert.equal(harness.reports[0].summary, 'delivered before restart');
  assert.equal(harness.reports[1].commit, 'b'.repeat(40));
});

test('adoption does not manufacture a missing report or accept an earlier attempt delivery', async () => {
  const f = fixture(); const harness = exitHarness(f);
  f.row.metadata = JSON.stringify({ ...JSON.parse(f.row.metadata), deliveredRunReport: {
    launchAttemptId: 'previous-attempt', report: { status: 'shipped', summary: 'stale report' },
  } });
  await harness.handle(f.context, 0, null);
  assert.equal(harness.integrated.length, 1);
  assert.equal(harness.reports[0], null);
  assert.equal(harness.reports[1], null);
});

test('normal exit stash restoration completes tracked and nested untracked writes before dropping the stash', async t => {
  const scratchRoot = resolve('.orbit/tmp');
  const repo = await mkdtemp(join(scratchRoot, 'adopted-stash-8068-'));
  t.after(async () => {
    assert.ok(resolve(repo).startsWith(`${scratchRoot}\\`) || resolve(repo).startsWith(`${scratchRoot}/`));
    await rm(repo, { recursive: true, force: true });
  });
  git(repo, ['init', '-q']); git(repo, ['config', 'user.name', 'Orbit Test']); git(repo, ['config', 'user.email', 'orbit@example.test']);
  git(repo, ['config', 'core.autocrlf', 'false']); git(repo, ['config', 'core.eol', 'lf']);
  await writeFile(join(repo, 'tracked.txt'), 'base\n');
  git(repo, ['add', 'tracked.txt']); git(repo, ['commit', '-qm', 'base']);
  await writeFile(join(repo, 'tracked.txt'), 'restored tracked\n');
  await mkdir(join(repo, 'nested')); await writeFile(join(repo, 'nested', 'untracked.txt'), 'restored untracked\n');
  git(repo, ['stash', 'push', '-u', '-m', 'exit restoration']);
  const outcome = await restoreStashTransactionally({ projectPath: repo, runGit: args => spawnGit(repo, args) });
  assert.equal(outcome.success, true, JSON.stringify(outcome));
  assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'restored tracked\n');
  assert.equal(readFileSync(join(repo, 'nested', 'untracked.txt'), 'utf8'), 'restored untracked\n');
  assert.equal(git(repo, ['stash', 'list']), '');
});
