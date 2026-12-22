// #7926d — coordinator subtasks are settled by the commit on their own
// coord-<coordinator>-sub-<subtask> branch, never by publication.
//
// Measured 2026-09-30: subtask 243 (q12573, #7922) committed ef24194a on
// coord-64-sub-243, then followed the generic run contract and tried to push.
// The prompt-number push gate refused the queue-owned number, the agent
// reported Partial, settlement graded it failed/publication=absent, and
// coordinator #64 blocked. The coordinator merge is the only integration path
// for subtask branches, so no subtask could ever satisfy the publication rule.
//
// Real temporary Orbit database, real temporary Git repository, real
// settlement path (queue.js beginCompletionFinalization), real worker-thread
// Git tasks, and the real /coordinators routes through a captured handler.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { sanitizeGitEnv } from './helpers/git.mjs';

// A queued run injects its own commit-record hooks through GIT_CONFIG_*; the
// fixture repository (and the Git worker threads, which inherit this env) must
// not run or record against them.
for (const key of Object.keys(process.env)) {
  if (/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/.test(key)) delete process.env[key];
}

// Outside every checkout: a fixture that lost its own .git must not fall
// through to the real repository's config (see scripts/test-fixture-environment.mjs).
const root = mkdtempSync(join(tmpdir(), 'coord-branch-settle-'));
const repo = join(root, 'repo');
mkdirSync(repo, { recursive: true });
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: sanitizeGitEnv(process.env), encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
git(repo, 'init', '-q');
git(repo, 'checkout', '-q', '-b', 'master');
git(repo, 'config', 'user.email', 'fixture@example.invalid');
git(repo, 'config', 'user.name', 'Fixture');
git(repo, 'config', 'commit.gpgsign', 'false');
git(repo, 'config', 'core.hooksPath', '.git/no-hooks');
writeFileSync(join(repo, 'README.md'), 'base\n');
git(repo, 'add', 'README.md');
git(repo, 'commit', '-q', '-m', 'base');
const BASE = git(repo, 'rev-parse', 'HEAD');
const PROJECT = 'coordfixture';
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, projects: { [PROJECT]: { path: repo } } }));
process.env.ORBIT_CONFIG_DIR = root;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();
// A registered fixture project allocates prompt numbers through the live
// assignment path; answer its repository inspection with an empty ledger.
queue.configurePromptNumberAssignments({
  localNodeId: 'fixture-node',
  authorityNodeId: 'fixture-node',
  authorityReady: true,
  inspectAuthorityEvidence: async () => ({
    ok: true,
    refresh: { ok: true, refreshed: false, reason: 'fixture', projectRoot: repo },
    repo: { logNums: [], gitNums: [] },
  }),
});
const settlement = await import('../src/coordinator-subtask-settlement.js');
const { agentReportedSettlementVerdict } = await import('../src/push-reconciliation.js');
const { appendCompletionReportRequirement, buildStepThreeIntegration } = await import('../src/prompt-preamble.js');
const { validatePromptNumberPush } = await import('../src/prompt-number-push-gate.js');
const { normalizeQueueProjectionTransition } = await import('../src/queue-projection-normalizer.js');
const { mountCoordinatorRoutes } = await import('../src/routes/coordinator.js');

test.after(() => {
  try { db.close(); } catch { /* already closed */ }
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch { /* best effort */ }
});

// ── Captured /coordinators routes ─────────────────────────────────────────
const handlers = new Map();
const capture = method => (path, ...chain) => handlers.set(`${method} ${path}`, chain.at(-1));
mountCoordinatorRoutes({
  app: { get: capture('GET'), post: capture('POST'), patch: capture('PATCH'), put: capture('PUT'), delete: capture('DELETE'), use() {} },
  config: { projects: { [PROJECT]: { path: repo } } },
  requireLocalhost: (_req, _res, next) => next?.(),
  broadcastDeployEvent: () => {},
  spawnClaudeCode: () => {},
  _coordSubtaskBuffers: new Map(),
  getClaudePath: () => 'claude',
  resolveProject: () => null,
  getSpawnEnv: () => ({}),
});
async function callRoute(method, path, params, body = {}) {
  const handler = handlers.get(`${method} ${path}`);
  assert.ok(handler, `route ${method} ${path} is mounted`);
  let status = 200;
  let payload;
  const res = {
    status(code) { status = code; return this; },
    json(value) { payload = value; return this; },
    set() { return this; }, flushHeaders() {}, write() {},
  };
  await handler({ params, body, query: {}, headers: {} }, res);
  return { status, payload };
}

// ── Fixture helpers ───────────────────────────────────────────────────────
async function approvedCoordinator(title, subtasks, { maxRetries = 3 } = {}) {
  const created = queue.createCoordinatorWithSubtasks({
    project: PROJECT, projectPath: repo, title, base_commit: BASE, shared_context: '', warnings: [],
    max_subtask_retries: maxRetries, subtasks,
  });
  await queue.approveCoordinatorGate1(created.coordinatorId, PROJECT, title);
  return created;
}

function subtaskRow(subtaskId) {
  const subtask = db.prepare('SELECT * FROM subtasks WHERE id = ?').get(subtaskId);
  return { subtask, row: db.prepare('SELECT * FROM prompts WHERE id = ?').get(subtask.queue_entry_id) };
}

/** The agent's part: commit inside its own subtask worktree, never push. */
function agentCommits(row, file) {
  const worktree = row.cwd_override;
  assert.ok(worktree && existsSync(worktree), `q${row.id} runs in its own subtask worktree`);
  assert.match(git(worktree, 'branch', '--show-current'), /^coord-\d+-sub-\d+$/);
  writeFileSync(join(worktree, file), `${file}\n`);
  git(worktree, 'add', file);
  git(worktree, 'commit', '-q', '-m', `[Orbit] Prompt #${row.prompt_number || row.id} — ${file}`);
  return git(worktree, 'rev-parse', 'HEAD');
}

/** Orbit's part at process exit, in the same order as the server exit path. */
async function exitSubtask(coordinatorId, subtaskId, { commit = null, reportStatus = 'Shipped', effectiveStatus = 'completed', withBranchRule = true } = {}) {
  const { subtask, row } = subtaskRow(subtaskId);
  const now = new Date().toISOString();
  db.prepare(`UPDATE prompts SET status = 'running', started_at = ?, commit_verified_hash = ?, reported_commit_hash = ?,
      report_status = ?, report_seen_at = ? WHERE id = ?`)
    .run(now, commit, commit, reportStatus, reportStatus ? now : null, row.id);
  const current = queue.getById(row.id);
  let branchCommit = null;
  let subtaskStatus = effectiveStatus;
  if (withBranchRule) {
    const facts = await queue.collectCoordinatorSubtaskBranchFacts(repo, coordinatorId, subtaskId);
    const evidence = settlement.verifyCoordinatorBranchCommit({
      row: { ...current, subtask_id: subtaskId },
      branchFacts: facts,
      attributedCommits: queue.coordinatorRunAttributedCommits(current),
    });
    if (evidence.ok) {
      branchCommit = { branch: evidence.branch, commit: evidence.commit, baseCommit: evidence.baseCommit, publicationConsulted: false };
      subtaskStatus = settlement.coordinatorSubtaskTerminalStatus({
        effectiveStatus, evidence, agentWord: agentReportedSettlementVerdict(current),
      });
    }
  }
  await queue.finalizeCoordinatorSubtaskWorktreeAsync({
    projectRoot: repo, coordinatorId, subtaskId, worktreePath: row.cwd_override, title: subtask.title, terminalStatus: subtaskStatus,
  });
  const completion = await queue.handleSubtaskQueueCompletion(row.id, subtaskStatus, {
    commitHash: branchCommit?.commit || commit, launchAttemptId: current.launch_attempt_id || null,
  });
  queue.beginCompletionFinalization(row.id, {
    processEnded: true,
    attributedCommit: commit,
    completionEvidence: {
      publicationConfirmed: false,
      publishedCommit: null,
      ...(branchCommit ? { coordinatorBranchCommit: branchCommit } : {}),
    },
  });
  return { row: queue.getById(row.id), branchCommit, completion, subtaskStatus };
}

const coordinatorStatus = id => db.prepare('SELECT status FROM coordinators WHERE id = ?').get(id).status;
const isAncestor = (commit, ref) => {
  try { git(repo, 'merge-base', '--is-ancestor', commit, ref); return true; } catch { return false; }
};

// ── PROOF 1: three subtasks commit locally, never push, all ship, merge integrates ──
test('three coordinator subtasks that commit locally and never push all settle shipped; merge integrates; parent completes', async () => {
  const created = await approvedCoordinator('Three local commits', [
    { title: 'Alpha', prompt: 'Alpha piece.', phase: 1 },
    { title: 'Beta', prompt: 'Beta piece.', phase: 1 },
    { title: 'Gamma', prompt: 'Gamma piece.', phase: 1 },
  ]);
  const commits = [];
  for (const [index, subtaskId] of created.subtaskIds.entries()) {
    const { row } = subtaskRow(subtaskId);
    const commit = agentCommits(row, `piece-${index}.txt`);
    commits.push(commit);
    const exited = await exitSubtask(created.coordinatorId, subtaskId, { commit });
    assert.ok(exited.branchCommit, `sub #${subtaskId} branch commit is verified`);
    assert.equal(exited.branchCommit.branch, `coord-${created.coordinatorId}-sub-${subtaskId}`);
    assert.equal(exited.subtaskStatus, 'completed');
    assert.equal(exited.row.verdict, 'shipped', `q${exited.row.id} settles shipped without publication`);
    assert.equal(exited.row.status, 'completed');
    const reason = JSON.parse(exited.row.terminal_reason);
    assert.equal(reason.state, 'SHIPPED');
    assert.match(reason.headline, new RegExp(`coord-${created.coordinatorId}-sub-${subtaskId}`));
    assert.equal(reason.evidence.coordinatorBranchCommit.commit, commit);
    assert.equal(reason.evidence.coordinatorBranchCommit.branch, `coord-${created.coordinatorId}-sub-${subtaskId}`);
    assert.equal(db.prepare('SELECT status FROM subtasks WHERE id = ?').get(subtaskId).status, 'completed');
    assert.equal(isAncestor(commit, 'master'), false, 'nothing was pushed or integrated by the subtask');
  }
  assert.equal(coordinatorStatus(created.coordinatorId), 'pending_gate2');

  const merged = await callRoute('POST', '/coordinators/:id/merge', { id: String(created.coordinatorId) });
  assert.equal(merged.payload?.success, true, JSON.stringify(merged.payload));
  for (const commit of commits) assert.equal(isAncestor(commit, 'master'), true, `${commit} is integrated by the coordinator merge`);
  assert.equal(coordinatorStatus(created.coordinatorId), 'merged');
});

// ── PROOF 2: settlement unit — coordinator subtask vs ordinary row ──────────
let nextRowId = 792_600;
function insertRunningRow({ coordinatorId = null, commit, reportStatus = 'Shipped' }) {
  const id = ++nextRowId;
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO prompts (id, project, content, status, prompt_number, started_at, created_at,
      reported_commit_hash, commit_verified_hash, report_status, report_seen_at, coordinator_id, initial_head, verdict_write_seq)
    VALUES (?, ?, 'fixture', 'running', ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`)
    .run(id, PROJECT, String(id), now, now, commit, commit, reportStatus, now, coordinatorId, BASE.slice(0, 9));
  return id;
}

function bareCoordinator(title) {
  return queue.createCoordinatorWithSubtasks({
    project: PROJECT, projectPath: repo, title, base_commit: BASE, shared_context: '', warnings: [],
    subtasks: [{ title: 'Only', prompt: 'Only piece.', phase: 1 }],
  }).coordinatorId;
}

test('a coordinator subtask with a branch commit and no publication is shipped; an ordinary row in the same state stays failed', () => {
  const coordinatorId = bareCoordinator('Settlement unit');
  const commit = 'e'.repeat(40);
  const branchCommit = { branch: `coord-${coordinatorId}-sub-243`, commit, baseCommit: BASE };
  const childId = insertRunningRow({ coordinatorId, commit });
  queue.beginCompletionFinalization(childId, {
    processEnded: true, attributedCommit: commit,
    completionEvidence: { publicationConfirmed: false, coordinatorBranchCommit: branchCommit },
  });
  const child = queue.getById(childId);
  assert.equal(child.verdict, 'shipped');
  const childReason = JSON.parse(child.terminal_reason);
  assert.equal(childReason.state, 'SHIPPED');
  assert.match(childReason.headline, new RegExp(`coord-${coordinatorId}-sub-243`));
  assert.match(childReason.headline, new RegExp(commit.slice(0, 12)));
  assert.equal(childReason.evidence.coordinatorBranchCommit.publicationConsulted, false);

  const ordinaryId = insertRunningRow({ coordinatorId: null, commit });
  queue.beginCompletionFinalization(ordinaryId, {
    processEnded: true, attributedCommit: commit,
    completionEvidence: { publicationConfirmed: false, coordinatorBranchCommit: branchCommit },
  });
  assert.equal(queue.getById(ordinaryId).verdict, 'failed', 'branch evidence never settles a non-coordinator row');
});

test('the branch rule preserves the agent\'s own Partial and refuses a launch commit or another coordinator\'s branch', () => {
  const coordinatorId = bareCoordinator('Settlement partial');
  const commit = 'f'.repeat(40);
  const partialId = insertRunningRow({ coordinatorId, commit, reportStatus: 'Partial' });
  queue.beginCompletionFinalization(partialId, {
    processEnded: true, attributedCommit: commit,
    completionEvidence: { publicationConfirmed: false, coordinatorBranchCommit: { branch: `coord-${coordinatorId}-sub-1`, commit, baseCommit: BASE } },
  });
  assert.equal(queue.getById(partialId).verdict, 'partial');
  assert.equal(JSON.parse(queue.getById(partialId).terminal_reason).state, 'PARTIAL');

  const foreignId = insertRunningRow({ coordinatorId, commit });
  queue.beginCompletionFinalization(foreignId, {
    processEnded: true, attributedCommit: commit,
    completionEvidence: { publicationConfirmed: false, coordinatorBranchCommit: { branch: `coord-${coordinatorId + 1000}-sub-1`, commit, baseCommit: BASE } },
  });
  assert.equal(queue.getById(foreignId).verdict, 'failed');

  const launchId = insertRunningRow({ coordinatorId, commit: BASE });
  queue.beginCompletionFinalization(launchId, {
    processEnded: true, attributedCommit: BASE,
    completionEvidence: { publicationConfirmed: false, coordinatorBranchCommit: { branch: `coord-${coordinatorId}-sub-2`, commit: BASE, baseCommit: BASE } },
  });
  assert.notEqual(queue.getById(launchId).verdict, 'shipped');

  assert.equal(settlement.verifyCoordinatorBranchCommit({
    row: { coordinator_id: coordinatorId, content: 'x' },
    branchFacts: { ok: true, branch: `coord-${coordinatorId}-sub-3`, commitHash: 'a'.repeat(40), commits: ['a'.repeat(40)], ahead: 1, baseCommit: BASE },
    attributedCommits: ['b'.repeat(40)],
  }).reason, 'attributed-commit-not-on-subtask-branch', 'a branch commit this run did not make is not credited');
});

// ── PROOF 3: retry-failed re-settles an existing branch commit, no relaunch ──
test('retry-failed re-settles a failed subtask whose branch holds its commit, without relaunch, and the coordinator proceeds to phase 2', async () => {
  const created = await approvedCoordinator('Re-settle on retry', [
    { title: 'Protect the opt-in', prompt: 'First piece.', phase: 1 },
    { title: 'Sibling', prompt: 'Second piece.', phase: 1 },
    { title: 'Phase two', prompt: 'Next piece.', phase: 2 },
  ], { maxRetries: 1 });
  const [failedId, siblingId, phaseTwoId] = created.subtaskIds;

  const sibling = subtaskRow(siblingId).row;
  await exitSubtask(created.coordinatorId, siblingId, { commit: agentCommits(sibling, 'sibling.txt') });

  // The q12573 shape: committed on its branch, reported Partial because the
  // old contract's push was refused, settled failed by publication.
  const failedRow = subtaskRow(failedId).row;
  const failedCommit = agentCommits(failedRow, 'opt-in.txt');
  const legacy = await exitSubtask(created.coordinatorId, failedId, {
    commit: failedCommit, reportStatus: 'Partial', effectiveStatus: 'partial', withBranchRule: false,
  });
  // #7933 — exit settlement now keeps the agent's Partial (rule 5). Rows
  // settled before it carry the publication grade; restore that legacy shape.
  assert.equal(legacy.row.verdict, 'partial');
  const exitReason = JSON.parse(legacy.row.terminal_reason);
  db.prepare(`UPDATE prompts SET verdict = 'failed', status = 'failed', terminal_reason = ? WHERE id = ?`)
    .run(JSON.stringify({ ...exitReason, state: 'FAILED', headline: 'The run ended without a published commit' }), failedRow.id);
  assert.equal(db.prepare('SELECT status FROM subtasks WHERE id = ?').get(failedId).status, 'failed');
  assert.equal(coordinatorStatus(created.coordinatorId), 'blocked_by_failed_subtask');
  const childRowsBefore = db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE coordinator_id = ?').get(created.coordinatorId).n;

  const retried = await callRoute('POST', '/coordinators/:id/retry-failed', { id: String(created.coordinatorId) });
  assert.equal(retried.payload?.success, true, JSON.stringify(retried.payload));
  assert.equal(retried.payload.retriedCount, 0, 'nothing is relaunched');
  assert.equal(retried.payload.resettledCount, 1);
  assert.equal(retried.payload.resettled[0].commit, failedCommit);

  const resettled = subtaskRow(failedId);
  assert.equal(resettled.row.id, failedRow.id, 'the original queue row is re-settled, not replaced');
  // The publication-based transport grade (failed) is corrected to the agent's
  // own word: a landed commit never promotes a reported Partial to Shipped.
  assert.equal(resettled.row.verdict, 'partial');
  assert.equal(retried.payload.resettled[0].verdict, 'partial');
  const reason = JSON.parse(resettled.row.terminal_reason);
  assert.equal(reason.state, 'PARTIAL');
  assert.equal(reason.evidence.coordinatorBranchCommit.branch, `coord-${created.coordinatorId}-sub-${failedId}`);
  assert.equal(reason.evidence.coordinatorBranchCommit.commit, failedCommit);
  assert.equal(resettled.subtask.status, 'completed');
  assert.equal(git(repo, 'merge-base', '--is-ancestor', failedCommit, `feature/coordinator-${created.coordinatorId}`), '', 'the re-settled branch is folded into the integration branch');

  assert.equal(retried.payload.advance?.nextPhaseQueued, 2, JSON.stringify(retried.payload.advance));
  assert.notEqual(coordinatorStatus(created.coordinatorId), 'blocked_by_failed_subtask');
  assert.ok(db.prepare('SELECT queue_entry_id FROM subtasks WHERE id = ?').get(phaseTwoId).queue_entry_id, 'phase 2 is queued');
  const childRowsAfter = db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE coordinator_id = ?').get(created.coordinatorId).n;
  assert.equal(childRowsAfter, childRowsBefore + 1, 'only the phase-2 child is new; the re-settled subtask was not relaunched');
});

test('retry-failed re-settles an unreported publication-failed subtask as shipped', async () => {
  const created = await approvedCoordinator('Re-settle shipped', [
    { title: 'Committed, no report', prompt: 'Only piece.', phase: 1 },
  ], { maxRetries: 1 });
  const [subtaskId] = created.subtaskIds;
  const { row } = subtaskRow(subtaskId);
  const commit = agentCommits(row, 'unreported.txt');
  const legacy = await exitSubtask(created.coordinatorId, subtaskId, {
    commit, reportStatus: null, effectiveStatus: 'failed', withBranchRule: false,
  });
  assert.equal(legacy.row.verdict, 'failed');
  const retried = await callRoute('POST', '/coordinators/:id/retry-failed', { id: String(created.coordinatorId) });
  assert.equal(retried.payload?.resettledCount, 1, JSON.stringify(retried.payload));
  assert.equal(retried.payload.retriedCount, 0);
  assert.equal(subtaskRow(subtaskId).row.verdict, 'shipped');
  assert.equal(coordinatorStatus(created.coordinatorId), 'pending_gate2');
});

test('retry-failed still relaunches a failed subtask whose branch holds no commit', async () => {
  const created = await approvedCoordinator('Relaunch without commit', [
    { title: 'Nothing committed', prompt: 'Only piece.', phase: 1 },
  ], { maxRetries: 3 });
  const [subtaskId] = created.subtaskIds;
  await exitSubtask(created.coordinatorId, subtaskId, { commit: null, reportStatus: 'Failed', effectiveStatus: 'failed' });
  assert.equal(db.prepare('SELECT status FROM subtasks WHERE id = ?').get(subtaskId).status, 'failed');
  const before = subtaskRow(subtaskId).row.id;

  const retried = await callRoute('POST', '/coordinators/:id/retry-failed', { id: String(created.coordinatorId) });
  assert.equal(retried.payload?.success, true, JSON.stringify(retried.payload));
  assert.equal(retried.payload.resettledCount, 0);
  assert.equal(retried.payload.retriedCount, 1);
  assert.notEqual(subtaskRow(subtaskId).row.id, before, 'a new queue row relaunches the subtask');
});

// ── Subtask run contract ───────────────────────────────────────────────────
test('a coordinator subtask is told to commit on its branch and never to push or integrate', () => {
  const prompt = appendCompletionReportRequirement('Do the subtask.', {
    assignedPromptNumber: '7922',
    isolatedWorktreeRun: true,
    coordinatorSubtask: { branch: 'coord-64-sub-243' },
    hasRemote: true,
    canonicalBranch: 'master',
  });
  assert.match(prompt, /STEP 3 — Do not push or integrate\./);
  assert.match(prompt, /`coord-64-sub-243`/);
  assert.match(prompt, /The coordinator merges every subtask branch/);
  assert.doesNotMatch(prompt, /git push/);
  assert.doesNotMatch(prompt, /STEP 3 — Integrate/);
  assert.match(prompt, /STEP 4 — Do NOT write COMPLETION_LOG\.md/);
  // Ordinary isolated runs keep the push step.
  assert.match(buildStepThreeIntegration({ isolatedWorktreeRun: true, hasRemote: true, canonicalBranch: 'master' }), /git push origin HEAD:master/);
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /coordinatorSubtask: lifecycleMode === 'coordinator-subtask'/);
});

// ── Prompt-number ledger gate ──────────────────────────────────────────────
test('the ledger gate refuses a queue-owned subtask number on every branch', () => {
  const commits = [{ hash: 'ef24194aeabeaa0878c89c2c6147a29e14d94d57', subject: '[Orbit] Prompt #7922 — require native confirmation' }];
  const assignments = [{ assignment_id: 'a1', project: 'orbit', canonical_number: 7922, queue_row_id: 12573, state: 'assigned' }];
  const promptRows = [{ id: 12573, prompt_number: '7922', status: 'running', metadata: '{}', coordinator_id: 64, subtask_id: 243 }];
  for (const branch of ['coord-64-sub-243', 'master', 'coord-64-sub-244']) {
    const failures = validatePromptNumberPush({ commits, assignments, promptRows, branch });
    assert.equal(failures[0]?.kind, 'coordinator-subtask-push-refused', branch);
    assert.match(failures[0]?.message || '', /coordinator merge is the integration path/);
  }
  const explicitlyBound = validatePromptNumberPush({
    commits,
    assignments: [{ ...assignments[0], bound_commit_hash: commits[0].hash }],
    promptRows,
    branch: 'coord-64-sub-243',
    commitHash: commits[0].hash,
  });
  assert.equal(explicitlyBound[0]?.kind, 'coordinator-subtask-push-refused');
});

// ── A row without a section never takes the board down ─────────────────────
test('an item without a section renders under Needs attention and does not throw', () => {
  const context = vm.createContext({ console: { ...console, warn: () => {} } });
  context.globalThis = context;
  vm.runInContext(readFileSync(new URL('../src/modules/pipeline-item-contract.js', import.meta.url), 'utf8'), context);
  vm.runInContext(readFileSync(new URL('../src/modules/pipeline-store.js', import.meta.url), 'utf8'), context);
  const store = context.OrbitPipelineStore;
  const failedWithoutSection = { queueRowId: 12573, renderKey: 'queue:12573', status: 'failed', verdict: 'failed', project: 'orbit' };
  const presentation = store.derivePresentation(failedWithoutSection);
  assert.equal(presentation.section, 'needs-attention');
  assert.equal(presentation.sectionUnresolved, true);
  const state = store.reducePipeline(store.createPipelineState(), { type: 'POLL_SNAPSHOT', items: [failedWithoutSection] });
  const lane = store.selectSectionViewModels(state, store.createOverlayState(), 'needs-attention');
  assert.equal(lane.some(model => model.renderKey === 'queue:12573'), true);
  const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  assert.match(pipelineSource, /data-rp-section-unresolved/);
  assert.match(pipelineSource, />section unresolved</);
});

test('live queue events carry a server-authored section', () => {
  const failed = normalizeQueueProjectionTransition(
    { type: 'queue:changed', id: 12573, status: 'failed' },
    { id: 12573, project: 'orbit', status: 'failed', verdict: 'failed', prompt_number: '7922' },
  );
  assert.equal(failed.section, 'history');
  const running = normalizeQueueProjectionTransition({ type: 'queue:changed', id: 7, status: 'running' }, { id: 7, project: 'orbit', status: 'running' });
  assert.equal(running.section, 'running');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'latin1');
  assert.match(dashboard, /updates\.section = canonicalEvent\.section \?\? e\.section/);
});
