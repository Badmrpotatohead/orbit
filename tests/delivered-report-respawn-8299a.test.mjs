import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { git } from './helpers/git.mjs';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(resolve('.orbit/tmp/respawn-8299a-'));
const repo = join(root, 'repo');
mkdirSync(repo);
const origin = join(root, 'origin.git');
git(root, ['init', '--bare', '-b', 'master', origin]);
git(repo, ['init', '-b', 'master']);
git(repo, ['config', 'user.name', 'Orbit Test']);
git(repo, ['config', 'user.email', 'orbit@example.test']);
git(repo, ['config', 'core.hooksPath', join(root, 'no-hooks')]);
writeFileSync(join(repo, 'base.txt'), 'base\n');
git(repo, ['add', '.']); git(repo, ['commit', '-m', 'fixture base']);
git(repo, ['remote', 'add', 'origin', origin]);
git(repo, ['push', '-u', 'origin', 'master']);
const project = { path: repo, gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } };
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, projects: { fixture: project } }));
process.env.ORBIT_CONFIG_DIR = root;
// paths.js captures configuration on import; every production module must be
// loaded after the fixture boundary is established.
const { prepareRunReport, attachRunReport, closeRunReports } = await import('../src/run-report-runtime.js');
const { publishRunReport } = await import('../src/run-report-file.js');
const { createAdoptedProcessExitContext } = await import('../src/adopted-process-exit-context.js');
const { BROKER_EXIT_CONTRACT, brokerOwnsAttempt, settleObservedProcessExit } = await import('../src/broker-exit-delivery.js');
const { resolveDependencySatisfaction, decideDependencyLaunch } = await import('../src/dependency-satisfaction.js');
const { sweepWaitingDependencyRows } = await import('../src/waiting-dependency-sweep.js');
const { completionVerdictForRow } = await import('../src/completion-verdict-authority.js');
const { filterImplementationCommits, isDeclaredReadOnlyAudit } = await import('../src/queue-finalization.js');
const { resolvePublicationContract, projectConfigForPublicationContract } = await import('../src/publication-contract.js');
const { resolvePublicationDestination } = await import('../src/completion-publication-destination.js');
const { beginEvidenceObservation, EVIDENCE_KEYS, FACT_STATUS } = await import('../src/completion-fact-ledger.js');
const { settleCompletionDecisionWithGitEvidence } = await import('../src/completion-decision.js');
const { resolveCommitAttributionLaunchBoundary } = await import('../src/commit-attribution-reverification.js');
const { runGitTaskInWorker } = await import('../src/git-executor.js');
const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
const server = readFileSync('src/server.js', 'utf8').replace(/\r\n/g, '\n');
const read = id => db.prepare('SELECT * FROM prompts WHERE id=?').get(id);
const logs = [];
const app = { post() {} };
const context = vm.createContext({
  app, getDb: () => db, resolvePublicationDestination, resolvePublicationContract, projectConfigForPublicationContract,
  queueBeginEvidenceObservation: beginEvidenceObservation,
  COMPLETION_EVIDENCE_KEYS: EVIDENCE_KEYS, COMPLETION_FACT_STATUS: FACT_STATUS,
  filterImplementationCommits, isDeclaredReadOnlyAudit, runGitTaskInWorker,
  resolveCommitAttributionLaunchBoundary, settleCompletionDecisionWithGitEvidence,
  queuePrepareCanonicalVerdictGitEvidenceRequest: queue.prepareCanonicalVerdictGitEvidenceRequest,
  queueSetVerdict: queue.setVerdict, log: line => logs.push(line),
});
const collectorStart = server.indexOf('  async function _runUnifiedCompletionDecision(');
const collectorEnd = server.indexOf('  // #3411', collectorStart);
vm.runInContext(server.slice(collectorStart, collectorEnd), context);
test.after(() => {
  closeRunReports(); db.close();
  assert.ok(resolve(root).startsWith(resolve('.orbit/tmp') + '\\') || resolve(root).startsWith(resolve('.orbit/tmp') + '/'));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

let sequence = 829900;
function fixture(status = 'Shipped', { published = true } = {}) {
  const id = ++sequence;
  const baselineCommit = git(repo, ['rev-parse', 'HEAD']);
  const file = `task-${id}.txt`;
  writeFileSync(join(repo, file), 'implementation\n');
  git(repo, ['add', file]); git(repo, ['commit', '-m', `[Fixture] Prompt #${id} — implementation`]);
  const commit = git(repo, ['rev-parse', 'HEAD']);
  if (published) git(repo, ['push', 'origin', 'master']);
  const identity = prepareRunReport({ root, queueRowId: id, project: 'fixture', launchAttemptId: `attempt-${id}`, runToken: `token-${id}` });
  const grant = { queueRowId: id, project: 'fixture', launchAttemptId: identity.launchAttemptId,
    runToken: identity.runToken, sessionId: `session-${id}`, pid: id };
  const metadata = { reportDelivery: identity, brokerProcessOwner: {
    processOwner: 'broker', contract: BROKER_EXIT_CONTRACT, grant, brokerSessionId: `broker-${id}`, brokerGeneration: 1,
  } };
  db.prepare(`INSERT INTO prompts (id, project, content, prompt_number, status, started_at, initial_head,
    launch_attempt_id, owner_pid, owner_session_id, metadata, expected_outcome)
    VALUES (?, 'fixture', ?, ?, 'running', '2026-01-01', ?, ?, ?, ?, ?, 'commit')`).run(
    id, `[Fixture] Prompt #${id} — implementation`, String(id), baselineCommit,
    grant.launchAttemptId, grant.pid, grant.sessionId, JSON.stringify(metadata));
  assert.equal(queue.claimPromptCommitOwnership(id, commit, { evidence: {
    ...grant, branch: `run/q${id}`, baselineCommit, commitHash: commit,
  } }).ok, true);
  // Legacy Partial is intentional, and remains Partial even when complete
  // dimensions are subsequently recorded by recovery.
  const report = `<completion_report>\nSTATUS: ${status}\nSUMMARY: Delivered after respawn.\nFILES: ${file}\nCOMMIT: ${commit}\nNOTES: none\nVERIFICATION: none declared\nTOKENS: unknown\n</completion_report>`;
  return { id, identity, grant, commit, report, file };
}

async function collect(id, trigger) {
  return context._runUnifiedCompletionDecision(read(id), project, { trigger, correctionReason: 'remote_reverification' });
}

for (const reportStatus of ['Shipped', 'Partial']) test(`a broker-owned session delivers ${reportStatus} after server respawn and persists its verdict in one lifecycle tick`, async () => {
  const f = fixture(reportStatus);
  assert.equal(brokerOwnsAttempt(read(f.id)), true);
  // Discard all pre-respawn server state: only the row and its delivery
  // contract survive. Hydration installs the production broker exit callback.
  const child = new EventEmitter(); child.stdout = new EventEmitter();
  child._ptyMode = true; child.pid = f.grant.pid;
  child.stdin = { end: () => assert.fail('delivery must not type Ctrl-D or wait for idleness') };
  const entry = { sessionId: f.grant.sessionId, slug: 'fixture', runner: 'codex', pid: f.grant.pid,
    queueRowId: f.id, exitCode: null, _child: child, _verifiedOwnership: f.grant };
  let settlement, closed = 0, terminations = 0;
  const hydration = vm.createContext({
    item: { sessionId: entry.sessionId, slug: 'fixture', queueId: f.id, pid: entry.pid },
    row: read(f.id), activeCodeProcesses: new Map([[entry.sessionId, entry]]),
    brokerSession: { sessionId: `broker-${f.id}`, brokerGeneration: 1, cols: 80, rows: 24,
      proxy: { closeProcessTreeJob: async () => { closed++; return { closed: true }; } } },
    config: { projects: { fixture: project } }, _registerLiveProcessHandle() {},
    createAdoptedProcessExitContext, settleObservedProcessExit,
    _isoGetRunLifecycle: () => null, _isoWorktreeConfigForProject: () => ({}),
    createPromptLogWriter: () => null, promptNumberDisplayFromRow: row => row.prompt_number,
    getDb: () => db, log() {},
    handleProcessExit: async exit => {
      assert.equal(exit.claim.launchAttemptId, f.identity.launchAttemptId);
      const delivered = JSON.parse(read(f.id).metadata).deliveredRunReport;
      queue.setPtyReportSignal(f.id, { report: delivered.report });
      // The actual exit coordinator submits its batch ancestry observation to
      // this same ended-run authority, without requiring a second Git worker.
      assert.equal(git(repo, ['merge-base', '--is-ancestor', f.commit, 'origin/master']), '');
      settlement = queue.beginCompletionFinalization(f.id, {
        processEnded: true, attributedCommit: f.commit, observedVerdict: 'shipped',
        completionEvidence: { publicationConfirmed: true, publishedCommit: f.commit },
        postReportExit: { code: 0, reportStatus: delivered.report.status },
      });
      entry.exitCode = 0;
      return { brokerExitSettled: true };
    },
  });
  const start = server.indexOf('      if (brokerSession) {\n        const entry = activeCodeProcesses.get(item.sessionId);');
  const end = server.indexOf('\n      if (row) attachRunReport', start);
  assert.ok(start > 0 && end > start);
  vm.runInContext(server.slice(start, end), hydration);
  const handle = attachRunReport({ entry, row: read(f.id), getRow: read, mergeMetadata: queue.mergeMetadata,
    terminate: async (owned, _reason, policy) => {
      terminations++; assert.equal(owned, entry); assert.equal(policy, 'report-delivery');
      child.emit('exit', 0); return { ok: true };
    } });
  publishRunReport(f.identity.path, f.report, f.identity);
  assert.equal(handle.check(), true);
  for (let repeat = 0; repeat < 5; repeat++) handle.check();
  await Promise.resolve();
  await child._brokerReleasePromise;
  assert.equal(terminations, 1); assert.equal(closed, 1);
  assert.equal(read(f.id).verdict, reportStatus.toLowerCase(), JSON.stringify(settlement));
  assert.equal(read(f.id).push_confirmed_at, null, 'agent publication has no Orbit push receipt');
  assert.equal(git(repo, ['merge-base', '--is-ancestor', f.commit, 'origin/master']), '');
});

test('reported Partial survives the actual /recheck route and startup recovery with published complete implementation', async () => {
  const f = fixture('Partial');
  queue.setPtyReportSignal(f.id, { status: 'Partial', summary: 'Delivered Partial', commitHash: f.commit });
  db.prepare("UPDATE prompts SET status='evidence_incomplete', verdict='evidence_incomplete', implementation_completeness='complete' WHERE id=?").run(f.id);
  let route;
  Object.assign(context, {
    app: { post: (_path, ...args) => { route = args.at(-1); } },
    requireLocalhostOrToken() {}, config: { projects: { fixture: project } },
    queueGetRowByProjectNumber: () => read(f.id), shouldRecheckTerminalRow: () => true,
    setHeavyOp() {}, updateHeavyOpLabel() {}, clearHeavyOp() {}, join,
    resolveTerminalReasonForRow: async () => ({ state: 'SHIPPED' }),
    _arbitrationCallbacks: () => ({}), _resolvedTerminalVerdictMetadataFor: () => null,
    queueGetTerminalReason: queue.getTerminalReason, isAuditPromptRequiringArtifact: () => false,
    _invalidateActiveCompletionCache() {}, _timelineCache: null, _scheduleProjectionRebuild() {},
    broadcastDeployEvent() {}, queueGetVerdictHistoryForRow: queue.getVerdictHistoryForRow,
    COMPLETION_VERDICT_SOURCES: {}, pillKindForTerminalState: state => state,
  });
  const start = server.indexOf("  app.post('/api/completion/:project/:number/recheck'");
  const end = server.indexOf('\n  const _queueRecoveryActionContext', start);
  vm.runInContext(server.slice(start, end), context);
  let response, httpStatus = 200;
  await route({ params: { project: 'fixture', number: String(f.id) } }, {
    status(value) { httpStatus = value; return this; }, json(value) { response = value; },
  });
  assert.equal(httpStatus, 200, JSON.stringify(response));
  assert.equal(read(f.id).verdict, 'partial');
  assert.notEqual(response.reason.state, 'SHIPPED');
  const recovered = await collect(f.id, 'startup-recovery');
  assert.equal(recovered.decision.verdict, 'partial');
  assert.equal(read(f.id).report_status, 'Partial');
  assert.equal(completionVerdictForRow(read(f.id)).verdict, 'partial');
  queue.applyCanonicalVerdict(f.id, { verdict: 'shipped', source: 'git_commit',
    correctionReason: 'remote_reverification', evidence: { commit: f.commit } });
  assert.equal(read(f.id).verdict, 'partial', 'the shared writer must also reject a direct promotion');
});

test('a dependent of a recovery-settled published row releases without push_confirmed_at; local-only proof cannot release', async () => {
  const f = fixture('Partial');
  queue.setPtyReportSignal(f.id, { status: 'Partial', summary: 'Partial scope', commitHash: f.commit });
  db.prepare("UPDATE prompts SET status='evidence_incomplete', verdict='evidence_incomplete' WHERE id=?").run(f.id);
  await collect(f.id, 'startup-recovery');
  assert.equal(read(f.id).verdict, 'partial');
  assert.equal(read(f.id).push_confirmed_at, null);
  const result = resolveDependencySatisfaction({ dependency: String(f.id), queueRows: [read(f.id)] });
  assert.equal(result.satisfied, true, JSON.stringify(result));
  const predecessor = { id: f.id - 100, project: 'fixture', status: 'superseded', replaced_by_queue_id: f.id };
  assert.equal(resolveDependencySatisfaction({ dependency: String(predecessor.id),
    queueRows: [predecessor, read(f.id)] }).satisfied, true, 'retry lineage must use the same publication proof');
  const stale = read(f.id);
  const staleEvidence = JSON.parse(stale.verdict_evidence);
  staleEvidence.evidence.canonicalVerdict.commitEvidence.hash = 'f'.repeat(40);
  stale.verdict_evidence = JSON.stringify(staleEvidence);
  assert.equal(resolveDependencySatisfaction({ dependency: String(f.id), queueRows: [stale] }).satisfied, false,
    'publication proof for a different commit cannot release this prerequisite');
  const dependent = f.id + 100;
  db.prepare("INSERT INTO prompts (id, project, content, prompt_number, status, pre_approved, depends_on, metadata) VALUES (?, 'fixture', 'dependent', ?, 'waiting', 1, ?, '{}')")
    .run(dependent, String(dependent), String(f.id));
  const swept = sweepWaitingDependencyRows({ db, project: 'fixture',
    resolveApproval: () => ({ approved: true, authority: 'approved' }),
    resolveDependencies: (_entry, options) => ({ ...decideDependencyLaunch([result], options), evaluations: [result], deps: [String(f.id)] }),
    release: entry => { db.prepare("UPDATE prompts SET status='pending' WHERE id=?").run(entry.id); return true; },
    refreshWaiting: () => assert.fail('published ancestry must release'),
    blockFailedDependency: () => assert.fail('Partial must not block published prerequisite'),
    requireApproval: () => assert.fail('already approved'), markStuck: () => assert.fail('not stuck'),
  });
  assert.ok(swept.released.includes(dependent));
  assert.equal(read(dependent).status, 'pending');
  const local = fixture('Shipped', { published: false });
  db.prepare("UPDATE prompts SET status='evidence_incomplete', verdict='evidence_incomplete' WHERE id=?").run(local.id);
  await collect(local.id, 'startup-recovery');
  assert.notEqual(read(local.id).verdict, 'shipped');
  assert.equal(resolveDependencySatisfaction({ dependency: String(local.id), queueRows: [read(local.id)] }).satisfied, false);
});
