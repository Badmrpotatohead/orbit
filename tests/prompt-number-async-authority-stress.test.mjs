import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-async-stress-${randomUUID()}`);
const configDir = join(root, 'config');
const projectRoot = join(root, 'project');
mkdirSync(configDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
writeFileSync(join(projectRoot, 'COMPLETION_LOG.md'), '# Completion Log — Async stress fixture\n');
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: root,
  projects: {
    stress: { path: projectRoot, completion_log: 'COMPLETION_LOG.md', nextPromptNumber: 1,
      // Native confirmation below enables policy only in this disposable project (#8168).
      settings: { dispatchWithoutHumanApproval: false } },
  },
}));
process.env.ORBIT_CONFIG_DIR = configDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';

const queue = await import('../src/queue.js');
const PRIMARY = '11111111-1111-4111-8111-111111111111';

await queue.initQueue();
const db = queue.getDb();
const { nativeConfigAuthority } = await import('../src/config.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const native = createNativeApprovalService({ db, configAuthority: nativeConfigAuthority, confirmNative: async () => true });

test.after(() => {
  try { db.close(); } catch { /* already closed */ }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch { /* Windows can retain the short-lived authority fixture cwd until process exit. */ }
});

test('64 slow authority inspections yield timers and reserve one monotonic unique sequence', async () => {
  let inspections = 0;
  let slowInspectionSettled = false;
  queue.configurePromptNumberAssignments({
    localNodeId: PRIMARY,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    inspectAuthorityEvidence: async ({ refreshRemoteRefs }) => {
      inspections += 1;
      assert.equal(refreshRemoteRefs, true);
      await new Promise(resolve => setTimeout(resolve, 150));
      slowInspectionSettled = true;
      return {
        ok: true,
        refresh: { ok: true, refreshed: false, reason: 'slow-git-test-double', projectRoot },
        repo: { logNums: ['100'], gitNums: [] },
      };
    },
  });

  const pending = Promise.all(Array.from({ length: 64 }, (_, index) => (
    queue.issuePromptNumberAssignment({
      project: 'stress',
      sourceNodeId: PRIMARY,
      authorityNodeId: PRIMARY,
      requesterFloor: 1,
      requestKey: `slow-git-${index}`,
    })
  )));

  let timerFired = false;
  await new Promise(resolve => setTimeout(() => {
    timerFired = true;
    resolve();
  }, 20));
  assert.equal(timerFired, true);
  assert.equal(slowInspectionSettled, false, 'the main loop must run timers while evidence is still pending');

  const assignments = await pending;
  assert.equal(inspections, 1, 'concurrent requests for one evidence epoch must share one worker inspection');
  const numbers = assignments.map(item => item.canonicalNumber).sort((a, b) => a - b);
  assert.deepEqual(numbers, Array.from({ length: 64 }, (_, index) => 101 + index));
  assert.equal(new Set(numbers).size, 64);
  assert.equal(db.prepare(`
    SELECT next_number FROM prompt_number_assignment_counters WHERE project = 'stress'
  `).get().next_number, 165);
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count FROM prompt_number_assignments WHERE project = 'stress'
  `).get().count, 64);
});

test('slow coordinator worktree provisioning yields timers and keeps the child unclaimable until cwd is durable', async () => {
  queue.configurePromptNumberAssignments({
    localNodeId: PRIMARY,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    inspectAuthorityEvidence: async () => ({
      ok: true,
      refresh: { ok: true, refreshed: false, reason: 'coordinator-worktree-test-double', projectRoot },
      repo: { logNums: ['164'], gitNums: [] },
    }),
  });

  let releaseProvisioning;
  let signalProvisioningStarted;
  let provisioningSettled = false;
  const provisioningStarted = new Promise(resolve => { signalProvisioningStarted = resolve; });
  const provisioningRelease = new Promise(resolve => { releaseProvisioning = resolve; });
  const isolatedPath = join(projectRoot, '.worktrees', 'coord-deferred-test');
  queue.configureCoordinatorWorktreeProvisionerForTests(async () => {
    signalProvisioningStarted();
    await provisioningRelease;
    provisioningSettled = true;
    return { ok: true, path: isolatedPath, branch: 'coord-deferred-test', baseCommit: 'fixture-base' };
  });

  let approvalPending;
  try {
    const created = queue.createCoordinatorWithSubtasks({
      project: 'stress',
      projectPath: projectRoot,
      title: 'Deferred worktree coordinator',
      base_commit: 'fixture-base',
      shared_context: '',
      warnings: [],
      subtasks: [{ title: 'Deferred child', prompt: 'Exercise deferred worktree setup.', phase: 1 }],
    });
    assert.equal(queue.validateCoordinatorApproval(created.coordinatorId).allowed, false);
    const policy = await native.execute(native.prepare({ action: 'enable-policy', project: 'stress' }));
    assert.equal(policy.ok, true, JSON.stringify(policy));
    assert.equal(queue.validateCoordinatorApproval(created.coordinatorId).authority, 'policy_auto_approved');
    approvalPending = queue.approveCoordinatorGate1(created.coordinatorId, 'stress', 'Deferred worktree coordinator');
    await provisioningStarted;

    const during = db.prepare(`
      SELECT p.id, p.status, p.cwd_override, s.worktree
        FROM prompts p
        JOIN subtasks s ON s.queue_entry_id = p.id
       WHERE p.coordinator_id = ?
    `).get(created.coordinatorId);
    assert.equal(during.status, 'provisioning');
    assert.equal(during.cwd_override, null);
    assert.ok(during.worktree, 'the subtask may retain its deterministic planned worktree before provisioning');
    assert.equal(queue.getPending('stress').some(row => row.id === during.id), false,
      'a coordinator child must not become claimable before its cwd decision is durable');

    let timerFired = false;
    await new Promise(resolve => setTimeout(() => {
      timerFired = true;
      resolve();
    }, 20));
    assert.equal(timerFired, true);
    assert.equal(provisioningSettled, false, 'the main loop must run timers while worktree Git is pending');

    releaseProvisioning();
    const approval = await approvalPending;
    const after = db.prepare(`
      SELECT p.id, p.status, p.cwd_override, s.worktree
        FROM prompts p
        JOIN subtasks s ON s.queue_entry_id = p.id
       WHERE p.coordinator_id = ?
    `).get(created.coordinatorId);
    assert.deepEqual(approval.queueEntryIds, [after.id]);
    assert.equal(after.status, 'pending');
    assert.equal(after.cwd_override, isolatedPath);
    assert.equal(after.worktree, isolatedPath);
    assert.equal(queue.getPending('stress').some(row => row.id === after.id), true);
  } finally {
    releaseProvisioning?.();
    await approvalPending?.catch(() => {});
    queue.configureCoordinatorWorktreeProvisionerForTests(null);
  }
});

test('slow restart reconciliation Git facts yield timers before main-thread verdict application', async () => {
  let releaseCollection;
  let signalCollectionStarted;
  let collectionSettled = false;
  const collectionStarted = new Promise(resolve => { signalCollectionStarted = resolve; });
  const collectionRelease = new Promise(resolve => { releaseCollection = resolve; });
  const created = queue.createCoordinatorWithSubtasks({
    project: 'stress',
    projectPath: projectRoot,
    title: 'Deferred reconcile coordinator',
    base_commit: 'fixture-base',
    shared_context: '',
    warnings: [],
    subtasks: [{ title: 'Orphan commit', prompt: 'Credit the orphan branch.', phase: 1 }],
  });
  const subtaskId = created.subtaskIds[0];
  queue.configureCoordinatorReconcileFactCollectorForTests(async payload => {
    assert.deepEqual(payload.subtaskIds, [subtaskId]);
    signalCollectionStarted();
    await collectionRelease;
    collectionSettled = true;
    return {
      ok: true,
      facts: [{
        subtaskId,
        ok: true,
        committed: true,
        branch: `coord-${created.coordinatorId}-sub-${subtaskId}`,
        commitHash: 'abc123fixture',
        ahead: 1,
        baseCommit: 'fixture-base',
      }],
    };
  });

  let reconciliationPending;
  try {
    reconciliationPending = queue.reconcileCoordinatorSubtasksFromGit(created.coordinatorId, projectRoot);
    await collectionStarted;
    let timerFired = false;
    await new Promise(resolve => setTimeout(() => {
      timerFired = true;
      resolve();
    }, 20));
    assert.equal(timerFired, true);
    assert.equal(collectionSettled, false, 'the main loop must run timers while restart Git facts are pending');

    releaseCollection();
    const result = await reconciliationPending;
    assert.deepEqual(result.reconciled, [{ subtaskId, commitHash: 'abc123fixture' }]);
    const after = db.prepare('SELECT status, commit_hash FROM subtasks WHERE id = ?').get(subtaskId);
    assert.equal(after.status, 'completed');
    assert.equal(after.commit_hash, 'abc123fixture');
  } finally {
    releaseCollection?.();
    await reconciliationPending?.catch(() => {});
    queue.configureCoordinatorReconcileFactCollectorForTests(null);
  }
});

test('slow coordinator lifecycle Git tasks yield timers and keep DB state on main', async () => {
  const created = queue.createCoordinatorWithSubtasks({
    project: 'stress',
    projectPath: projectRoot,
    title: 'Deferred lifecycle coordinator',
    base_commit: 'fixture-base',
    shared_context: '',
    warnings: [],
    subtasks: [
      { title: 'Parent A', prompt: 'Parent A.', phase: 1 },
      { title: 'Parent B', prompt: 'Parent B.', phase: 1 },
      { title: 'Dependent child', prompt: 'Dependent child.', phase: 2, depends_on: [0, 1] },
    ],
  });
  const childId = created.subtaskIds[2];
  // Dependencies are persisted subtask IDs, and preparation requires completed parents.
  db.prepare('UPDATE subtasks SET depends_on = ? WHERE id = ?')
    .run(JSON.stringify(created.subtaskIds.slice(0, 2)), childId);
  for (const parentId of created.subtaskIds.slice(0, 2)) {
    db.prepare("UPDATE subtasks SET status = 'completed', commit_hash = 'parent-fixture' WHERE id = ?").run(parentId);
  }
  const queueInfo = db.prepare(`
    INSERT INTO prompts (project, content, status, coordinator_id, cwd_override)
    VALUES ('stress', 'deferred lifecycle child', 'pending', ?, ?)
  `).run(created.coordinatorId, join(projectRoot, '.worktrees', 'coord-lifecycle-test'));
  const queueEntryId = Number(queueInfo.lastInsertRowid);
  db.prepare('UPDATE subtasks SET queue_entry_id = ? WHERE id = ?').run(queueEntryId, childId);

  let releaseTasks;
  let signalAllStarted;
  let tasksSettled = false;
  const taskRelease = new Promise(resolve => { releaseTasks = resolve; });
  const allStarted = new Promise(resolve => { signalAllStarted = resolve; });
  const seen = new Set();
  queue.configureCoordinatorLifecycleGitTaskRunnerForTests(async ({ task }) => {
    seen.add(task);
    if (seen.size === 3) signalAllStarted();
    await taskRelease;
    if (task === 'coordinator-dependency-prepare') {
      return { ok: true, handled: true, mergedParentBranches: ['parent-a', 'parent-b'], skippedParentBranches: [] };
    }
    if (task === 'coordinator-subtask-finalize') {
      return {
        ok: true,
        commitHash: 'lifecycle-fixture',
        merged: true,
        mergeError: null,
        warning: null,
        cleanupWarning: 'fixture cleanup warning',
        integrationBranch: `feature/coordinator-${created.coordinatorId}`,
        integrationBranchReady: true,
      };
    }
    return { ok: true, warnings: [] };
  });

  let tasksPending;
  try {
    tasksPending = Promise.all([
      queue.prepareCoordinatorSubtaskDependenciesAsync({
        projectRoot,
        queueEntryId,
        worktreePath: join(projectRoot, '.worktrees', 'coord-lifecycle-test'),
      }),
      queue.finalizeCoordinatorSubtaskWorktreeAsync({
        projectRoot,
        coordinatorId: created.coordinatorId,
        subtaskId: childId,
        worktreePath: join(projectRoot, '.worktrees', 'coord-lifecycle-test'),
        title: 'Dependent child',
        terminalStatus: 'completed',
      }),
      queue.cleanupCoordinatorWorktreesAsync(projectRoot, created.coordinatorId, { deleteBranches: true }),
    ]);
    await allStarted;
    let timerFired = false;
    await new Promise(resolve => setTimeout(() => {
      timerFired = true;
      resolve();
    }, 20));
    assert.equal(timerFired, true);
    assert.equal(tasksSettled, false);
    assert.equal(db.prepare('SELECT status FROM subtasks WHERE id = ?').get(childId).status, 'pending');

    // Cancellation lands while Git is still pending. The post-await fence must
    // discard a worker merge verdict, withhold branch persistence, and enqueue a
    // repository-serialized terminal sweep after finalization.
    db.prepare(`UPDATE coordinators SET status = 'cancelled' WHERE id = ?`).run(created.coordinatorId);

    releaseTasks();
    const [prepared, finalized, cleaned] = await tasksPending;
    tasksSettled = true;
    assert.deepEqual([...seen].sort(), [
      'coordinator-dependency-prepare',
      'coordinator-subtask-finalize',
      'coordinator-worktrees-cleanup',
    ]);
    assert.equal(prepared.handled, true);
    assert.equal(finalized.commitHash, 'lifecycle-fixture');
    assert.equal(finalized.merged, false);
    assert.match(finalized.warning, /cancelled/);
    assert.match(finalized.warning, /fixture cleanup warning/);
    assert.equal(db.prepare('SELECT integration_branch FROM coordinators WHERE id = ?').get(created.coordinatorId).integration_branch, null);
    assert.equal(cleaned.ok, true);
  } finally {
    releaseTasks?.();
    await tasksPending?.catch(() => {});
    queue.configureCoordinatorLifecycleGitTaskRunnerForTests(null);
  }
});

test('integration readiness gates durable branch recording without erasing finalization results', async () => {
  const ready = queue.createCoordinatorWithSubtasks({
    project: 'stress',
    projectPath: projectRoot,
    title: 'Ready integration ref',
    base_commit: 'fixture-base',
    shared_context: '',
    warnings: [],
    subtasks: [{ title: 'Ready child', prompt: 'Ready child.', phase: 1 }],
  });
  const unready = queue.createCoordinatorWithSubtasks({
    project: 'stress',
    projectPath: projectRoot,
    title: 'Unready integration ref',
    base_commit: 'fixture-base',
    shared_context: '',
    warnings: [],
    subtasks: [{ title: 'Unready child', prompt: 'Unready child.', phase: 1 }],
  });

  queue.configureCoordinatorLifecycleGitTaskRunnerForTests(async ({ task, payload }) => {
    assert.equal(task, 'coordinator-subtask-finalize');
    const isReady = Number(payload.coordinatorId) === Number(ready.coordinatorId);
    return {
      ok: true,
      commitHash: isReady ? 'ready-commit' : 'unready-commit',
      merged: isReady ? false : true,
      mergeError: isReady ? 'fixture merge conflict' : null,
      warning: isReady ? 'integration merge failed: fixture merge conflict' : null,
      cleanupWarning: isReady ? 'ephemeral cleanup failed' : null,
      integrationBranch: `feature/coordinator-${payload.coordinatorId}`,
      integrationBranchReady: isReady,
    };
  });

  try {
    const readyResult = await queue.finalizeCoordinatorSubtaskWorktreeAsync({
      projectRoot,
      coordinatorId: ready.coordinatorId,
      subtaskId: ready.subtaskIds[0],
      worktreePath: join(projectRoot, '.worktrees', 'ready-finalize'),
      title: 'Ready child',
      terminalStatus: 'completed',
    });
    assert.equal(readyResult.commitHash, 'ready-commit');
    assert.equal(readyResult.merged, false);
    assert.equal(readyResult.mergeError, 'fixture merge conflict');
    assert.match(readyResult.warning, /ephemeral cleanup failed/);
    assert.equal(
      db.prepare('SELECT integration_branch FROM coordinators WHERE id = ?').get(ready.coordinatorId).integration_branch,
      `feature/coordinator-${ready.coordinatorId}`,
    );

    const unreadyResult = await queue.finalizeCoordinatorSubtaskWorktreeAsync({
      projectRoot,
      coordinatorId: unready.coordinatorId,
      subtaskId: unready.subtaskIds[0],
      worktreePath: join(projectRoot, '.worktrees', 'unready-finalize'),
      title: 'Unready child',
      terminalStatus: 'completed',
    });
    assert.equal(unreadyResult.commitHash, 'unready-commit');
    assert.equal(unreadyResult.merged, true);
    assert.equal(
      db.prepare('SELECT integration_branch FROM coordinators WHERE id = ?').get(unready.coordinatorId).integration_branch,
      null,
    );
  } finally {
    queue.configureCoordinatorLifecycleGitTaskRunnerForTests(null);
  }
});

test('slow Gate 2 integration reconstruction yields timers and fences cancellation before persistence', async () => {
  const successful = queue.createCoordinatorWithSubtasks({
    project: 'stress',
    projectPath: projectRoot,
    title: 'Gate 2 rebuild success',
    base_commit: 'fixture-base',
    shared_context: '',
    warnings: [],
    subtasks: [{ title: 'Successful rebuild child', prompt: 'Successful rebuild.', phase: 1 }],
  });
  const cancelled = queue.createCoordinatorWithSubtasks({
    project: 'stress',
    projectPath: projectRoot,
    title: 'Gate 2 rebuild cancelled',
    base_commit: 'fixture-base',
    shared_context: '',
    warnings: [],
    subtasks: [{ title: 'Cancelled rebuild child', prompt: 'Cancelled rebuild.', phase: 1 }],
  });
  let releaseRebuilds;
  let signalRebuildsStarted;
  const rebuildRelease = new Promise(resolve => { releaseRebuilds = resolve; });
  const rebuildsStarted = new Promise(resolve => { signalRebuildsStarted = resolve; });
  const started = new Set();
  queue.configureCoordinatorLifecycleGitTaskRunnerForTests(async ({ task, payload }) => {
    if (task === 'coordinator-worktrees-cleanup') return { ok: true, warnings: [] };
    assert.equal(task, 'coordinator-integration-rebuild');
    started.add(Number(payload.coordinatorId));
    if (started.size === 2) signalRebuildsStarted();
    await rebuildRelease;
    return {
      ok: true,
      integrationBranch: `feature/coordinator-${payload.coordinatorId}`,
      integrationBranchReady: true,
      mergedCount: 1,
      conflicts: [],
      error: null,
    };
  });

  let pending;
  try {
    pending = Promise.all([
      queue.ensureCoordinatorIntegrationBranchAsync(projectRoot, successful.coordinatorId),
      queue.ensureCoordinatorIntegrationBranchAsync(projectRoot, cancelled.coordinatorId),
    ]);
    await rebuildsStarted;
    let timerFired = false;
    await new Promise(resolve => setTimeout(() => {
      timerFired = true;
      resolve();
    }, 20));
    assert.equal(timerFired, true);
    db.prepare(`UPDATE coordinators SET status = 'cancelled' WHERE id = ?`).run(cancelled.coordinatorId);

    releaseRebuilds();
    const [successResult, cancelledResult] = await pending;
    assert.equal(successResult.ok, true);
    assert.equal(successResult.integrationBranchReady, true);
    assert.equal(
      db.prepare('SELECT integration_branch FROM coordinators WHERE id = ?').get(successful.coordinatorId).integration_branch,
      `feature/coordinator-${successful.coordinatorId}`,
    );
    assert.equal(cancelledResult.ok, false);
    assert.equal(cancelledResult.merged, false);
    assert.equal(cancelledResult.mergedCount, 0);
    assert.match(cancelledResult.error, /cancelled/);
    assert.equal(
      db.prepare('SELECT integration_branch FROM coordinators WHERE id = ?').get(cancelled.coordinatorId).integration_branch,
      null,
    );
  } finally {
    releaseRebuilds?.();
    await pending?.catch(() => {});
    queue.configureCoordinatorLifecycleGitTaskRunnerForTests(null);
  }
});

test('production prompt-number authority path has no synchronous Git fallback', () => {
  // Source formatting must not make the guard depend on the checkout's line endings.
  const readSource = url => readFileSync(url, 'utf8').replace(/\r\n/g, '\n');
  const queueSource = readSource(new URL('../src/queue.js', import.meta.url));
  const relaySource = readSource(new URL('../src/relay-client.js', import.meta.url));
  const workerSource = readSource(new URL('../src/git-executor-worker.js', import.meta.url));
  const coordinatorRoutesSource = readSource(new URL('../src/routes/coordinator.js', import.meta.url));
  const serverSource = readSource(new URL('../src/server.js', import.meta.url));
  const spawnSource = readSource(new URL('../src/spawn/spawn-claude-code.js', import.meta.url));
  const coordinatorRoutesSourceFull = readSource(new URL('../src/routes/coordinator.js', import.meta.url));
  const mcpSource = readSource(new URL('../src/mcp-server.js', import.meta.url));

  const evidenceStart = queueSource.indexOf('function _inspectPromptNumberAuthorityEvidence');
  const issueStart = queueSource.indexOf('export async function issuePromptNumberAssignment');
  const issueEnd = queueSource.indexOf('/** Primary-side acknowledgement', issueStart);
  const enqueueStart = queueSource.indexOf('export function assignAndEnqueue');
  const enqueueEnd = queueSource.indexOf('export function enqueueBuild', enqueueStart);
  assert.ok(evidenceStart >= 0 && issueStart > evidenceStart && issueEnd > issueStart);
  assert.match(queueSource.slice(evidenceStart, issueEnd), /inspectPromptNumberEvidence\(projectConfig, refreshRemoteRefs === true\)/);
  assert.doesNotMatch(queueSource.slice(evidenceStart, issueEnd), /spawnSync|execFileSync|inspectRepoSharedPromptNumberSources|computeRepoSharedPromptNumberBootstrapFloor/);
  assert.match(queueSource.slice(issueStart, issueEnd), /await _promptNumberAuthorityEvidenceSnapshot/);
  assert.doesNotMatch(queueSource.slice(enqueueStart, enqueueEnd), /issuePromptNumberAssignment\(/);
  assert.match(queueSource.slice(enqueueStart, enqueueEnd), /_issueDbOnlyLocalPromptNumberAssignment/);
  assert.match(relaySource, /async function _handlePromptNumberAssignmentRequest[\s\S]*?assignment = await withPrimaryBusyResponse/);
  assert.match(workerSource, /task\?\.name === 'prompt-number-authority-evidence'/);

  const coordinatorStart = queueSource.indexOf('function _enqueueCoordinatorChildWithLedger');
  const coordinatorEnd = queueSource.indexOf('// Gemini quota events', coordinatorStart);
  const coordinatorPath = queueSource.slice(coordinatorStart, coordinatorEnd);
  assert.match(coordinatorPath, /async function _reserveCoordinatorPromptNumberAssignment/);
  assert.match(coordinatorPath, /return waitForPromptNumberBlockForAllocation\(project\)/);
  assert.match(coordinatorPath, /async function _queueReadyCoordinatorSubtasks/);
  assert.match(coordinatorPath, /Promise\.allSettled\(ready\.map/);
  assert.match(coordinatorPath, /_reserveCoordinatorPromptNumberAssignment\(coordinator\.project\)/);
  assert.match(coordinatorPath, /export async function approveCoordinatorGate1/);
  assert.match(coordinatorPath, /export async function handleSubtaskQueueCompletion/);
  assert.match(coordinatorPath, /export async function createSubtaskQueueEntry/);
  assert.match(coordinatorPath, /export async function createFollowUpSubtask/);
  assert.match(coordinatorPath, /assignAndEnqueue\(project, content, null, 'provisioning'/);
  const coordinatorEnqueues = [...coordinatorPath.matchAll(
    /_enqueueCoordinatorChildWithLedger\(\{\n((?:\s{6}.*\n)+)\s{4}\}\);/g,
  )];
  assert.equal(coordinatorEnqueues.length, 3);
  for (const call of coordinatorEnqueues) assert.match(call[1], /promptNumberAssignment/);
  assert.match(coordinatorRoutesSource, /await approveCoordinatorGate1\(/);
  assert.match(coordinatorRoutesSource, /await createSubtaskQueueEntry\(/);
  assert.match(coordinatorRoutesSource, /await createFollowUpSubtask\(/);
  assert.match(serverSource, /await handleSubtaskQueueCompletion\(/);

  const worktreeStart = queueSource.indexOf('let _coordinatorWorktreeProvisionerForTests');
  const worktreeEnd = queueSource.indexOf('function _mergeSubtaskBranchIntoIntegration', worktreeStart);
  assert.ok(worktreeStart >= 0 && worktreeEnd > worktreeStart);
  const worktreePath = queueSource.slice(worktreeStart, worktreeEnd);
  assert.match(worktreePath, /runGitTaskInWorker\([\s\S]*?'coordinator-worktree-provision'/);
  assert.match(worktreePath, /async function _attachSubtaskWorktree/);
  assert.match(worktreePath, /status = 'pending' WHERE id = \? AND status = 'provisioning'/);
  assert.doesNotMatch(worktreePath, /spawnSync|execFileSync|createCoordinatorWorktree\(/);
  const attachCallLines = queueSource.split(/\r?\n/)
    .filter(line => line.includes('_attachSubtaskWorktree(') && !line.includes('async function _attachSubtaskWorktree'));
  assert.ok(attachCallLines.length >= 4, 'all original attachment paths must remain covered');
  for (const line of attachCallLines) assert.match(line, /await _attachSubtaskWorktree\(/);
  assert.match(workerSource, /task\?\.name === 'coordinator-worktree-provision'/);
  assert.match(workerSource, /task\?\.name === 'coordinator-worktree-discard'/);
  assert.doesNotMatch(queueSource.slice(
    queueSource.indexOf('export async function resumeStalledCoordinator'),
  ), /createCoordinatorWorktree\(/);

  const reconcileStart = queueSource.indexOf('export async function reconcileCoordinatorSubtasksFromGit');
  const reconcileEnd = queueSource.indexOf('export function setCoordinatorResumeError', reconcileStart);
  const resumeStart = queueSource.indexOf('export async function resumeStalledCoordinator');
  assert.ok(reconcileStart >= 0 && reconcileEnd > reconcileStart && resumeStart > reconcileEnd);
  const reconcilePath = queueSource.slice(reconcileStart, reconcileEnd);
  const resumePath = queueSource.slice(resumeStart);
  assert.match(reconcilePath, /await _collectCoordinatorReconcileGitFacts\(/);
  assert.doesNotMatch(reconcilePath, /spawnSync|getSubtaskBranchCommit\(|_resolveCoordinatorBaseCommit\(/);
  assert.match(resumePath, /reconciled = await reconcileCoordinatorSubtasksFromGit\(/);
  assert.match(workerSource, /task\?\.name === 'coordinator-reconcile-git-facts'/);

  const dependencyAsyncStart = queueSource.indexOf('export async function prepareCoordinatorSubtaskDependenciesAsync');
  const dependencyAsyncEnd = queueSource.indexOf('export function ensureCoordinatorIntegrationBranch', dependencyAsyncStart);
  const rebuildAsyncStart = queueSource.indexOf('export async function ensureCoordinatorIntegrationBranchAsync');
  const rebuildAsyncEnd = queueSource.indexOf('/**\n * Finalize a coordinator subtask', rebuildAsyncStart);
  const finalizeAsyncStart = queueSource.indexOf('export async function finalizeCoordinatorSubtaskWorktreeAsync');
  const finalizeAsyncEnd = queueSource.indexOf('export function cleanupCoordinatorWorktrees', finalizeAsyncStart);
  const cleanupAsyncStart = queueSource.indexOf('export async function cleanupCoordinatorWorktreesAsync');
  const cleanupAsyncEnd = queueSource.indexOf('// Coordinator completion authority', cleanupAsyncStart);
  for (const [start, end] of [[dependencyAsyncStart, dependencyAsyncEnd], [rebuildAsyncStart, rebuildAsyncEnd], [finalizeAsyncStart, finalizeAsyncEnd], [cleanupAsyncStart, cleanupAsyncEnd]]) {
    assert.ok(start >= 0 && end > start);
    assert.doesNotMatch(queueSource.slice(start, end), /spawnSync|getSubtaskBranchCommit\(|cleanupCoordinatorWorktree\(|_mergeSubtaskBranchIntoIntegration\(/);
    assert.match(queueSource.slice(start, end), /_runCoordinatorLifecycleGitTask\(/);
  }
  for (const task of ['coordinator-dependency-prepare', 'coordinator-subtask-finalize', 'coordinator-integration-rebuild', 'coordinator-worktrees-cleanup']) {
    assert.match(workerSource, new RegExp(`task\\?\\.name === '${task}'`));
  }
  assert.match(queueSource.slice(rebuildAsyncStart, rebuildAsyncEnd), /result\.integrationBranchReady === true/);
  assert.match(queueSource.slice(rebuildAsyncStart, rebuildAsyncEnd), /await cleanupCoordinatorWorktreesAsync\(/);
  assert.match(queueSource.slice(finalizeAsyncStart, finalizeAsyncEnd), /result\.merged = false/);
  assert.match(queueSource.slice(finalizeAsyncStart, finalizeAsyncEnd), /result\.integrationBranchReady === true/);
  assert.match(queueSource.slice(finalizeAsyncStart, finalizeAsyncEnd), /timeout: 180_000/);
  assert.match(queueSource.slice(cleanupAsyncStart, cleanupAsyncEnd), /subtasks\.length \* 30_000/);
  assert.match(workerSource, /async function removeCoordinatorWorktreeBestEffort[\s\S]*?catch \(error\)/);
  assert.match(workerSource, /integrationBranchReady = true/);
  assert.match(serverSource, /await finalizeCoordinatorSubtaskWorktreeAsync\(/);
  assert.match(serverSource, /await cleanupCoordinatorWorktreesAsync\(/);
  assert.match(serverSource, /prepareCoordinatorSubtaskDependencies:\s*prepareCoordinatorSubtaskDependenciesAsync/);
  assert.doesNotMatch(serverSource, /\bfinalizeCoordinatorSubtaskWorktree\(|\bcleanupCoordinatorWorktrees\(/);
  assert.match(spawnSource, /await prepareCoordinatorSubtaskDependencies\([\s\S]*?assertCoordinatorChildLaunchable\(row\)/);
  const routeCleanupCalls = [...coordinatorRoutesSourceFull.matchAll(/await cleanupCoordinatorWorktreesAsync\(/g)];
  assert.equal(routeCleanupCalls.length, 2);
  assert.doesNotMatch(coordinatorRoutesSourceFull, /\bcleanupCoordinatorWorktrees\(/);
  assert.match(coordinatorRoutesSourceFull, /rebuilt = await ensureCoordinatorIntegrationBranchAsync\(cwd, id\)/);
  assert.doesNotMatch(coordinatorRoutesSourceFull, /\bensureCoordinatorIntegrationBranch\(/);
  const gate2MergeStart = coordinatorRoutesSourceFull.indexOf("app.post('/coordinators/:id/merge'");
  const gate2MergeEnd = coordinatorRoutesSourceFull.indexOf("app.get('/coordinators/:id/subtasks/:subtaskId/stream'", gate2MergeStart);
  const gate2MergePath = coordinatorRoutesSourceFull.slice(gate2MergeStart, gate2MergeEnd);
  assert.match(gate2MergePath, /const rejectCancelledAfterAwait = \(\) =>/);
  assert.match(gate2MergePath, /await ensureCoordinatorIntegrationBranchAsync\(cwd, id\);\s*if \(rejectCancelledAfterAwait\(\)\) return;/);
  assert.ok([...gate2MergePath.matchAll(/if \(rejectCancelledAfterAwait\(\)\) return;/g)].length >= 8);
  const mergedStatusUpdates = [...gate2MergePath.matchAll(/updateCoordinatorStatus\(id, 'merged'/g)];
  assert.ok(mergedStatusUpdates.length >= 1, 'the merged transition must remain covered');
  for (const update of mergedStatusUpdates) {
    const preceding = gate2MergePath.slice(0, update.index);
    assert.ok(preceding.lastIndexOf('if (rejectCancelledAfterAwait()) return;') > preceding.lastIndexOf('await '),
      'Gate 2 must re-read cancellation authority after its last await and before marking merged');
  }

  const repairStart = mcpSource.indexOf("if (name === 'orbit_prompt_number_repair_dry_run')");
  const repairEnd = mcpSource.indexOf("if (name === 'orbit_get_completions')", repairStart);
  assert.ok(repairStart >= 0 && repairEnd > repairStart);
  const repairHandler = mcpSource.slice(repairStart, repairEnd);
  assert.match(repairHandler, /await runGitInWorker\([\s\S]*?prompt-number-repair-history/);
  assert.doesNotMatch(repairHandler, /spawnSync|execFileSync/);
});
