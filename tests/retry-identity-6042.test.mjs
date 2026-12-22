import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const fixtureRoot = resolve('.orbit', 'tmp', `retry-identity-6042-${randomUUID()}`);
const repositoryRoot = join(fixtureRoot, 'project');
const configDir = join(fixtureRoot, 'config');
mkdirSync(repositoryRoot, { recursive: true });
mkdirSync(configDir, { recursive: true });
writeFileSync(join(repositoryRoot, 'seed.txt'), 'seed\n');
execFileSync('git', ['init'], { cwd: repositoryRoot, stdio: 'pipe' });
execFileSync('git', ['config', 'user.email', 'orbit-test@example.invalid'], { cwd: repositoryRoot, stdio: 'pipe' });
execFileSync('git', ['config', 'user.name', 'Orbit Test'], { cwd: repositoryRoot, stdio: 'pipe' });
execFileSync('git', ['add', 'seed.txt'], { cwd: repositoryRoot, stdio: 'pipe' });
execFileSync('git', ['commit', '-m', 'fixture'], { cwd: repositoryRoot, stdio: 'pipe' });
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: fixtureRoot,
  projects: { fixture: { path: repositoryRoot, completion_log: 'COMPLETION_LOG.md' } },
}));
process.env.ORBIT_CONFIG_DIR = configDir;

const queue = await import('../src/queue.js');
const settlement = await import('../src/launch-attempt-settlement.js');
const { PROCESS_IDENTITY_RESULTS, processStartIdentity } = await import('../src/process-identity-authority.js');
const {
  RETRY_CLASSIFICATIONS,
  RETRY_RESPONSE_CODES,
  RETRYABLE_EXECUTION_STATUSES,
  RUNNER_SIDE_FAILURE_FAST_EXIT_MS,
  RUNNER_SIDE_TERMINAL_STATUSES,
  classifyRetryFailure,
  createRetryEvidenceProbes,
  classifyRetryIdentity,
  classifyRetryIdentityAsync,
  decideRetryRoute,
  executeRetryRouteDecision,
} = await import('../src/retry-identity.js');
const { mountQueueRoutes } = await import('../src/routes/queue.js');

await queue.initQueue();
test.after(() => {
  try { queue.getDb().close(); } catch { /* fixture cleanup only */ }
  rmSync(fixtureRoot, { recursive: true, force: true });
});

const probeNames = [
  'chainMembership',
  'unsettledAttempt',
  'launchSucceeded',
  'processRegistration',
  'liveSession',
  'commitOwnership',
  'worktree',
  'recoveryArtifacts',
  'openIntegration',
  'chainBoundary',
];

function probes(overrides = {}) {
  return Object.fromEntries(probeNames.map(name => [name, overrides[name] || (() => false)]));
}

test('classifier separates historical registration from current live-session evidence', async () => {
  const row = { id: 6042, status: 'failed' };
  assert.equal((await classifyRetryIdentity({ row, probes: probes() })).classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK);
  assert.equal((await classifyRetryIdentity({
    row,
    probes: probes({ chainMembership: () => true }),
  })).classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK, 'a no-work chain member retains exact-row retry identity');

  for (const name of probeNames.filter(probe => !['chainMembership', 'unsettledAttempt', 'launchSucceeded', 'processRegistration'].includes(probe))) {
    const classified = await classifyRetryIdentity({ row, probes: probes({ [name]: () => true }) });
    assert.equal(classified.classification, RETRY_CLASSIFICATIONS.SUPERSEDE_POSSIBLE_WORK, name);
    assert.deepEqual(classified.evidence, [name]);
  }
  for (const name of ['launchSucceeded', 'processRegistration']) {
    const classified = await classifyRetryIdentity({ row, probes: probes({ [name]: () => true }) });
    assert.equal(classified.classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK, name);
    assert.deepEqual(classified.history, [name]);
  }
  const chainWork = await classifyRetryIdentity({
    row,
    probes: probes({ chainMembership: () => true, liveSession: () => true }),
  });
  assert.equal(chainWork.classification, RETRY_CLASSIFICATIONS.CHAIN_RECOVERY_REQUIRED);
  assert.equal(chainWork.isChainMember, true);
});

test('failing-first runner/task presentation classification preserves agent-reported work', () => {
  // q12339: the OpenCode PTY launcher failed after 17 seconds before an agent
  // could report or produce work. This must stay distinct from a task that
  // reached an agent and returned Failed with commit evidence.
  const q12339 = classifyRetryFailure({
    status: 'launch_failed',
    duration_ms: 17_000,
    error: 'OpenCode PTY launch error: executable did not start',
    metadata: { resolvedProvider: 'openai' },
  });
  assert.equal(q12339?.classification, RETRY_CLASSIFICATIONS.RUNNER_SIDE_FAILURE);
  assert.equal(q12339?.label, 'Runner failed before starting');
  assert.equal(q12339?.detail, 'OpenCode launch error');
  assert.equal(q12339?.failedProvider, 'openai');
  assert.equal(RUNNER_SIDE_TERMINAL_STATUSES.includes('launch_failed'), true);
  assert.equal(17_000 < RUNNER_SIDE_FAILURE_FAST_EXIT_MS, true);

  const agentFailedWithWork = classifyRetryFailure({
    status: 'failed',
    report_seen_at: 1,
    report_status: 'Failed',
    commit_verified_hash: 'a'.repeat(40),
    error: 'task validation failed',
  });
  assert.equal(agentFailedWithWork?.classification, RETRY_CLASSIFICATIONS.TASK_SIDE_FAILURE);
  assert.equal(agentFailedWithWork?.label, 'Task failed after starting');
  assert.equal(agentFailedWithWork?.detail, 'Agent reported a failed or partial result');
});

test('every ambiguous or failed evidence probe defaults to possible work', async () => {
  const row = { id: 6042, status: 'failed' };
  for (const name of probeNames) {
    const classified = await classifyRetryIdentity({
      row,
      probes: probes({ [name]: () => { throw new Error(`${name} unreadable`); } }),
    });
    assert.equal(classified.classification, RETRY_CLASSIFICATIONS.SUPERSEDE_POSSIBLE_WORK, name);
    assert.equal(classified.probeFailures.some(failure => failure.probe === name), true, name);
  }
});

test('route, classification, chain membership, and unsettled-attempt matrix is closed and stable', () => {
  const C = RETRY_CLASSIFICATIONS;
  const R = RETRY_RESPONSE_CODES;
  const matrix = [
    ['retry', C.SAME_ROW_NO_WORK, false, false, true, null],
    ['retry', C.SAME_ROW_NO_WORK, true, false, true, null],
    ['retry', C.SAME_ROW_NO_WORK, false, true, true, null],
    ['retry', C.SUPERSEDE_POSSIBLE_WORK, false, true, false, R.ROW_NOT_RETRYABLE],
    ['retry', C.SUPERSEDE_POSSIBLE_WORK, false, false, false, R.RETRY_REQUIRES_REQUEUE],
    ['retry', C.CHAIN_RECOVERY_REQUIRED, true, false, false, R.REQUEUE_REQUIRES_CHAIN_RECOVERY],
    ['retry', C.NOT_RETRYABLE, false, false, false, R.ROW_NOT_RETRYABLE],
    ['requeue', C.SAME_ROW_NO_WORK, false, false, false, R.ROW_NOT_RETRYABLE],
    ['requeue', C.SAME_ROW_NO_WORK, true, false, false, R.REQUEUE_REQUIRES_CHAIN_RECOVERY],
    ['requeue', C.SUPERSEDE_POSSIBLE_WORK, false, false, true, null],
    ['requeue', C.SUPERSEDE_POSSIBLE_WORK, true, false, false, R.REQUEUE_REQUIRES_CHAIN_RECOVERY],
    ['requeue', C.CHAIN_RECOVERY_REQUIRED, true, false, false, R.REQUEUE_REQUIRES_CHAIN_RECOVERY],
    ['requeue', C.NOT_RETRYABLE, false, false, false, R.ROW_NOT_RETRYABLE],
    ['requeue', C.NOT_RETRYABLE, true, false, false, R.REQUEUE_REQUIRES_CHAIN_RECOVERY],
  ];
  for (const [route, classification, isChainMember, unsettledAttempt, allowed, code] of matrix) {
    const decision = decideRetryRoute({ route, classification, isChainMember, unsettledAttempt, status: 'failed' });
    assert.equal(decision.allowed, allowed, `${route}/${classification}/chain=${isChainMember}/unsettled=${unsettledAttempt}`);
    if (code) assert.equal(decision.body.code, code);
  }
  for (const classification of Object.values(C)) {
    assert.equal(decideRetryRoute({ route: 'force-pending', classification, status: 'waiting' }).allowed, true);
    assert.equal(
      decideRetryRoute({ route: 'force-pending', classification, status: 'failed' }).body.code,
      R.ROW_NOT_RETRYABLE,
    );
  }
});

test('possible-work requeue routes only to the disposition coordinator', () => {
  let legacyCalls = 0;
  let dispositionCalls = 0;
  const decision = decideRetryRoute({
    route: 'requeue',
    classification: RETRY_CLASSIFICATIONS.SUPERSEDE_POSSIBLE_WORK,
    isChainMember: false,
  });
  const execution = executeRetryRouteDecision(decision, {
    legacyRequeue() { legacyCalls += 1; return { ok: true, newId: 9999 }; },
    supersedeDisposition() { dispositionCalls += 1; return { ok: true, newId: 9999 }; },
  });
  assert.equal(execution.allowed, true);
  assert.equal(execution.invoked, 'supersede_disposition');
  assert.equal(execution.result.newId, 9999);
  assert.equal(dispositionCalls, 1);
  assert.equal(legacyCalls, 0, 'the legacy queueRequeue call must not occur');
});

function responseCapture() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; },
  };
}

function mountRetryHandlers({
  legacyQueueRequeue,
  supersedeDisposition,
  spawnClaudeCode = () => {},
  recheckDependencyBaselineRow,
  activeCodeProcesses = new Map(),
  classifyRetryIdentity,
} = {}) {
  const handlers = new Map();
  const app = {
    get() {}, patch() {}, put() {}, delete() {},
    post(path, ...callbacks) {
      if (['/queue/:project/:id/retry', '/queue/:id/retry', '/queue/:project/:id/requeue', '/queue/:project/:id/force-pending'].includes(path)) {
        handlers.set(path, callbacks.at(-1));
      }
    },
  };
  mountQueueRoutes({
    app,
    config: {
      projects: { fixture: { path: repositoryRoot, completion_log: 'COMPLETION_LOG.md' } },
      settings: {},
      modelTiers: {},
    },
    requireLocalhost() {},
    requireLocalhostOrToken() {},
    requireLocalhostOrTokenOrSivantsJwt() {},
    activeCodeProcesses,
    _pipelineDismissedIds: new Set(),
    broadcastDeployEvent() {},
    spawnClaudeCode,
    ...(recheckDependencyBaselineRow ? { recheckDependencyBaselineRow } : {}),
    killProcessTree() {},
    markDashboardReady() {},
    isPromptShipped() { return false; },
    hasCompletionLogEntry() { return false; },
    parsePromptNumber() { return null; },
    getExecutionSlotStatus() { return { available: true }; },
    shouldEscalateLowPromptReview() { return false; },
    legacyQueueRequeue,
    ...(classifyRetryIdentity ? { classifyRetryIdentity } : {}),
    ...(supersedeDisposition ? { supersedeDisposition } : {}),
  });
  handlers.app = app;
  return handlers;
}

async function invoke(handler, { project = 'fixture', id, query = {}, body = {} } = {}) {
  const res = responseCapture();
  await handler({ params: { project, id: String(id) }, query, body, headers: {} }, res);
  return res;
}

function insertAttempt(rowId, attemptId, state = 'claimed') {
  settlement.insertClaimedLaunchAttempt(queue.getDb(), {
    queueRowId: rowId,
    launchAttemptId: attemptId,
    ownerPid: process.pid,
    ownerBootId: 'retry-identity-test-boot',
  });
  if (state === 'settling') {
    settlement.beginLaunchAttemptSettlement(queue.getDb(), {
      queueRowId: rowId,
      launchAttemptId: attemptId,
      outcome: 'launch_released',
    });
  } else if (state === 'launch_succeeded') {
    settlement.recordLaunchAttemptOutcome(queue.getDb(), {
      queueRowId: rowId,
      launchAttemptId: attemptId,
      outcome: 'launch_succeeded',
    });
  }
}

function enqueueApprovedTerminal(content, status) {
  const id = queue.enqueue('fixture', content, null, 'pending_approval');
  const approved = queue.approvePrompt(id, {
    actor: 'operator',
    surface: 'retry-identity-6042-test',
    nodeIdentity: 'fixture-node',
  });
  assert.equal(approved.ok, true, JSON.stringify(approved));
  queue.getDb().prepare('UPDATE prompts SET status = ? WHERE id = ?').run(status, id);
  return id;
}

function sameRowIdentity(evidence = []) {
  return {
    classification: RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK,
    isChainMember: false,
    unsettledAttempt: false,
    evidence,
    history: [],
    probeFailures: [],
  };
}

test('HTTP Retry returns one fresh successor immediately and duplicate clicks reuse it', async () => {
  let spawnCalls = 0;
  const handlers = mountRetryHandlers({
    legacyQueueRequeue() { throw new Error('legacy requeue must remain unreachable'); },
    supersedeDisposition() { throw new Error('predecessor disposition must not gate a fresh retry'); },
    spawnClaudeCode() { spawnCalls += 1; },
  });
  const predecessorId = enqueueApprovedTerminal('[Orbit] Prompt #6815 — fresh successor route', 'launch_failed');
  const beforeCount = queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count;

  const first = await invoke(handlers.get('/queue/:project/:id/retry'), { id: predecessorId });
  const duplicate = await invoke(handlers.get('/queue/:project/:id/retry'), { id: predecessorId });
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.equal(duplicate.statusCode, 200, JSON.stringify(duplicate.body));
  assert.notEqual(first.body.queueRowId, predecessorId);
  assert.equal(duplicate.body.queueRowId, first.body.queueRowId);
  assert.equal(duplicate.body.idempotent, true);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count, beforeCount + 1);

  const predecessor = queue.getById(predecessorId);
  const successor = queue.getById(first.body.queueRowId);
  assert.equal(predecessor.replaced_by_queue_id, successor.id);
  assert.equal(predecessor.status, 'superseded');
  assert.equal(successor.retry_of_queue_id, predecessorId);
  assert.equal(successor.launch_attempt_id, null);
  assert.equal(successor.status, 'pending');
  assert.equal(successor.metadata.retryFence, undefined);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts WHERE retry_of_queue_id = ?').get(predecessorId).count, 1);
  assert.equal(spawnCalls, 1);
  queue.getDb().prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(successor.id);
});

test('#7335b dependency Retry resolves before release and never creates a successor for unchanged evidence', async () => {
  let spawnCalls = 0;
  let recheckCalls = 0;
  const id = enqueueApprovedTerminal('[Orbit] Prompt #8801 — dependency wait route\ncomplexity: high\ndepends_on: #119', 'launch_failed');
  const blocker = {
    code: 'DEPENDENCY_BASELINE_BLOCKED',
    lifecycleStage: 'claim-context',
    registered: false,
    source: 'shared-claim-context-resolver',
    reason: 'Dependency baseline blocked: #119 authoritative commit is unavailable',
    dependencies: [{ label: '#119', project: 'fixture', promptNumber: '119' }],
    missingDependencies: [{ label: '#119', project: 'fixture', promptNumber: '119' }],
    evidenceFingerprint: 'unchanged-119',
  };
  assert.equal(queue.recordDependencyBaselineWait(id, { blocker, retryDelayMs: 60_000 }).ok, true);
  const beforeCount = queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count;
  const handlers = mountRetryHandlers({
    spawnClaudeCode() { spawnCalls += 1; },
    async recheckDependencyBaselineRow(row, source) {
      recheckCalls += 1;
      assert.equal(row.id, id);
      assert.equal(queue.getById(id).status, 'waiting', 'the route must not release before the resolver runs');
      assert.equal(source, 'operator dependency-baseline recheck');
      return { handled: true, state: 'waiting', unchanged: true, blocker };
    },
  });

  const response = await invoke(handlers.get('/queue/:project/:id/retry'), { id });
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(response.body.queued, false);
  assert.equal(response.body.resultingState, 'waiting');
  assert.equal(response.body.successorQueueRowId, null);
  assert.equal(response.body.lifecycleStage, 'claim-context');
  assert.equal(response.body.registered, false);
  assert.equal(response.body.unchanged, true);
  assert.equal(queue.getById(id).status, 'waiting');
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count, beforeCount);
  assert.equal(recheckCalls, 1);
  assert.equal(spawnCalls, 0, 'the route leaves dispatch to the ordinary scheduler after a proved release');
});

test('#7335b dependency Retry queues the retained row only after the shared resolver releases it', async () => {
  const id = enqueueApprovedTerminal('[Orbit] Prompt #8802 — repaired dependency route\ncomplexity: high\ndepends_on: #119', 'launch_failed');
  const blocker = {
    code: 'DEPENDENCY_BASELINE_BLOCKED', lifecycleStage: 'claim-context', registered: false,
    reason: 'Dependency baseline blocked: #119 authoritative commit is unavailable',
    dependencies: [{ label: '#119' }], missingDependencies: [{ label: '#119' }],
    evidenceFingerprint: 'blocked-119',
  };
  assert.equal(queue.recordDependencyBaselineWait(id, { blocker, retryDelayMs: 60_000 }).ok, true);
  const handlers = mountRetryHandlers({
    async recheckDependencyBaselineRow(row) {
      assert.equal(queue.getById(row.id).status, 'waiting');
      assert.equal(queue.releaseFromWaiting(row.id), true);
      return { handled: true, state: 'released', claimContext: { baselineCommit: 'repaired-119' } };
    },
  });

  const response = await invoke(handlers.get('/queue/:project/:id/retry'), { id });
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(response.body.queued, true);
  assert.equal(response.body.resultingState, 'pending');
  assert.equal(response.body.nextAction, 'queued');
  assert.equal(response.body.successorQueueRowId, null);
  assert.equal(queue.getById(id).status, 'pending');
});

test('#7263 HTTP Retry returns a stalled Claude-auth row to pending work', async () => {
  let spawnCalls = 0;
  const handlers = mountRetryHandlers({ spawnClaudeCode() { spawnCalls += 1; } });
  const id = enqueueApprovedTerminal('[Orbit] Prompt #7263 — retry stalled Claude auth', 'stalled');

  assert.equal(RETRYABLE_EXECUTION_STATUSES.includes('stalled'), true);
  const response = await invoke(handlers.get('/queue/:project/:id/retry'), { id });

  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.notEqual(response.body.queueRowId, id, 'the route mints a clean retry successor');
  assert.equal(response.body.resultingState, 'pending');
  assert.equal(queue.getById(id).status, 'superseded');
  assert.equal(queue.getById(response.body.queueRowId).status, 'pending');
  assert.equal(spawnCalls, 1, 'the ordinary retry route signals the queue runner once');
});

test('POST Retry on… forwards an operator model into one fresh successor', async () => {
  let spawnCalls = 0;
  const selectedModel = 'gpt-5.6-sol';
  const handlers = mountRetryHandlers({ spawnClaudeCode() { spawnCalls += 1; } });
  const id = enqueueApprovedTerminal('[Orbit] Prompt #7665 — retry model route\ncomplexity: low', 'launch_failed');

  const response = await invoke(handlers.get('/queue/:project/:id/retry'), {
    id,
    body: { model: selectedModel },
  });
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(response.body.successorModel, selectedModel);
  assert.equal(response.body.successorModelSource, 'operator');
  const successor = queue.getById(response.body.successorQueueRowId);
  assert.equal(successor.model, selectedModel);
  assert.equal(successor.metadata.modelColumnSource.source, 'operator');
  assert.equal(successor.metadata.modelColumnSource.model, selectedModel);
  assert.equal(
    queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts WHERE retry_of_queue_id = ?').get(id).count,
    1,
  );
  assert.equal(spawnCalls, 1);
});

test('automatic recovery mints a launchable successor even when predecessor disposition would fail', async () => {
  let spawnCalls = 0;
  let dispositionCalls = 0;
  const handlers = mountRetryHandlers({
    classifyRetryIdentity: async () => sameRowIdentity(),
    supersedeDisposition() {
      dispositionCalls += 1;
      return { ok: false, code: 'SUPERSEDE_RECOVERY_REQUIRED', error: { message: 'must not gate automatic retry' } };
    },
    spawnClaudeCode() { spawnCalls += 1; },
  });
  const predecessorId = enqueueApprovedTerminal('[Orbit] Prompt #6871 — automatic fresh successor', 'launch_failed');
  const recovery = await handlers.app._runAutoRelaunchRecoveryCycle();
  const successor = queue.getDb().prepare('SELECT * FROM prompts WHERE retry_of_queue_id = ?').get(predecessorId);
  assert.equal(recovery.relaunched.some(entry => entry.queueRowId === predecessorId), true);
  assert.ok(successor);
  assert.equal(successor.status, 'pending');
  assert.equal(JSON.parse(successor.metadata).retryFence, undefined);
  assert.equal(queue.getById(predecessorId).status, 'superseded');
  assert.equal(dispositionCalls, 0);
  assert.equal(spawnCalls, 1);
  queue.getDb().prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(successor.id);
});

test('automatic successor creation refusal settles the original through the canonical verdict gate', async () => {
  const predecessorId = enqueueApprovedTerminal('[Orbit] Prompt #6871 — failed automatic successor', 'launch_failed');
  const handlers = mountRetryHandlers({
    classifyRetryIdentity: async () => {
      // Simulate the row changing after candidacy was read but before the fresh
      // successor transaction. The creation refusal must never leave retrying UI.
      queue.getDb().prepare("UPDATE prompts SET status = 'running' WHERE id = ?").run(predecessorId);
      return sameRowIdentity();
    },
  });
  const recovery = await handlers.app._runAutoRelaunchRecoveryCycle();
  const predecessor = queue.getById(predecessorId);
  const metadata = predecessor.metadata;
  assert.equal(predecessor.status, 'failed');
  assert.equal(predecessor.verdict, 'failed');
  assert.equal(predecessor.launch_state, 'terminal');
  assert.match(predecessor.error, /^Automatic retry could not be created: .+\. Re-queue to try again\.$/);
  assert.equal(predecessor.error.includes('[object Object]'), false);
  assert.equal(metadata.retryFence, undefined);
  assert.equal(metadata.automaticRetryFailure.message, predecessor.error);
  assert.equal(recovery.refused.some(entry => entry.queueRowId === predecessorId && entry.terminal === true), true);
});

test.skip('legacy same-row retry contract: historical launch success', async () => {
  let legacyCalls = 0;
  const handlers = mountRetryHandlers({
    legacyQueueRequeue() { legacyCalls += 1; return { ok: true }; },
    spawnClaudeCode() {},
  });
  const id = queue.enqueue('fixture', '[Orbit] Prompt #6042 — possible work', null, 'failed');
  insertAttempt(id, 'succeeded-attempt', 'launch_succeeded');
  const beforeCount = queue.getDb().prepare('SELECT COUNT(*) AS c FROM prompts').get().c;
  const retry = await invoke(handlers.get('/queue/:project/:id/retry'), {
    id,
    body: { classification: RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK },
  });
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK);
  assert.equal(legacyCalls, 0);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS c FROM prompts').get().c, beforeCount);
  queue.getDb().prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(id);
});

test.skip('legacy same-row retry contract: ownerless paused launching row', async () => {
  queue.getDb().prepare(`
    UPDATE prompts
       SET status = 'failed'
     WHERE project = 'fixture'
       AND status IN ('launching', 'pending', 'queued', 'retrying', 'running')
  `).run();
  let spawnCalls = 0;
  const handlers = mountRetryHandlers({
    legacyQueueRequeue() { throw new Error('legacy requeue must remain unreachable'); },
    spawnClaudeCode() { spawnCalls += 1; },
  });
  const id = queue.enqueue('fixture', '[Orbit] Prompt #6758 — q852 paused launch recovery', null, 'failed');
  queue.getDb().prepare(`
    UPDATE prompts
       SET status = 'launching',
           verdict = NULL,
           launch_state = 'paused_launch_failed',
           launch_stage = 'spawn_retry_exhausted',
           owner_pid = 0,
           owner_session_id = NULL,
           launch_attempt_id = NULL,
           metadata = ?
     WHERE id = ?
  `).run(JSON.stringify({
    launchRetry: { attempt: 3, maxAttempts: 3, state: 'paused_launch_failed' },
    needsYou: { kind: 'paused_launch_failed' },
  }), id);
  const beforeCount = queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count;

  const first = await invoke(handlers.get('/queue/:project/:id/retry'), { id });
  assert.equal(first.statusCode, 200, JSON.stringify(first.body));
  assert.equal(first.body.classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK);
  assert.equal(first.body.queueRowId, id);
  assert.equal(queue.getById(id).status, 'pending');
  assert.equal(queue.getById(id).retries, 1);

  const second = await invoke(handlers.get('/queue/:project/:id/retry'), { id });
  assert.equal(second.statusCode, 409, JSON.stringify(second.body));
  assert.equal(second.body.code, RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE);
  assert.equal(queue.getById(id).retries, 1, 'double retry must not increment or create another attempt');
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count, beforeCount);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompt_launch_attempts WHERE queue_row_id = ?').get(id).count, 0);
  assert.equal(spawnCalls, 1, 'double retry must signal dispatch only once for the durable row');
  queue.getDb().prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(id);
});

test('HTTP requeue rejects exact chain members before the resource gate', async () => {
  let legacyCalls = 0;
  const handlers = mountRetryHandlers({ legacyQueueRequeue() { legacyCalls += 1; return { ok: true }; } });
  const id = queue.enqueue('fixture', '[Orbit] Prompt #6042 — chain possible work', null, 'failed');
  insertAttempt(id, 'chain-succeeded-attempt', 'launch_succeeded');
  queue.getDb().prepare(`
    INSERT INTO chain_lifecycle (chain_id, project, mode, state, chain_version, open, created_at)
    VALUES (?, ?, 'persistent_worktree', 'eligible', 1, 1, ?)
  `).run('chain-6042', 'fixture', new Date().toISOString());
  queue.getDb().prepare(`
    INSERT INTO chain_members (chain_id, position, member_row_id, added_at) VALUES (?, ?, ?, ?)
  `).run('chain-6042', 1, id, new Date().toISOString());
  const res = await invoke(handlers.get('/queue/:project/:id/requeue'), { id });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, RETRY_RESPONSE_CODES.REQUEUE_REQUIRES_CHAIN_RECOVERY);
  assert.equal(res.body.classification, RETRY_CLASSIFICATIONS.CHAIN_RECOVERY_REQUIRED);
  assert.equal(legacyCalls, 0);
});

test.skip('legacy same-row retry contract: interrupted launch attempt', async () => {
  let spawnCalls = 0;
  const handlers = mountRetryHandlers({
    legacyQueueRequeue() { throw new Error('legacy requeue must remain unreachable'); },
    spawnClaudeCode() { spawnCalls += 1; },
  });

  const id = enqueueApprovedTerminal('[Orbit] Prompt #6042 — same row no work', 'failed');
  queue.getDb().prepare('UPDATE prompts SET launch_attempt_id = ? WHERE id = ?').run('interrupted-attempt', id);
  insertAttempt(id, 'interrupted-attempt', 'claimed');
  queue.getDb().exec(`CREATE TABLE IF NOT EXISTS worktree_run_lifecycle (
    queue_row_id INTEGER PRIMARY KEY, slug TEXT, state TEXT, ownership_json TEXT,
    created_at TEXT, updated_at TEXT
  )`);
  queue.getDb().prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, created_at, updated_at)
    VALUES (?, 'fixture', 'cleaned', '{}', datetime('now'), datetime('now'))`).run(id);
  const beforeCount = queue.getDb().prepare('SELECT COUNT(*) AS c FROM prompts').get().c;
  const retry = await invoke(handlers.get('/queue/:project/:id/retry'), { id });
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.body.queueRowId, id);
  assert.equal(retry.body.classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK);
  assert.equal(queue.getById(id).status, 'pending');
  assert.equal(queue.getById(id).launch_attempt_id, null);
  assert.equal(queue.getById(id).retries, 1, 'retry count increments before the next claim');
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS c FROM prompts').get().c, beforeCount, 'retry never clones the durable row');
  assert.equal(queue.getDb().prepare("SELECT state FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = 'interrupted-attempt'").get(id).state, 'launch_abandoned');
  assert.equal(queue.getDb().prepare('SELECT 1 FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(id), undefined);
  assert.equal(spawnCalls, 1);

  const claimed = queue.claimPromptForRunner(id, { source: 'retry-identity-6042-test' });
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.ok(claimed.row.launch_attempt_id);
  assert.notEqual(claimed.row.launch_attempt_id, 'interrupted-attempt');
  settlement.recordLaunchAttemptOutcome(queue.getDb(), {
    queueRowId: id,
    launchAttemptId: claimed.row.launch_attempt_id,
    outcome: 'launch_abandoned',
  });
  queue.getDb().prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(id);
});

test.skip('legacy same-row retry contract: prior run branch and worktree evidence', async () => {
  const handlers = mountRetryHandlers({ legacyQueueRequeue() { throw new Error('must not requeue'); } });
  const id = queue.enqueue('fixture', '[Orbit] Prompt #6094 — preserve retry evidence', null, 'failed');
  const preservedWorktree = join(repositoryRoot, '.worktrees', `run-q${id}`);
  mkdirSync(join(repositoryRoot, '.worktrees'), { recursive: true });
  execFileSync('git', ['branch', `run/q${id}`], { cwd: repositoryRoot, stdio: 'pipe' });
  execFileSync('git', ['worktree', 'add', preservedWorktree, `run/q${id}`], { cwd: repositoryRoot, stdio: 'pipe' });
  const response = await invoke(handlers.get('/queue/:project/:id/retry'), { id });
  assert.equal(response.statusCode, 200);
  assert.equal(existsSync(preservedWorktree), true, 'retry must not delete the preserved run worktree');
  execFileSync('git', ['show-ref', '--verify', '--quiet', `refs/heads/run/q${id}`], { cwd: repositoryRoot, stdio: 'pipe' });
});

test.skip('legacy retry refusal contract: attributable commit and live session', async () => {
  const db = queue.getDb();
  db.prepare(`
    UPDATE prompts
       SET status = 'failed'
     WHERE project = 'fixture'
       AND status IN ('launching', 'pending', 'queued', 'retrying', 'running', 'finalizing', 'executing')
  `).run();
  const commitId = queue.enqueue('fixture', '[Orbit] Prompt #6094 — committed retry refusal', null, 'failed');
  let handlers = mountRetryHandlers({
    legacyQueueRequeue() { throw new Error('must not requeue'); },
    classifyRetryIdentity: async () => sameRowIdentity(['commitOwnership']),
  });
  let response = await invoke(handlers.get('/queue/:project/:id/retry'), { id: commitId });
  assert.equal(response.statusCode, 409);
  assert.equal(response.body.code, RETRY_RESPONSE_CODES.ATTRIBUTABLE_COMMIT);
  assert.match(response.body.reason, /attributable commit/i);

  const liveId = queue.enqueue('fixture', '[Orbit] Prompt #6094 — live retry refusal', null, 'failed');
  handlers = mountRetryHandlers({
    legacyQueueRequeue() { throw new Error('must not requeue'); },
    classifyRetryIdentity: async () => sameRowIdentity(['liveSession']),
  });
  response = await invoke(handlers.get('/queue/:project/:id/retry'), { id: liveId });
  assert.equal(response.statusCode, 409);
  assert.equal(response.body.code, RETRY_RESPONSE_CODES.LIVE_SESSION);
  assert.match(response.body.reason, /live session/i);

});

test.skip('legacy same-row retry contract: active project', async () => {
  queue.getDb().prepare(`
    UPDATE prompts
       SET status = 'failed'
     WHERE project = 'fixture'
       AND status IN ('launching', 'pending', 'queued', 'retrying', 'running', 'finalizing', 'executing')
  `).run();
  let spawnCalls = 0;
  const handlers = mountRetryHandlers({
    legacyQueueRequeue() { throw new Error('must not requeue'); },
    spawnClaudeCode() { spawnCalls += 1; },
    classifyRetryIdentity: async () => sameRowIdentity(),
  });
  const retryId = enqueueApprovedTerminal('[Orbit] Prompt #6778 — retry waits for idle', 'launch_failed');
  const activeId = queue.enqueue('fixture', '[Orbit] Prompt #6778 — active sibling', null, 'running');

  const response = await invoke(handlers.get('/queue/:project/:id/retry'), { id: retryId });
  assert.equal(response.statusCode, 200, JSON.stringify(response.body));
  assert.equal(response.body.classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK);
  assert.equal(response.body.nextAction, 'pending');
  assert.equal(response.body.resultingState, 'pending');
  assert.deepEqual(
    { status: queue.getById(retryId).status, launchState: queue.getById(retryId).launch_state, nextRecheckAt: queue.getById(retryId).next_recheck_at },
    { status: 'pending', launchState: null, nextRecheckAt: null },
  );
  assert.equal(queue.getById(retryId).retries, 1);
  assert.equal(spawnCalls, 0, 'manual retry must not bypass per-project serialization');

  const janitorWhileActive = await handlers.app._runAutoRelaunchRecoveryCycle();
  assert.equal(janitorWhileActive.relaunched.some(entry => entry.queueRowId === retryId), false);
  assert.equal(spawnCalls, 0);

  queue.getDb().prepare("UPDATE prompts SET status = 'completed' WHERE id = ?").run(activeId);
  const firstClaim = queue.claimPromptForRunner(retryId, { source: 'retry-active-project-6778-test' });
  const secondClaim = queue.claimPromptForRunner(retryId, { source: 'retry-active-project-6778-test-duplicate' });
  assert.equal(firstClaim.ok, true, JSON.stringify(firstClaim));
  assert.equal(secondClaim.ok, false, 'the pending retry must have only one durable dispatch claim');
  settlement.recordLaunchAttemptOutcome(queue.getDb(), {
    queueRowId: retryId,
    launchAttemptId: firstClaim.row.launch_attempt_id,
    outcome: 'launch_abandoned',
  });
  queue.getDb().prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(retryId);
});

test.skip('legacy same-row retry contract: manual and automatic collision', async () => {
  queue.getDb().prepare(`
    UPDATE prompts
       SET status = 'failed'
     WHERE project = 'fixture'
       AND status IN ('launching', 'pending', 'queued', 'retrying', 'running', 'finalizing', 'executing')
  `).run();
  let spawnCalls = 0;
  const handlers = mountRetryHandlers({
    legacyQueueRequeue() { throw new Error('must not requeue'); },
    spawnClaudeCode() { spawnCalls += 1; },
    classifyRetryIdentity: async () => sameRowIdentity(),
  });
  const retryId = enqueueApprovedTerminal('[Orbit] Prompt #6778 — janitor collision', 'launch_failed');

  const janitor = await handlers.app._runAutoRelaunchRecoveryCycle();
  assert.deepEqual(janitor.relaunched.map(entry => entry.queueRowId), [retryId]);
  assert.equal(spawnCalls, 1);
  assert.equal(queue.getById(retryId).status, 'pending');
  assert.equal(queue.getById(retryId).retries, 1);

  const manual = await invoke(handlers.get('/queue/:project/:id/retry'), { id: retryId });
  assert.equal(manual.statusCode, 409, JSON.stringify(manual.body));
  assert.equal(manual.body.code, RETRY_RESPONSE_CODES.ROW_NOT_RETRYABLE);
  assert.equal(queue.getById(retryId).retries, 1, 'the manual/janitor collision must not mutate twice');
  assert.equal(spawnCalls, 1, 'the manual/janitor collision must signal dispatch once');
  queue.getDb().prepare("UPDATE prompts SET status = 'failed' WHERE id = ?").run(retryId);
});

test('dashboard retry success copy reflects immediate successor creation without wait-state plumbing', () => {
  const pipelineSource = readFileSync(resolve('src/modules/pipeline.js'), 'utf8');
  const dashboardSource = readFileSync(resolve('src/dashboard.html'), 'utf8');
  for (const source of [pipelineSource, dashboardSource]) {
    assert.match(source, /Retry queued\./);
    assert.doesNotMatch(source, /Queued for retry — waiting for project to go idle\./);
    assert.doesNotMatch(source, /nextAction\s*===\s*['"]wait_for_project_idle['"]/);
  }
  assert.match(pipelineSource, /automaticRetryFailure/);
  assert.match(pipelineSource, /statusLabel = 'FAILED'/);
  assert.match(pipelineSource, /rpPipelineRetryFailedPrompt\([^)]+\)[\s\S]{0,700}>Re-queue<\/span>/);
  const mobileApi = readFileSync(resolve('orbit-mobile/src/services/api.ts'), 'utf8');
  const mobilePipeline = readFileSync(resolve('orbit-mobile/src/components/Pipeline.tsx'), 'utf8');
  const mobileProject = readFileSync(resolve('orbit-mobile/src/components/ProjectDetail.tsx'), 'utf8');
  assert.match(mobileApi, /retryEntry[\s\S]*\/retry/);
  for (const source of [mobilePipeline, mobileProject]) {
    assert.match(source, /retryEntry\(/);
    assert.match(source, /status:\s*['"]pending['"]/);
    assert.match(source, /successorQueueRowId|queueRowId/);
  }
});

test('exited process history and a server claimant PID do not create a live session', async () => {
  const id = queue.enqueue('fixture', '[Orbit] Prompt #6115 — exited process retry', null, 'failed');
  queue.getDb().prepare(`
    INSERT INTO agent_cli_processes
      (queue_row_id, session_id, project, runner, pid, started_at_ms, os_start_identity, exit_code, exited_at)
    VALUES (?, ?, 'fixture', 'codex', 34924, ?, '34924:stale-start', 1, '2026-08-08 04:46:22.323')
  `).run(id, `exited-${id}`, Date.now());
  queue.getDb().prepare('UPDATE prompts SET claimed_by = ? WHERE id = ?').run(`${process.pid}:queue`, id);
  const identity = await classifyRetryIdentityAsync({ row: queue.getById(id), db: queue.getDb(), projectRoot: repositoryRoot });
  assert.deepEqual(identity.history, ['processRegistration']);
  assert.equal(identity.evidence.includes('liveSession'), false);
  assert.equal(identity.classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK);
  const handlers = mountRetryHandlers({ spawnClaudeCode() {} });
  const response = await invoke(handlers.get('/queue/:project/:id/retry'), { id });
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.code, undefined);
});

test('PID reuse never counts as a live session', async () => {
  const id = queue.enqueue('fixture', '[Orbit] Prompt #6115 — reused PID retry', null, 'failed');
  queue.getDb().prepare(`
    INSERT INTO agent_cli_processes
      (queue_row_id, session_id, project, runner, pid, started_at_ms, os_start_identity)
    VALUES (?, ?, 'fixture', 'codex', 34924, ?, '34924:old-start')
  `).run(id, `reused-${id}`, Date.now());
  const row = queue.getById(id);
  const evidenceProbes = createRetryEvidenceProbes({
    db: queue.getDb(), row, projectRoot: repositoryRoot,
    verifyProcess: async () => PROCESS_IDENTITY_RESULTS.PID_REUSED,
  });
  const identity = await classifyRetryIdentityAsync({ row, probes: evidenceProbes });
  assert.deepEqual(identity.history, ['processRegistration']);
  assert.equal(identity.evidence.includes('liveSession'), false);
  assert.equal(identity.classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK);
});
