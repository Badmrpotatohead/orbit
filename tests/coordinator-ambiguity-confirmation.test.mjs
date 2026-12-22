import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const testRoot = join(tmpdir(), `orbit-coord-ambiguity-${randomUUID()}`);
const orbitDir = join(testRoot, 'orbit-config');
const projectRoot = join(testRoot, 'project');
const project = `coord-amb-${randomUUID()}`;

mkdirSync(orbitDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = orbitDir;

writeFileSync(
  join(orbitDir, 'config.json'),
  JSON.stringify({
    settings: { requireQueueApproval: false, requirePromptReview: false },
    projects: {
      [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' },
    },
  }, null, 2),
  'utf8',
);

process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best effort */ }
});

const {
  COORDINATOR_AMBIGUITY_MESSAGE,
  COORDINATOR_HEADER_WITHOUT_STRUCTURE_MESSAGE,
  ERR_COORDINATOR_AMBIGUITY,
  coordinatorConfirmationRecipe,
  hasCoordinatorHeader,
  hasCoordinatorDirective,
  shouldHoldForCoordinatorConfirmation,
  stripCoordinatorHeader,
} = await import('../src/coordinator-ambiguity.js');
const { parseCoordinatorPrompt } = await import('../src/coordinator-prompt-parser.js');
const { hashRevisionContent } = await import('../src/clean-worktree-requirement-resolver.js');
const queue = await import('../src/queue.js');
await queue.initQueue();

function validCoordinatorPrompt() {
  return `[Orbit] Prompt #NEXT — valid coordinator
coordinator: true
complexity: high

## Phase 1:
**Subtask 1 — Build A**
Do A.

## Phase 2:
**Subtask 1 — Build B**
Do B.`;
}

function headerNoStructurePrompt() {
  return `[Orbit] Prompt #NEXT — accidental coordinator
coordinator: true
complexity: high

Implement a normal single-agent fix.`;
}

function promptWithComplexity(complexity) {
  return [
    '[Orbit] Prompt #NEXT — Coordinator: accidental title route',
    'coordinator: true',
    `complexity: ${complexity}`,
    '',
    'Implement a normal single-agent fix.',
  ].join('\n');
}

function dbRow(id) {
  return queue.getDb().prepare(`
    SELECT id, status, content, metadata, started_at, launch_state, launch_attempt_id, claimed_by
    FROM prompts
    WHERE id = ?
  `).get(id);
}

function processCountForRow(id) {
  return queue.getDb().prepare('SELECT COUNT(*) AS c FROM agent_cli_processes WHERE queue_row_id = ?').get(id).c;
}

function assertNoLaunchForRow(id) {
  const row = dbRow(id);
  assert.notEqual(row.status, 'running');
  assert.notEqual(row.status, 'launching');
  assert.equal(row.started_at, null);
  assert.equal(row.launch_state, null);
  assert.equal(row.launch_attempt_id, null);
  assert.equal(row.claimed_by, null);
  assert.equal(processCountForRow(id), 0, 'confirmation must not create an agent process record');
  const metadata = row.metadata ? JSON.parse(row.metadata) : {};
  assert.equal(metadata.launchPid, undefined);
  assert.equal(metadata.launchSessionId, undefined);
}

test('coordinator: true with no phase structure requires existing ambiguity confirmation shape', () => {
  const result = shouldHoldForCoordinatorConfirmation(headerNoStructurePrompt());
  assert.equal(result, true);
  assert.equal(hasCoordinatorHeader(headerNoStructurePrompt()), true);
  assert.equal(ERR_COORDINATOR_AMBIGUITY, 'ERR_COORDINATOR_AMBIGUITY');
  assert.match(COORDINATOR_HEADER_WITHOUT_STRUCTURE_MESSAGE, /## Phase 1:/);
  assert.match(COORDINATOR_HEADER_WITHOUT_STRUCTURE_MESSAGE, /Subtask 1/);
  assert.match(COORDINATOR_HEADER_WITHOUT_STRUCTURE_MESSAGE, /confirm-as-standard/);
  assert.match(COORDINATOR_HEADER_WITHOUT_STRUCTURE_MESSAGE, /do not resubmit/i);
  assert.doesNotMatch(COORDINATOR_HEADER_WITHOUT_STRUCTURE_MESSAGE, /LLM decomposition/i);
});

test('coordinator: true with parseable phase structure bypasses confirmation', () => {
  const parsed = parseCoordinatorPrompt(validCoordinatorPrompt());
  assert.ok(parsed, 'existing short-circuit parser accepts the fixture');
  assert.equal(parsed.subtasks.length, 2);
  assert.equal(shouldHoldForCoordinatorConfirmation(validCoordinatorPrompt()), false);
});

test('topical coordinator mentions do not ask for a routing answer', () => {
  const content = `[Orbit] Prompt #NEXT — fix queue wording
complexity: low

This mentions coordinator in body prose but is not a coordinator job.`;
  assert.equal(hasCoordinatorHeader(content), false);
  assert.equal(hasCoordinatorDirective(content), false);
  assert.equal(shouldHoldForCoordinatorConfirmation(content), false);
});

test('directive-position coordinator intent without structure still asks', () => {
  const content = `[Orbit] Prompt #NEXT — parallel implementation
complexity: high

Run this prompt as a coordinator across the listed workstreams.`;
  assert.equal(hasCoordinatorHeader(content), false);
  assert.equal(hasCoordinatorDirective(content), true);
  assert.equal(shouldHoldForCoordinatorConfirmation(content), true);
  assert.match(COORDINATOR_AMBIGUITY_MESSAGE, /confirm-as-standard/);
  assert.match(COORDINATOR_AMBIGUITY_MESSAGE, /confirm-as-coordinator/);
  assert.match(COORDINATOR_AMBIGUITY_MESSAGE, /cancel/);
  assert.match(COORDINATOR_AMBIGUITY_MESSAGE, /do not resubmit/i);
});

test('row 9089 title/body scenario is topical and does not ask', () => {
  const content = `[Orbit] Prompt #5138 — Coordinator mode: enlarge tiny tier selector hit target on phase cards
complexity: low

In Coordinator mode (src/modules/coordinator.js), each phase card shows a complexity badge. Increase the clickable hit area.`;
  assert.equal(hasCoordinatorDirective(content), false);
  assert.equal(shouldHoldForCoordinatorConfirmation(content), false);
});

test('confirmation recipe is copy-pasteable and carries the exact row id', () => {
  const recipe = coordinatorConfirmationRecipe('orbit', 9089);
  assert.equal(recipe.confirm_id, 9089);
  assert.equal(recipe.standard.arguments.confirm_id, 9089);
  assert.equal(recipe.standard.arguments.confirmation_action, 'confirm-as-standard');
  assert.equal(recipe.coordinator.arguments.confirmation_action, 'confirm-as-coordinator');
  assert.match(recipe.standard.call, /orbit_queue_prompt\(\{ project: "orbit", confirm_id: 9089, confirmation_action: "confirm-as-standard" \}\)/);
  assert.match(recipe.coordinator.call, /confirmation_action: "confirm-as-coordinator"/);
});

test('malformed phase prose does not bypass confirmation', () => {
  const malformed = [
    `[Orbit] Prompt #NEXT — missing colon`,
    'coordinator: true',
    'complexity: high',
    '',
    'Phase 1',
    '**Subtask 1 — Build A**',
    'Do A.',
  ].join('\n');
  const wordPhase = [
    `[Orbit] Prompt #NEXT — word phase`,
    'coordinator: true',
    'complexity: high',
    '',
    '## Phase One:',
    '**Subtask 1 — Build A**',
    'Do A.',
  ].join('\n');
  const prose = [
    `[Orbit] Prompt #NEXT — prose phase`,
    'coordinator: true',
    'complexity: high',
    '',
    'This Phase 1 plan has no real subtask structure.',
  ].join('\n');

  assert.equal(parseCoordinatorPrompt(malformed), null);
  assert.equal(parseCoordinatorPrompt(wordPhase), null);
  assert.equal(parseCoordinatorPrompt(prose), null);
  assert.equal(shouldHoldForCoordinatorConfirmation(malformed), true);
  assert.equal(shouldHoldForCoordinatorConfirmation(wordPhase), true);
  assert.equal(shouldHoldForCoordinatorConfirmation(prose), true);
});

test('stripCoordinatorHeader removes only top-header coordinator routing signals', () => {
  const content = [
    '[Orbit] Prompt #NEXT — Coordinator: accidental title route',
    'coordinator: true',
    'complexity: high',
    'requestCoordinator: true',
    'coordinatorMode: force',
    '',
    'Keep this body coordinator mention.',
    '```',
    'coordinator: true',
    '```',
  ].join('\n');

  const stripped = stripCoordinatorHeader(content);
  assert.equal(stripped, [
    '[Orbit] Prompt #NEXT — accidental title route',
    'complexity: high',
    '',
    'Keep this body coordinator mention.',
    '```',
    'coordinator: true',
    '```',
  ].join('\n'));
});

test('confirm-as-coordinator holds at dashboard approval with original content intact', () => {
  const original = headerNoStructurePrompt();
  const enqueued = queue.assignAndEnqueue(
    project,
    original,
    { coordinatorAmbiguity: true, coordinatorAmbiguityKind: 'header_without_structure' },
    'pending_confirmation',
  );

  const confirmed = queue.confirmPendingPrompt(enqueued.id, { mode: 'coordinator' });
  assert.equal(confirmed.ok, true);

  const row = queue.getDb().prepare('SELECT status, content FROM prompts WHERE id = ?').get(enqueued.id);
  assert.equal(row.status, 'pending_approval');
  assert.equal(row.content, enqueued.content);
  const typed = queue.getDb().prepare('SELECT coordinator_answer, coordinator_confirmation_action_id FROM prompts WHERE id = ?').get(enqueued.id);
  assert.equal(typed.coordinator_answer, 1);
  assert.ok(typed.coordinator_confirmation_action_id);
  assertNoLaunchForRow(enqueued.id);
  assert.equal(queue.dequeue(project), null, 'confirmed coordinator prompt must not be claimable before dashboard approval');
});

test('confirm-as-standard strips coordinator routing content and metadata before dashboard approval', () => {
  const original = [
    '[Orbit] Prompt #NEXT — Coordinator: accidental title route',
    'coordinator: true',
    'complexity: high',
    'queueCoordinator: true',
    'coordinatorMode: force',
    '',
    'Keep this body coordinator mention.',
    '```',
    'coordinator: true',
    '```',
  ].join('\n');

  const enqueued = queue.assignAndEnqueue(
    project,
    original,
    {
      coordinatorAmbiguity: true,
      coordinatorAmbiguityKind: 'header_without_structure',
      coordinatorMode: 'force',
      queueCoordinator: true,
      requestCoordinator: true,
      keepMe: 'yes',
    },
    'pending_confirmation',
  );

  const confirmed = queue.confirmPendingPrompt(enqueued.id, { mode: 'standard' });
  assert.equal(confirmed.ok, true);

  const row = queue.getDb().prepare('SELECT status, content, metadata, coordinator_answer, coordinator_confirmation_action_id FROM prompts WHERE id = ?').get(enqueued.id);
  const metadata = JSON.parse(row.metadata);
  assert.equal(row.status, 'pending_approval');
  const expectedContent = [
    enqueued.content.split(/\r?\n/, 1)[0].replace(/Coordinator:\s*/i, ''),
    'complexity: high',
    '',
    'Keep this body coordinator mention.',
    '```',
    'coordinator: true',
    '```',
  ].join('\n');
  assert.equal(row.content, expectedContent);
  assert.equal(metadata.keepMe, 'yes');
  assert.equal(metadata.coordinatorAmbiguity, undefined);
  assert.equal(metadata.coordinatorAmbiguityKind, undefined);
  assert.equal(metadata.coordinatorMode, undefined);
  assert.equal(metadata.queueCoordinator, undefined);
  assert.equal(metadata.requestCoordinator, undefined);
  assert.equal(metadata.coordinatorAnswer, false);
  assert.equal(metadata.coordinatorConfirmationAction, 'confirm-as-standard');
  assert.equal(row.coordinator_answer, 0);
  const action = queue.getDb().prepare('SELECT * FROM prompt_confirmation_actions WHERE id = ?').get(row.coordinator_confirmation_action_id);
  assert.equal(action.action, 'confirm-as-standard');
  assert.equal(action.coordinator_answer, 0);
  const transition = queue.getPromptStateTransitions(enqueued.id)
    .find((entry) => entry.from_status === 'pending_confirmation' && entry.to_status === 'pending_approval');
  assert.equal(transition.actor, 'confirmation-reply');
  assert.equal(transition.source, 'confirmation-reply');
  assert.equal(transition.confirmation_action_id, row.coordinator_confirmation_action_id);
  assertNoLaunchForRow(enqueued.id);
  assert.equal(queue.dequeue(project), null, 'confirmed standard prompt must not be claimable before dashboard approval');
});

test('confirm-as-standard is complexity-independent and never creates launch state', () => {
  for (const complexity of ['low', 'medium', 'high']) {
    const enqueued = queue.assignAndEnqueue(
      project,
      promptWithComplexity(complexity),
      { coordinatorAmbiguity: true, coordinatorAmbiguityKind: 'header_without_structure' },
      'pending_confirmation',
    );

    const confirmed = queue.confirmPendingPrompt(enqueued.id, { mode: 'standard' });
    assert.equal(confirmed.ok, true);
    assert.equal(dbRow(enqueued.id).status, 'pending_approval', `${complexity} confirmation must await approval`);
    assertNoLaunchForRow(enqueued.id);
    assert.equal(queue.dequeue(project), null, `${complexity} confirmation must not be runner-claimable`);
  }
});

test('cancel resolves the pending row in place with an auditable terminal transition', () => {
  const enqueued = queue.assignAndEnqueue(
    project,
    headerNoStructurePrompt(),
    { coordinatorAmbiguity: true, coordinatorAmbiguityKind: 'header_without_structure' },
    'pending_confirmation',
  );

  const cancelled = queue.confirmPendingPrompt(enqueued.id, { mode: 'cancel', source: 'test' });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.status, 'cancelled');
  assertNoLaunchForRow(enqueued.id);
  const row = queue.getDb().prepare('SELECT status, completed_at, terminal_reason FROM prompts WHERE id = ?').get(enqueued.id);
  assert.equal(row.status, 'cancelled');
  assert.ok(row.completed_at);
  assert.equal(JSON.parse(row.terminal_reason).state, 'CANCELLED');
  const transitions = queue.getPromptStateTransitions(enqueued.id);
  assert.ok(transitions.some((entry) => entry.from_status === 'pending_confirmation' && entry.to_status === 'cancelled'));
  assert.equal(queue.approvePrompt(enqueued.id).ok, false, 'cancelled confirmation cannot later be approved');
});

test('unanswered pending_confirmation times out cancelled and is never launched', () => {
  const enqueued = queue.assignAndEnqueue(
    project,
    headerNoStructurePrompt(),
    { coordinatorAmbiguity: true, coordinatorAmbiguityKind: 'header_without_structure' },
    'pending_confirmation',
  );
  queue.getDb().prepare("UPDATE prompts SET created_at = datetime('now', '-1 hour') WHERE id = ?").run(enqueued.id);

  const expired = queue.expirePendingConfirmations({ timeoutMs: 1 });
  assert.ok(expired.ids.includes(enqueued.id));
  assert.equal(dbRow(enqueued.id).status, 'cancelled');
  assertNoLaunchForRow(enqueued.id);
  assert.equal(queue.dequeueById(enqueued.id), null);
  assert.equal(queue.approvePrompt(enqueued.id).ok, false);
});

test('clean-worktree confirmation expiry records shared-worktree resolution instead of cancelling', () => {
  const content = 'Require a clean repository because for safety.';
  const enqueued = queue.assignAndEnqueue(project, content, {}, 'pending_confirmation');
  const revisionId = `user_${hashRevisionContent(enqueued.content).slice(0, 24)}`;
  queue.getDb().prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify({
    cleanWorktreeGate: { outcome: 'BLOCKED_NEEDS_USER_RESOLUTION', sourceRevisionId: revisionId },
  }), enqueued.id);
  queue.getDb().prepare("UPDATE prompts SET created_at = datetime('now', '-1 hour') WHERE id = ?").run(enqueued.id);

  const expired = queue.expirePendingConfirmations({ timeoutMs: 30_000 });
  assert.ok(expired.ids.includes(enqueued.id));
  const row = dbRow(enqueued.id);
  const metadata = JSON.parse(row.metadata);
  assert.equal(row.status, 'pending');
  assert.equal(metadata.cleanWorktreeResolutionRecord.cleanWorktreeResolution, 'user-approved-ignore-unjustified-gate');
  assert.equal(typeof metadata.cleanWorktreeTimeoutDefaultedAt, 'string');
  queue.updateStatus(enqueued.id, 'cancelled', 'test cleanup');
});

test('generic reconciliation cannot promote pending_confirmation and leaves state and typing unchanged', () => {
  const enqueued = queue.assignAndEnqueue(
    project,
    headerNoStructurePrompt(),
    { coordinatorAmbiguity: true, coordinatorAmbiguityKind: 'header_without_structure' },
    'pending_confirmation',
  );

  queue.updateStatus(enqueued.id, 'running');
  const row = queue.getDb().prepare('SELECT status, coordinator_answer, coordinator_confirmation_action_id FROM prompts WHERE id = ?').get(enqueued.id);
  assert.equal(row.status, 'pending_confirmation');
  assert.equal(row.coordinator_answer, null);
  assert.equal(row.coordinator_confirmation_action_id, null);
  assertNoLaunchForRow(enqueued.id);
});

test('DB state invariant rejects a direct promoter and preserves pending state and typing', () => {
  const enqueued = queue.assignAndEnqueue(
    project,
    headerNoStructurePrompt(),
    { coordinatorAmbiguity: true, coordinatorAmbiguityKind: 'header_without_structure' },
    'pending_confirmation',
  );
  assert.throws(
    () => queue.getDb().prepare("UPDATE prompts SET status = 'pending_approval', coordinator_answer = 1 WHERE id = ?").run(enqueued.id),
    /ERR_COORDINATOR_CONFIRMATION_REQUIRED/,
  );
  const row = queue.getDb().prepare('SELECT status, coordinator_answer, coordinator_confirmation_action_id FROM prompts WHERE id = ?').get(enqueued.id);
  assert.equal(row.status, 'pending_confirmation');
  assert.equal(row.coordinator_answer, null);
  assert.equal(row.coordinator_confirmation_action_id, null);
  assert.throws(
    () => queue.getDb().prepare("UPDATE prompts SET status = 'cancelled', coordinator_answer = 1 WHERE id = ?").run(enqueued.id),
    /cancellation cannot assign coordinator typing/,
  );
});

test('duplicate guard returns exact and highly similar pending confirmation twins', () => {
  const original = headerNoStructurePrompt();
  const enqueued = queue.assignAndEnqueue(
    project,
    original,
    { coordinatorAmbiguity: true, coordinatorAmbiguityKind: 'header_without_structure' },
    'pending_confirmation',
  );

  const exact = queue.findPendingConfirmationTwin(project, original.replace('#NEXT', '#999'));
  assert.equal(exact.id, enqueued.id);
  assert.equal(exact.similarity, 1);

  const similar = queue.findPendingConfirmationTwin(project, original.replace('normal single-agent fix', 'normal single-agent queue fix'));
  assert.equal(similar.id, enqueued.id);
  assert.ok(similar.similarity >= 0.92);
});

test('operator commit records a distinct superseded outcome and transition', () => {
  const enqueued = queue.assignAndEnqueue(
    project,
    '[Orbit] Prompt #NEXT — operator recovery\ncomplexity: low\n\nBuild the artifact.',
    {},
    'pending',
  );
  queue.updateStatus(enqueued.id, 'failed', 'agent session died');

  const result = queue.markSupersededByOperator(project, enqueued.promptNumber, { commit: 'abc1234', pushed: true });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'superseded');
  const row = queue.getDb().prepare('SELECT status, terminal_reason, error FROM prompts WHERE id = ?').get(enqueued.id);
  const reason = JSON.parse(row.terminal_reason);
  assert.equal(row.status, 'superseded');
  assert.equal(row.error, null);
  assert.equal(reason.state, 'SUPERSEDED_BY_OPERATOR');
  assert.equal(reason.evidence.commit, 'abc1234');
  assert.equal(reason.evidence.pushed, true);
  assert.ok(queue.getPromptStateTransitions(enqueued.id)
    .some((entry) => entry.from_status === 'failed' && entry.to_status === 'superseded'));
});

test('confirmed prompt runs only after explicit dashboard approval and runner claim, exactly once', () => {
  const enqueued = queue.assignAndEnqueue(
    project,
    promptWithComplexity('high'),
    { coordinatorAmbiguity: true, coordinatorAmbiguityKind: 'header_without_structure' },
    'pending_confirmation',
  );

  const confirmed = queue.confirmPendingPrompt(enqueued.id, { mode: 'standard' });
  assert.equal(confirmed.ok, true);
  assert.equal(dbRow(enqueued.id).status, 'pending_approval');
  assert.equal(queue.dequeue(project), null, 'confirmation alone must not reach the runner');

  const approval = queue.approvePrompt(enqueued.id);
  assert.equal(approval.ok, true);
  assert.equal(dbRow(enqueued.id).status, 'pending');

  const claimed = queue.dequeue(project);
  assert.equal(claimed.id, enqueued.id);
  assert.equal(dbRow(enqueued.id).status, 'launching');
  assert.equal(queue.dequeue(project), null, 'runner must not claim the same approved prompt twice');

  const running = queue.markLaunchRunning(enqueued.id, { pid: 12345, sessionId: 'confirm-approval-test' });
  assert.equal(running, true);
  const row = dbRow(enqueued.id);
  assert.equal(row.status, 'running');
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.launchPid, 12345);
  assert.equal(metadata.launchSessionId, 'confirm-approval-test');
});

test('normal direct pending_approval submissions keep the existing approval and runner path', () => {
  const id = queue.enqueue(
    project,
    [
      '[Orbit] Prompt #NEXT — normal direct submission',
      'complexity: low',
      '',
      'Do a normal queued task.',
    ].join('\n'),
    null,
    'pending_approval',
  );

  assert.equal(dbRow(id).status, 'pending_approval');
  assert.equal(queue.dequeue(project), null, 'normal pending_approval rows are not claimable before approval');
  const approval = queue.approvePrompt(id);
  assert.equal(approval.ok, true);
  assert.equal(dbRow(id).status, 'pending');
  const claimed = queue.dequeue(project);
  assert.equal(claimed.id, id);
  assert.equal(dbRow(id).status, 'launching');
});

test('confirmation callers never trigger execution directly and report awaiting approval', () => {
  const serverSrc = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const mcpSrc = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');

  const serverStart = serverSrc.indexOf("app.post('/api/queue/:id/confirm'");
  assert.ok(serverStart > 0, 'HTTP confirmation route exists');
  const serverEnd = serverSrc.indexOf('// PATCH /api/queue/:id/pre-approve', serverStart);
  const serverBlock = serverSrc.slice(serverStart, serverEnd);
  assert.doesNotMatch(serverBlock, /spawnClaudeCode|queue-runner|queue-confirmation|run next|wake/i);
  assert.match(serverBlock, /status:\s*result\.status/);
  assert.match(serverBlock, /awaiting dashboard approval/i);
  assert.match(serverBlock, /requestedMode === 'standard'/, 'dashboard standard button body { mode: "standard" } is accepted');
  assert.match(serverBlock, /dashboard-operator/, 'dashboard confirmation records an actor');

  const mcpStart = mcpSrc.indexOf('if (args.confirm_id != null)');
  assert.ok(mcpStart > 0, 'MCP confirm_id path exists');
  const mcpEnd = mcpSrc.indexOf('const hasExpectedOutcome', mcpStart);
  const mcpBlock = mcpSrc.slice(mcpStart, mcpEnd);
  assert.doesNotMatch(mcpBlock, /spawnClaudeCode|queue-runner|queue-confirmation|run next|wake/i);
  assert.match(mcpBlock, /queueConfirmPendingPrompt\(confirmId/);
  assert.match(mcpBlock, /confirm-as-standard/);
  assert.match(mcpBlock, /confirm-as-coordinator/);
  assert.match(mcpBlock, /cancel/);
  assert.match(mcpBlock, /awaiting dashboard approval/i);
});

test('dashboard queue cards statically render all three confirmation choices', () => {
  const dashboardSrc = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const pipelineSrc = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const start = dashboardSrc.indexOf('function rpCoordinatorConfirmationHtml(item)');
  const end = dashboardSrc.indexOf('async function rpResolveCleanWorktree', start);
  const block = dashboardSrc.slice(start, end);
  assert.match(block, /Run as normal prompt/);
  assert.match(block, /Run as coordinator job/);
  assert.match(block, />Cancel<\/button>/);
  assert.match(block, /data-mode="standard"/);
  assert.match(block, /data-mode="coordinator"/);
  assert.match(block, /data-mode="cancel"/);
  assert.match(pipelineSrc, /rpCoordinatorConfirmationHtml\(item\)/);
});
