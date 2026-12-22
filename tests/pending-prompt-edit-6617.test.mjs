import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const testRoot = join(repoRoot, '.orbit', 'tmp', `prompt-edit-6617-${randomUUID()}`);
const orbitDir = join(testRoot, 'orbit-config');
const projectRoot = join(testRoot, 'project');
const project = `edit-${randomUUID().slice(0, 8)}`;

mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(orbitDir, 'config.json'), JSON.stringify({
  settings: { nodeName: 'PromptEditTestNode' },
  projects: {
    [project]: {
      path: projectRoot,
      completion_log: 'COMPLETION_LOG.md',
      settings: { dispatchWithoutHumanApproval: false },
    },
  },
}, null, 2));

process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

const queue = await import('../src/queue.js');
const { scheduleFreshPromptEditReview } = await import('../src/prompt-review-flow.js');
await queue.initQueue();
const { createDeepReviewStore } = await import('../src/prompt-review-store.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const { nativeConfigAuthority } = await import('../src/config.js');
const native = createNativeApprovalService({ db: queue.getDb(), configAuthority: nativeConfigAuthority,
  confirmNative: async () => true });
const approveFixtureRow = rowId => native.execute(native.prepare({ action: 'approve', project, rowIds: [rowId] }));
const coordinatorId = Number(queue.getDb().prepare(`
  INSERT INTO coordinators (project, title, status)
  VALUES (?, 'Prompt edit test coordinator', 'pending_gate1')
`).run(project).lastInsertRowid);

let nextNumber = 66170;
function promptContent(number, title = 'Pending edit', dependsOn = null) {
  return [
    `[Orbit] Prompt #${number} — ${title}`,
    'complexity: medium',
    ...(dependsOn == null ? [] : [`depends_on: ${dependsOn}`]),
    '',
    'Perform the bounded task.',
  ].join('\n');
}

function createRow(status = 'pending_approval', options = {}) {
  const number = String(options.number || nextNumber++);
  const content = options.content || promptContent(number, options.title, options.dependsOn);
  const id = queue.enqueue(
    project,
    content,
    options.metadata || { retained: true, coordinatorLinks: ['alpha'] },
    status,
    options.model || 'gpt-test',
  );
  queue.getDb().prepare(`
    UPDATE prompts
       SET prompt_number = ?, expected_outcome = 'file_write', outcome_paths = ?,
           sandbox = 'isolated', expected_worktree = ?, retry_of_queue_id = ?, coordinator_id = ?
     WHERE id = ?
  `).run(number, JSON.stringify(['src/retained.js']), `.worktrees/sessions/test-${id}`, id, coordinatorId, id);
  return { id, number, content: queue.getById(id).content };
}

function edit(row, replacement, overrides = {}) {
  return queue.editPendingPrompt({
    id: row.id,
    project,
    content: replacement,
    expectedContentHash: queue.pendingPromptContentHash(queue.getById(row.id).content),
    actor: 'mcp-token:test',
    actingNode: { nodeId: 'node-6617', nodeLabel: 'PromptEditTestNode', platform: 'win32' },
    surface: 'mcp',
    freshReviewScheduled: true,
    ...overrides,
  });
}

test('retained integration uses canonical edit transaction and requires durable approval before closing', async () => {
  const row = createRow();
  const db = queue.getDb();
  const store = createDeepReviewStore(db, { editPrompt: input => { const edited = queue.editPendingPrompt(input); assert.equal(edited.ok, true, JSON.stringify(edited)); return edited; } });
  const session = store.start({ promptId: row.id, runnerId: 'anthropic-review-api', model: 'claude-test', authSource: 'byok_api' }).session;
  store.bindAgentSession(session.id, 'real-queue-session');
  const baseHash = queue.pendingPromptContentHash(row.content);
  const review = store.claimTurn(session.id, { actionKey: 'review', kind: 'review', baseHash });
  store.recordReview(session.id, review.turn.id, { reviewedContentHash: baseHash, verdict: 'NEEDS_CHANGES', findings: [{ id: 'f1', message: 'Missing verification', evidence: 'Task omits a check', correction: 'Add verification' }] });
  const integration = store.claimTurn(session.id, { actionKey: 'accept', kind: 'integration', baseHash });
  const result = { baseContentHash: baseHash, integrationNonce: integration.turn.id,
    finalPrompt: row.content + '\nVerify the expected outcome.', integratedFindingIds: ['f1'], unresolvedFindingIds: [], summary: 'Added verification.' };
  const receipt = store.integrate(session.id, result);
  assert.deepEqual(store.integrate(session.id, result), receipt);
  assert.equal(queue.getById(row.id).status, 'pending_approval');
  assert.equal(queue.getById(row.id).prompt_number, row.number);
  assert.throws(() => store.close(session.id, 'approved'), /PROMPT_APPROVAL_NOT_DURABLE/);
  const approved = await approveFixtureRow(row.id);
  assert.equal(approved.ok, true, JSON.stringify(approved));
  assert.equal(store.close(session.id, 'approved').state, 'closing');
  assert.equal(store.closed(session.id), true);
});

test('new queue entry keeps its created marker through canonical event projection', () => {
  const events = [];
  queue.setQueueBroadcaster(event => events.push(event));
  try {
    const row = createRow();
    const created = events.find(event => Number(event.id) === Number(row.id));
    assert.equal(created?.created, true);
  } finally { queue.setQueueBroadcaster(null); }
});

test('pending_approval replacement keeps row identity and metadata while invalidating stale evidence', async () => {
  const row = createRow();
  const approved = await approveFixtureRow(row.id);
  assert.equal(approved.ok, true);
  queue.getDb().prepare(`UPDATE prompts SET review_reconcile_original = ?, review_skipped = 1 WHERE id = ?`)
    .run('stale reconciliation', row.id);
  const before = queue.getById(row.id);
  const beforeCount = queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count;
  const replacement = promptContent('99999', 'Replacement content');

  const result = edit(row, replacement);

  assert.equal(result.ok, true);
  assert.equal(result.edited, true);
  assert.equal(result.rowId, row.id);
  assert.equal(result.promptNumber, row.number);
  assert.equal(result.previousContentRevision, 0);
  assert.equal(result.currentContentRevision, 1);
  assert.equal(result.status, 'pending_approval');
  assert.equal(result.freshReviewScheduled, false);
  assert.match(result.content, new RegExp(`Prompt #${row.number}\\b`));
  assert.doesNotMatch(result.content, /Prompt #99999\b/);
  assert.equal(queue.getDb().prepare('SELECT COUNT(*) AS count FROM prompts').get().count, beforeCount);

  const after = queue.getById(row.id);
  assert.equal(after.id, before.id);
  assert.equal(after.prompt_number, before.prompt_number);
  assert.equal(after.project, before.project);
  assert.equal(after.model, before.model);
  assert.equal(after.expected_outcome, before.expected_outcome);
  assert.equal(after.outcome_paths, before.outcome_paths);
  assert.equal(after.sandbox, before.sandbox);
  assert.equal(after.expected_worktree, before.expected_worktree);
  assert.equal(after.retry_of_queue_id, before.retry_of_queue_id);
  assert.equal(after.coordinator_id, before.coordinator_id);
  assert.deepEqual(after.metadata, before.metadata);
  assert.equal(after.review_ack, 0);
  assert.equal(after.review_skipped, 0);
  assert.equal(after.review_reconcile_original, null);
  assert.equal(after.approval_receipt_id, null);
  assert.equal(after.approval_subject_hash, null);
  assert.equal(after.pre_approved, 0);
  assert.ok(result.invalidatedEvidence.includes('approval_receipt_id'));
  assert.ok(result.invalidatedEvidence.includes('review_ack'));

  const receipts = queue.getDb().prepare(
    'SELECT event_type FROM queue_approval_receipts WHERE queue_row_id = ? ORDER BY approved_at, id',
  ).all(row.id);
  assert.equal(receipts.at(-1).event_type, 'revoked');
  const audit = queue.getDb().prepare(
    'SELECT * FROM prompt_content_revisions WHERE queue_row_id = ? ORDER BY revision DESC LIMIT 1',
  ).get(row.id);
  assert.equal(audit.prompt_number, row.number);
  assert.equal(audit.actor, 'mcp-token:test');
  assert.equal(JSON.parse(audit.acting_node).nodeId, 'node-6617');
  assert.equal(audit.previous_hash, result.previousContentHash);
  assert.equal(audit.current_hash, result.currentContentHash);
  assert.equal(audit.change_mode, 'replace');
});

test('all explicitly safe statuses edit in place and claimable/terminal statuses are named refusals', () => {
  for (const status of ['pending', 'pending_review', 'pending_approval', 'staged', 'staged-approved', 'waiting']) {
    const row = createRow(status);
    const result = edit(row, promptContent(row.number, `edited from ${status}`), { freshReviewScheduled: false });
    assert.equal(result.ok, true, status);
    assert.equal(result.status, 'pending_approval', status);
    assert.equal(queue.getById(row.id).id, row.id, status);
  }

  const retrying = createRow('retrying');
  const retryResult = edit(retrying, promptContent(retrying.number, 'retry refused'));
  assert.equal(retryResult.ok, false);
  assert.equal(retryResult.code, 'PROMPT_STATUS_NOT_EDITABLE');

  const running = createRow('running');
  const runningResult = edit(running, promptContent(running.number, 'running refused'));
  assert.equal(runningResult.code, 'RUNNING_PROMPT_REPLACEMENT_FORBIDDEN');
  const amendment = queue.appendRunningPromptAmendment(running.id, {
    timestamp: '2026-08-24T00:00:00.000Z',
    actor: 'operator',
    text: 'Keep the live append-only behavior.',
  });
  assert.equal(amendment.ok, true);
  assert.match(queue.getById(running.id).content, /Keep the live append-only behavior/);

  const terminal = createRow('completed');
  const terminalResult = edit(terminal, promptContent(terminal.number, 'terminal refused'));
  assert.equal(terminalResult.code, 'TERMINAL_PROMPT_EDIT_FORBIDDEN');
});

test('stale compare-and-swap loses without mutating content or lifecycle', () => {
  const row = createRow('pending_approval');
  const before = queue.getById(row.id);
  const result = edit(row, promptContent(row.number, 'stale replacement'), {
    expectedContentHash: '0'.repeat(64),
  });
  const after = queue.getById(row.id);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONTENT_REVISION_CONFLICT');
  assert.equal(result.currentContentHash, queue.pendingPromptContentHash(before.content));
  assert.equal(after.content, before.content);
  assert.equal(after.status, before.status);
  assert.equal(queue.getPromptContentRevision(row.id), 0);
});

test('strict dependency validation, project validation, clearing, and cycles remain fail closed', () => {
  const malformed = createRow('pending_approval');
  const malformedResult = edit(malformed, `${promptContent(malformed.number)}\ndepends_on: #7 (foundation)`);
  assert.equal(malformedResult.ok, false);
  assert.equal(malformedResult.code, 'INVALID_DEPENDENCY_DECLARATION');

  const unknown = createRow('pending_approval');
  const unknownResult = edit(unknown, promptContent(unknown.number, 'unknown project', 'missing-project#7'));
  assert.equal(unknownResult.ok, false);
  assert.match(unknownResult.error, /Unknown depends_on project slug/);

  const cleared = createRow('pending_approval', { dependsOn: '#7' });
  assert.equal(queue.getById(cleared.id).depends_on, '7');
  const clearedResult = edit(cleared, promptContent(cleared.number, 'dependency cleared'));
  assert.equal(clearedResult.ok, true);
  assert.equal(queue.getById(cleared.id).depends_on, null);

  const parent = createRow('pending_approval', { number: 70001 });
  const child = createRow('pending_approval', { number: 70002, dependsOn: '#70001' });
  const cycleResult = edit(parent, promptContent(parent.number, 'cycle', '#70002'));
  assert.equal(cycleResult.ok, false);
  assert.equal(cycleResult.code, 'CIRCULAR_DEPENDENCY');
  assert.equal(queue.getById(child.id).depends_on, '70001');
});

test('identical replacement is idempotent and creates no review or audit churn', () => {
  const row = createRow('pending_approval');
  const current = queue.getById(row.id);
  const result = edit(row, current.content);
  assert.equal(result.ok, true);
  assert.equal(result.edited, false);
  assert.equal(result.idempotent, true);
  assert.equal(result.freshReviewScheduled, false);
  assert.equal(queue.getPromptContentRevision(row.id), 0);
  assert.equal(queue.getById(row.id).status, 'pending_approval');
});

test('editing never starts another review, even when an older caller requests one', async () => {
  const row = createRow('pending_approval');
  const result = edit(row, promptContent(row.number, 'fresh review replacement'));
  const events = [];
  const scheduled = scheduleFreshPromptEditReview({
    editResult: result,
    content: result.content,
    project,
    reviewPlan: {
      reviewCfg: { enabled: true, modes: { medium: 'auto' } },
      lowPromptEscalated: false,
      policy: { shouldRunReview: true },
    },
    callGeminiReview: async () => { assert.fail('An edit must not purchase a review'); },
    queueUpdateStatus: queue.updateStatus,
    updatePromptReview: queue.updatePromptReview,
    broadcastDeployEvent: event => events.push(event),
    getQueueEntry: queue.getById,
  });
  assert.equal(scheduled, false);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  const reviewed = queue.getById(row.id);
  assert.equal(reviewed.status, 'pending_approval');
  assert.equal(reviewed.review_verdict, null);
  assert.equal(reviewed.approval_receipt_id, null);
  assert.equal(reviewed.pre_approved, 0);
  assert.equal(queue.dequeueById(row.id), null);
  assert.equal(events.length, 0);
});

test('dashboard and MCP adapters share the queue authority and dashboard sends CAS state', () => {
  const routesSource = readFileSync(join(repoRoot, 'src', 'routes', 'queue.js'), 'utf8');
  const mcpSource = readFileSync(join(repoRoot, 'src', 'mcp-server.js'), 'utf8');
  const dashboardSource = readFileSync(join(repoRoot, 'src', 'dashboard.html'), 'utf8');
  assert.match(routesSource, /queueEditPendingPrompt\(\{/);
  assert.match(mcpSource, /name === 'orbit_edit_prompt'[\s\S]*queueEditPendingPrompt\(\{/);
  assert.match(mcpSource, /name === 'orbit_amend_prompt'[\s\S]*injectPromptAmendment/);
  assert.match(dashboardSource, /expected_content_hash: expectedContentHash/);
  assert.match(dashboardSource, /crypto\.subtle\.digest\('SHA-256'/);
});
