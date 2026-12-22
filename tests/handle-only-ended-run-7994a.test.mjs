import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import { git } from './helpers/git.mjs';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/handle-only-7994a-'));
const repo = join(root, 'repo'); mkdirSync(repo);
const g = args => git(repo, ['-c', 'core.hooksPath=', ...args], { MEMTRACE_PRECOMMIT: 'off' });
g(['init', '-b', 'master']); g(['config', 'user.name', 'Fixture']); g(['config', 'user.email', 'fixture@example.invalid']);
writeFileSync(join(repo, 'base.txt'), 'base'); g(['add', 'base.txt']); g(['commit', '-m', 'base']);
const baseline = g(['rev-parse', 'HEAD']);
const origin = join(root, 'origin.git'); g(['init', '--bare', origin]); g(['remote', 'add', 'origin', origin]);
const project = { path: repo, gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } };
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, projects: { fixture: project } }));
process.env.ORBIT_CONFIG_DIR = root;
const { prepareVerifiedRunnerLaunch, inspectVerifiedRunnerProcess, commitVerifiedRunnerProcess, releaseVerifiedRunnerProcess } = await import('../src/verified-process-runtime.js');
const { mintProcessOwnershipGrant, attachProcessStartIdentity, terminateVerifiedOrbitProcess } = await import('../src/verified-process-ownership.js');
const { requestRuntimeReview, decideRuntimeReview } = await import('../src/runtime-review.js');
const { registerLiveProcessHandle, unregisterLiveProcessHandle, compareExactRegisteredProcess } = await import('../src/process-identity-authority.js');
const { planStalledRunDetectorOwnership, classifyStalledRunLiveness, sameStalledRunDetectorOwnership } = await import('../src/stalled-run-detector-ownership.js');
const { planStartupRunningRowAdoption, reconcileStartupPidRegistry, markExactAgentCliProcessReaped } = await import('../src/startup-pid-registry-reconciliation.js');
const { prepareRunReport } = await import('../src/run-report-runtime.js');
const { publishRunReport } = await import('../src/run-report-file.js');
const { readDeliveredRunReportForRow, deliveredReportOwnershipProof } = await import('../src/run-report-delivery.js');
const { createTerminalReportRecoveryGate } = await import('../src/terminal-report-recovery-gate.js');
const { normalizeCompletionReport, recoverStructuredReport, ingestReportBeforeClassification, hasAgentReportVerdict, agentReportFromRow } = await import('../src/completion-report-ingestion.js');
const { confirmRecoveredReportTerminalWrite } = await import('../src/sweep-terminal-finalization.js');
const { normalizeReportedCommit, isTerminalReportStatus } = await import('../src/pty-two-signal.js');
const { settleCompletionDecisionWithGitEvidence } = await import('../src/completion-decision.js');
const { EVIDENCE_KEYS, FACT_STATUS } = await import('../src/completion-fact-ledger.js');
const { resolvePublicationDestination } = await import('../src/completion-publication-destination.js');
const { resolveCommitAttributionLaunchBoundary } = await import('../src/commit-attribution-reverification.js');
const { inspectAttributedReachableCommit } = await import('../src/mechanical-stall-healer.js');
const { runGitTaskInWorker } = await import('../src/git-executor.js');
const queue = await import('../src/queue.js'); await queue.initQueue(); const db = queue.getDb();
const serverSource = readFileSync('src/server.js', 'utf8');
let nextId = 880000;
function read(id) { return db.prepare('SELECT * FROM prompts WHERE id=?').get(id); }
function owner(id) { return db.prepare('SELECT * FROM runner_process_ownership WHERE queue_row_id=?').get(id); }
function processRows(id) { return db.prepare('SELECT * FROM agent_cli_processes WHERE queue_row_id=?').all(id); }
const gone = () => { const e = new Error('gone'); e.code = 'ESRCH'; throw e; };

async function buildFixture({ status = 'running' } = {}) {
  const id = ++nextId, attempt = `attempt-${id}`, token = `run-${id}`, session = `fixture--q${id}`, pid = id;
  const now = Date.now();
  const prepared = prepareVerifiedRunnerLaunch(db, { queueRowId: id, project: 'fixture', runToken: token,
    launchAttemptId: attempt, sessionId: session, runnerType: 'codex', serverInstanceId: 'boot-a', maxDurationMs: 7200000, now });
  assert.equal(prepared.ok, true);
  const child = new EventEmitter(); child.exitCode = null; child.signalCode = null; child.killed = false;
  registerLiveProcessHandle({ pid, registrationToken: token, child });
  const inspected = await inspectVerifiedRunnerProcess(prepared, { pid, inspectIdentity: () => assert.fail('handle proof must avoid the inspector') });
  assert.equal(inspected.ok, true); assert.equal(inspected.proof.processStartIdentity, null);
  assert.equal(mintProcessOwnershipGrant(db, { queueRowId: id, intentToken: prepared.intentToken, grant: inspected.grant }).ok, true);
  assert.equal(commitVerifiedRunnerProcess(db, prepared, inspected.proof, { authoritativeGrant: inspected.grant,
    stampProcessStartIdentity: false, now, registrationEvidence: { project: 'fixture', sessionId: session, launchAttemptId: attempt } }).ok, true);
  writeFileSync(join(repo, `implementation-${id}.js`), `export const value${id} = true;`);
  g(['add', `implementation-${id}.js`]); g(['commit', '-m', `[Fixture] Prompt #${id} — owned work`]);
  const commit = g(['rev-parse', 'HEAD']); g(['push', 'origin', 'HEAD:master']); g(['fetch', 'origin']);
  const delivery = prepareRunReport({ root: repo, queueRowId: id, launchAttemptId: attempt, project: 'fixture', runToken: token });
  const identity = { project: 'fixture', queueRowId: id, promptNumber: String(id), launchAttemptId: attempt,
    runToken: token, runBranch: 'master', worktreePath: repo, baselineCommit: baseline, canonicalRef: 'refs/heads/master' };
  db.prepare(`INSERT INTO prompts (id,project,content,status,prompt_number,authoritative_prompt_number,
    launch_attempt_id,owner_pid,owner_session_id,started_at,state_entered_at,initial_head,metadata,expected_outcome)
    VALUES (?, 'fixture', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'commit')`).run(id, `[Fixture] Prompt #${id} — owned work`, status,
    String(id), String(id), attempt, pid, session, new Date(now).toISOString(), new Date(now).toISOString(), baseline,
    JSON.stringify({ reportDelivery: delivery, canonicalRunIdentity: identity }));
  db.prepare(`INSERT INTO agent_cli_processes (queue_row_id,session_id,project,runner,pid,started_at_ms)
    VALUES (?, ?, 'fixture', 'codex', ?, ?)`).run(id, session, pid, now);
  const ownershipEvidence = { queueRowId: id, project: 'fixture', branch: 'master', runToken: token, launchAttemptId: attempt, baselineCommit: baseline, commitHash: commit };
  db.prepare(`INSERT INTO prompt_commit_ownership (project,queue_row_id,root_queue_row_id,ownership_source,commit_hash,is_task_commit,evidence_json)
    VALUES ('fixture', ?, ?, 'recorded-post-commit', ?, 1, ?)`).run(id, id, commit, JSON.stringify(ownershipEvidence));
  const report = `<completion_report>\nSTATUS: Shipped\nIMPLEMENTATION: complete\nMISSING_SCOPE: none\nVERIFICATION_STATUS: failed\nSUMMARY: Published implementation; qualification remains failed.\nFILES: implementation-${id}.js\nCOMMIT: ${commit}\nNOTES: Qualification failure retained.\nVERIFICATION: FAIL | qualification | command: qualification; result: failed\n</completion_report>`;
  publishRunReport(delivery.path, report, delivery);
  const plan = () => planStalledRunDetectorOwnership({ row: read(id), processRows: processRows(id), registeredOwner: owner(id) });
  const exit = () => { child.exitCode = 0; child.emit('exit', 0); };
  return { id, attempt, token, session, pid, child, commit, report, delivery, prepared, plan, exit };
}

async function fixture(options) { try { return await buildFixture(options); } catch (error) { throw new Error(error.message, { cause: error }); } }

function recoveryHarness(f, killImpl = gone) {
  let handler, held = false;
  const context = vm.createContext({ console, Date, JSON, String, Number, Array, Promise, resolve,
    app: { post(_path, ...args) { handler = args.at(-1); } }, express: { json: () => () => {} }, requireLocalhostOrToken() {},
    getDb: () => db, queueGetById: read, config: { projects: { fixture: project } }, getLiveProjects: () => ({ fixture: project }),
    activeCodeProcesses: new Map(), _entryExecutionLive: entry => Boolean(entry?.pid),
    readDeliveredRunReportForRow, deliveredReportOwnershipProof, resolvePublicationDestination, inspectAttributedReachableCommit,
    compareExactRegisteredProcess: (pid, identity, options) => compareExactRegisteredProcess(pid, identity, { ...options, killImpl,
      inspectImpl: async () => ({ ok: true, startedAt: 'replacement' }) }),
    acquirePromptFinalizationLock() { if (held) return null; held = true; return { release() { held = false; } }; },
    _terminalReportRecoveryGate: createTerminalReportRecoveryGate(), _recordFinalizationTrace() {}, log() {},
    normalizeCompletionReport, recoverStructuredReport, ingestReportBeforeClassification, hasAgentReportVerdict, agentReportFromRow,
    _commitResolvesInProjectRepo: () => true, normalizeReportedCommit, isTerminalReportStatus,
    promptNumberViaFallbackOrigin: row => row.prompt_number, promptNumberFromRow: row => row.prompt_number,
    _verifyReportedCommitDirectlyForPrompt: async ({ reportedCommit, queueRowId }) => {
      const proof = await inspectAttributedReachableCommit({ db, row: { ...read(queueRowId), commit_verified_hash: reportedCommit },
        projectRoot: repo, canonicalRef: 'refs/remotes/origin/master', reportedCommit,
        runIdentity: deliveredReportOwnershipProof(read(queueRowId), owner(queueRowId), readDeliveredRunReportForRow(read(queueRowId)))?.grant });
      return { ...proof, hash: proof.commit };
    },
    _publishVerifiedAgentFinalization: async () => ({ pushSucceeded: true }),
    _recoveryBlockedCoordinator: { reset() {} },
    _settleAgentReportFromGitAtReportTime: async () => ({ changed: false }),
    _applyAgentReportVerdict(row, decision) { queue.setPtyReportSignal(row.id, { report: decision.report, applyVerdict: false }); return { changed: false, deferred: true }; },
    confirmRecoveredReportTerminalWrite, queueBeginCompletionFinalization: queue.beginCompletionFinalization,
    _appendCompletionEntry: async () => false, scheduleTargetedCompletionLogReconcile() {},
    _scheduleProjectionRebuild() {}, broadcastDeployEvent() {},
    _settleVerifiedDeadOwnerRows: async () => ({ settled: [] }),
    _verifyProcessIdentity() {}, _completeRecoveredEndedRun() {},
    COMPLETION_EVIDENCE_KEYS: EVIDENCE_KEYS, COMPLETION_FACT_STATUS: FACT_STATUS,
    runGitTaskInWorker, resolveCommitAttributionLaunchBoundary,
    settleCompletionDecisionWithGitEvidence, queuePrepareCanonicalVerdictGitEvidenceRequest: queue.prepareCanonicalVerdictGitEvidenceRequest,
    queueSetVerdict: queue.setVerdict,
    releaseVerifiedRunnerProcess, markExactAgentCliProcessReaped,
  });
  return { context, get handler() { return handler; } };
}
const ledger = await import('../src/completion-fact-ledger.js');
function installHarness(f, killImpl = gone) {
  const h = recoveryHarness(f, killImpl); h.context.queueBeginEvidenceObservation = ledger.beginEvidenceObservation;
  const extract = (start, end) => serverSource.slice(serverSource.indexOf(start), serverSource.indexOf(end, serverSource.indexOf(start)));
  vm.runInContext(extract('  async function _ensureTerminalReportRecovery(', '  async function _finalizeRecoveredReportThroughCoordinator('), h.context);
  vm.runInContext(extract('  async function _finalizeRecoveredReportThroughCoordinator(', '  function _statusFromCompletionReport('), h.context);
  vm.runInContext(extract('  function _statusFromCompletionReport(', '  // A COMPLETE completion_report'), h.context);
  vm.runInContext(extract('  async function _runUnifiedCompletionDecision(', '  // #3411'), h.context);
  vm.runInContext(extract("  app.post('/api/queue/:id/reverify-settle'", '  // #7610'), h.context);
  return h;
}
async function request(h, id) {
  let payload, code = 200;
  await h.handler({ params: { id: String(id) } }, { status(value) { code = value; return this; }, json(value) { payload = value; return value; } });
  return { code, payload };
}

test('accepted handle-only registration, lazy stamping and runtime decisions share one checkpoint', async () => {
  const f = await fixture();
  const review = requestRuntimeReview(db, { grant: f.prepared.ownership });
  assert.equal(review.ok, true); assert.equal(review.state.processStartIdentity, null);
  assert.equal(requestRuntimeReview(db, { grant: f.prepared.ownership }).state.id, review.state.id);
  assert.equal(attachProcessStartIdentity(db, { queueRowId: f.id, pid: f.pid, intentToken: f.prepared.intentToken, processStartIdentity: `${f.pid}:stamped` }).ok, true);
  assert.equal(requestRuntimeReview(db, { grant: f.prepared.ownership }).state.id, review.state.id);
  const decision = decideRuntimeReview(db, { id: review.state.id, expectedRevision: review.state.decisionRevision, action: 'continue',
    operatorId: 'fixture', authenticationResult: 'authenticated', authorizationResult: 'authorized', idempotencyKey: `decision-${f.id}` });
  assert.equal(decision.ok, true); f.exit();
});

test('a lazy stamp preserves a handle-only monitoring mute', async () => {
  const f = await fixture();
  const review = requestRuntimeReview(db, { grant: f.prepared.ownership });
  assert.equal(decideRuntimeReview(db, { id: review.state.id, expectedRevision: review.state.decisionRevision,
    action: 'continue_unmonitored', operatorId: 'fixture', authenticationResult: 'authenticated',
    authorizationResult: 'authorized', idempotencyKey: `mute-${f.id}` }).ok, true);
  assert.equal(attachProcessStartIdentity(db, { queueRowId: f.id, pid: f.pid, intentToken: f.prepared.intentToken,
    processStartIdentity: `${f.pid}:stamped` }).ok, true);
  assert.equal(requestRuntimeReview(db, { grant: f.prepared.ownership }).reason, 'runtime-review-muted'); f.exit();
});

test('dead, live, reused PID, reconnect, ambiguous and replaced ownership remain distinct', async () => {
  const f = await fixture(); const before = f.plan(); assert.equal(before.ok, true);
  const live = await compareExactRegisteredProcess(f.pid, null, { expectedRegistrationToken: f.token, killImpl: gone });
  assert.equal(classifyStalledRunLiveness({ ownership: before, processComparison: live }).verdict, 'alive');
  assert.equal(planStartupRunningRowAdoption({ row: read(f.id), processRows: processRows(f.id), registeredOwner: owner(f.id), processComparison: live }).action, 'adopt');
  unregisterLiveProcessHandle({ pid: f.pid, registrationToken: f.token });
  const reused = await compareExactRegisteredProcess(f.pid, null, { expectedRegistrationToken: f.token, killImpl() {},
    inspectImpl: async () => ({ ok: true, startedAt: 'replacement' }) });
  assert.equal(reused.verdict, 'unknown');
  const dead = await compareExactRegisteredProcess(f.pid, null, { expectedRegistrationToken: f.token, killImpl: gone });
  const windowsDead = await compareExactRegisteredProcess(f.pid, null, { expectedRegistrationToken: f.token,
    killImpl() {}, inspectImpl: async () => ({ ok: false, reason: 'not-found' }) });
  assert.equal(windowsDead.verdict, 'ended');
  const windowsReused = await compareExactRegisteredProcess(f.pid, null, { expectedRegistrationToken: f.token,
    killImpl() {}, inspectImpl: async () => ({ ok: true, startedAt: 'replacement' }) });
  assert.equal(windowsReused.verdict, 'unknown');
  assert.equal(classifyStalledRunLiveness({ ownership: f.plan(), processComparison: dead }).verdict, 'dead');
  const restarted = await reconcileStartupPidRegistry({ db, registry: { [f.session]: { pid: f.pid, queueId: f.id, startedAt: processRows(f.id)[0].started_at_ms } },
    runningRows: [read(f.id)], compareProcess: (pid, identity, options) => compareExactRegisteredProcess(pid, identity, { ...options, killImpl: gone }) });
  assert.ok(restarted.dead.some(item => item.queueRowId === f.id));
  const rows = processRows(f.id);
  assert.equal(planStalledRunDetectorOwnership({ row: read(f.id), registeredOwner: owner(f.id), processRows: [rows[0], { ...rows[0], id: rows[0].id + 1 }] }).reason, 'process-registry-ambiguous');
  db.prepare('UPDATE runner_process_ownership SET launch_attempt_id=? WHERE queue_row_id=?').run('wrong-attempt', f.id);
  assert.equal(f.plan().ok, false); assert.equal(sameStalledRunDetectorOwnership(before, f.plan()), false); f.exit();
});

test('production sanctioned recovery ingests the exact file and retains failed verification after orphan terminalization', async () => {
  const f = await fixture({ status: 'failed' }); f.exit();
  // This attempt also published in another repository. Its hash is deliberately
  // absent from the client repository and must not replace the report's commit.
  db.prepare(`INSERT INTO prompt_commit_ownership (project,queue_row_id,root_queue_row_id,ownership_source,commit_hash,is_task_commit,evidence_json)
    VALUES ('fixture', ?, ?, 'recorded-post-commit', ?, 1, ?)`).run(f.id, f.id, 'a'.repeat(40),
    JSON.stringify({ project: 'fixture', queueRowId: f.id, launchAttemptId: f.attempt, runToken: f.token, branch: 'api' }));
  const h = installHarness(f);
  h.context._terminalReportRecoveryGate.prime(f.id, null, { kind: 'no-report' }, `${f.attempt}:report-discovery`);
  const result = await request(h, f.id);
  assert.equal(result.code, 200, JSON.stringify(result));
  const row = read(f.id);
  assert.equal(row.status, 'completed'); assert.equal(row.verdict, 'shipped');
  assert.equal(row.implementation_completeness, 'complete'); assert.equal(row.verification_status, 'failed');
  assert.equal(row.report_summary, 'Published implementation; qualification remains failed.');
  assert.equal(readDeliveredRunReportForRow(row).text, f.report);
  assert.equal(row.commit_verified_hash, f.commit);
  assert.equal(owner(f.id).ownership_state, 'released');
  assert.ok(processRows(f.id)[0].reaped_at);
});

test('missed exit callback uses report evidence, the canonical coordinator receipt, and exact ownership cleanup', async () => {
  const f = await fixture(); f.exit(); const ownership = f.plan(); const h = installHarness(f);
  assert.equal(ownership.ok, true); assert.equal(processRows(f.id)[0].exited_at, null);
  h.context.queuePersistPtyReportEvidenceForExactOwner = queue.persistPtyReportEvidenceForExactOwner;
  const recovery = await h.context._ensureTerminalReportRecovery({ row: read(f.id), route: 'fixture-stalled',
    automaticDetector: true, liveness: { verdict: 'dead', ownership } });
  assert.equal(recovery.kind, 'valid-report', JSON.stringify(recovery));
  const receiptId = `stalled-run:${f.id}:${f.attempt}`;
  const settled = await h.context._finalizeRecoveredReportThroughCoordinator({ row: read(f.id), recovery,
    route: 'fixture-stalled', settlementReceiptId: receiptId, settlementOwnership: ownership.request });
  assert.equal(settled.finalized, true, JSON.stringify(settled));
  const row = read(f.id), reason = JSON.parse(row.terminal_reason);
  assert.equal(reason.evidence.settlementReceiptId, receiptId);
  assert.equal(row.verification_status, 'failed');
  const history = db.prepare('SELECT * FROM prompt_verdict_history WHERE queue_row_id=? AND write_seq=? ORDER BY id DESC LIMIT 1').get(f.id, row.verdict_write_seq);
  const cleanup = queue.clearStalledRunSettlementOwnershipForExactReceipt(f.id, {
    ...ownership.request, receiptId, ownerSessionId: f.session, status: row.status, verdict: row.verdict,
    verdictSource: row.verdict_source, writeSeq: row.verdict_write_seq,
    eventType: history.event_type, transitionKey: history.transition_key,
  });
  assert.equal(cleanup.ok, true, JSON.stringify(cleanup));
  assert.equal(read(f.id).owner_pid, null); assert.equal(owner(f.id).ownership_state, 'released');
  assert.ok(processRows(f.id)[0].reaped_at);
});

test('live handle-only and reused PID owners cannot settle from a delivered report', async () => {
  const f = await fixture({ status: 'failed' });
  assert.equal((await request(installHarness(f), f.id)).code, 409);
  assert.equal(read(f.id).status, 'failed'); f.exit();
  assert.equal((await request(installHarness(f, () => {}), f.id)).code, 409);
  assert.equal(read(f.id).status, 'failed');
});

test('recorded absence survives PID reuse without inspecting or touching the replacement process (#8009)', async () => {
  const f = await fixture({ status: 'failed' }); f.exit();
  await terminateVerifiedOrbitProcess(db, { queueRowId: f.id, pid: f.pid, verifyImpl: async () => 'dead',
    killImpl: () => assert.fail('absence must never signal'), log() {} });
  assert.equal(owner(f.id).termination_reason, 'observed_gone_without_signal_evidence');
  const h = installHarness(f, () => assert.fail('do not inspect the recycled PID'));
  const result = await request(h, f.id);
  assert.equal(result.code, 200, JSON.stringify(result));
  assert.equal(read(f.id).verdict, 'shipped');
  assert.equal(read(f.id).verification_status, 'failed');
  assert.equal(read(f.id).report_summary, 'Published implementation; qualification remains failed.');
  assert.ok(processRows(f.id)[0].reaped_at);
});

test('absence evidence cannot override an active session, a replacement attempt or an inconclusive release (#8009)', async () => {
  for (const shape of ['active-session', 'new-attempt', 'unknown', 'generic-release', 'still-registered', 'cancelled']) {
    const f = await fixture({ status: 'failed' }); f.exit();
    db.prepare(`UPDATE runner_process_ownership SET ownership_state='released', termination_reason=? WHERE queue_row_id=?`)
      .run(shape === 'unknown' ? 'process-identity-unknown' : shape === 'generic-release' ? 'normal-exit' : 'observed_gone_without_signal_evidence', f.id);
    if (shape === 'new-attempt') db.prepare('UPDATE prompts SET launch_attempt_id=? WHERE id=?').run('replacement', f.id);
    if (shape === 'still-registered') db.prepare("UPDATE runner_process_ownership SET ownership_state='registered' WHERE queue_row_id=?").run(f.id);
    if (shape === 'cancelled') db.prepare('UPDATE prompts SET cancelled_by_user=1 WHERE id=?').run(f.id);
    const h = installHarness(f, () => {});
    if (shape === 'active-session') h.context.activeCodeProcesses.set(f.session, { pid: f.pid });
    assert.equal((await request(h, f.id)).code, 409, shape);
    assert.equal(read(f.id).status, 'failed', shape);
    assert.equal(processRows(f.id)[0].reaped_at, null, shape);
  }
});

test('recovery revalidates recorded absence after awaited publication inspection (#8009)', async () => {
  const f = await fixture({ status: 'failed' }); f.exit();
  await terminateVerifiedOrbitProcess(db, { queueRowId: f.id, pid: f.pid, verifyImpl: async () => 'dead',
    killImpl: () => assert.fail('absence must never signal'), log() {} });
  const h = installHarness(f, () => assert.fail('do not inspect the recycled PID'));
  h.context.inspectAttributedReachableCommit = async args => {
    const result = await inspectAttributedReachableCommit(args);
    db.prepare("UPDATE runner_process_ownership SET termination_reason='process-identity-unknown' WHERE queue_row_id=?").run(f.id);
    return result;
  };
  const result = await request(h, f.id);
  assert.equal(result.code, 409); assert.equal(result.payload.reason, 'report-owner-changed');
  assert.equal(read(f.id).status, 'failed'); assert.equal(processRows(f.id)[0].reaped_at, null);
});

test('wrong attempts, malformed reports and foreign owned commits never receive credit', async () => {
  for (const shape of ['wrong-attempt', 'malformed', 'foreign-commit', 'unbound-process', 'wrong-token']) {
    const f = await fixture({ status: 'failed' }); f.exit();
    if (shape === 'wrong-attempt') {
      rmSync(f.delivery.path); publishRunReport(f.delivery.path, f.report, { ...f.delivery, launchAttemptId: 'wrong' });
    } else if (shape === 'malformed') writeFileSync(f.delivery.path, 'malformed');
    else if (shape === 'foreign-commit') db.prepare('UPDATE prompt_commit_ownership SET queue_row_id=? WHERE commit_hash=?').run(f.id - 1, f.commit);
    else if (shape === 'wrong-token') db.prepare('UPDATE runner_process_ownership SET run_token=? WHERE queue_row_id=?').run('wrong-token', f.id);
    else db.prepare('UPDATE agent_cli_processes SET session_id=? WHERE queue_row_id=?').run('different-session', f.id);
    const result = await request(installHarness(f), f.id);
    assert.equal(result.code, 409, JSON.stringify(result)); assert.equal(read(f.id).status, 'failed');
  }
});

test('mixed-order concurrent recovery and duplicate delivery accept at most one terminal result', async () => {
  for (let round = 0; round < 6; round++) {
    const f = await fixture({ status: 'failed' }); f.exit();
    if (round % 2 === 0) db.prepare(`UPDATE runner_process_ownership
      SET ownership_state='released', termination_reason='observed_gone_without_signal_evidence' WHERE queue_row_id=?`).run(f.id);
    const h = installHarness(f, round % 2 === 0 ? () => assert.fail('PID reuse must not erase recorded absence') : gone);
    const actions = [() => requestRuntimeReview(db, { grant: f.prepared.ownership }), () => request(h, f.id),
      () => readDeliveredRunReportForRow(read(f.id)), () => request(h, f.id)];
    actions.push(actions.splice(round % actions.length, 1)[0]);
    await Promise.all(actions.map(action => Promise.resolve().then(action)));
    assert.equal(read(f.id).verification_status, 'failed'); assert.equal(read(f.id).verdict, 'shipped');
    assert.equal(readDeliveredRunReportForRow(read(f.id)).text, f.report);
    const terminal = queue.getVerdictHistoryForRow(f.id).filter(event => ['terminal_verdict', 'evidence_timeout'].includes(event.event_type));
    assert.ok(terminal.length <= 1, JSON.stringify(terminal));
    await request(h, f.id);
    assert.equal(queue.getVerdictHistoryForRow(f.id).filter(event => ['terminal_verdict', 'evidence_timeout'].includes(event.event_type)).length, terminal.length);
  }
});

test.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
