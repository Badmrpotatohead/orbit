// Tests for getCoordinatorsCreatedAfter — verifies ISO 8601 'T' separator and
// sub-second precision are handled correctly via SQLite's datetime() normalisation.
// Regression guard for audit #2767 (queue returns [] due to format mismatch).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

// ── Isolated DB: redirect ORBIT_CONFIG_DIR before queue.js is imported ────────
const testDir = join(tmpdir(), `orbit-queue-test-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: testDir }));
process.env.ORBIT_CONFIG_DIR = testDir;
// #8168: the NODE_TEST_CONTEXT fixture stamp mints a label-only receipt that
// grants nothing (legacy_unverified) and would mask the missing-receipt state a
// policy claim needs. Dispatch authority here comes from a deliberately seeded
// project policy (policyProject) or the disposable native service (nativeApprove).
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';

const queue = await import('../src/queue.js');
const dependencySatisfaction = await import('../src/dependency-satisfaction.js');
const spawnLock = await import('../src/spawn-lock.js');
const pidUtils = await import('../src/pid-utils.js');
const { invalidateConfigCache } = await import('../src/config.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
await queue.initQueue();
const db = queue.getDb();
const nativeService = createNativeApprovalService({ db, confirmNative: async () => true });

// Register a disposable project in this test's own config. `policy: true` is the
// operator setting dispatchWithoutHumanApproval, so claims mint a real
// policy_claim receipt; `policy: false` leaves human approval to nativeApprove.
function registerProject(project, { policy = true } = {}) {
  const configPath = join(testDir, 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.projects = config.projects || {};
  config.projects[project] = {
    ...(config.projects[project] || {}),
    path: testDir,
    settings: { ...(config.projects[project]?.settings || {}), dispatchWithoutHumanApproval: policy },
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  invalidateConfigCache({ drop: true, source: 'queue.test' });
  return project;
}

function policyProject(prefix = 'proj') {
  return registerProject(`${prefix}-${randomUUID()}`, { policy: true });
}

function manualProject(prefix = 'proj') {
  return registerProject(`${prefix}-${randomUUID()}`, { policy: false });
}

async function nativeApprove(project, rowIds) {
  const operation = nativeService.prepare({ action: 'approve', project, rowIds });
  const result = await nativeService.execute(operation);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('pid utility retains its self-kill refusal', () => {
  const source = readFileSync(new URL('../src/pid-utils.js', import.meta.url), 'utf8');
  assert.match(source, /error: 'refused self-kill'/);
  assert.match(source, /n === process\.pid/);
  assert.equal(pidUtils.isProtectedOrbitPid(process.pid), true);
  assert.deepEqual(pidUtils.killProcessTree(process.pid), { ok: false, error: 'refused protected Orbit pid' });
  assert.equal(pidUtils.isPidAlive(process.pid), true);
});

// ── Test 1 — ISO 8601 'T' separator returns matching coordinator ──────────────
test('getCoordinatorsCreatedAfter returns coordinator when afterIso precedes created_at', () => {
  const project = `proj-${randomUUID()}`;
  // Insert a coordinator with an explicit past timestamp in SQLite's native format.
  const storedTs = '2024-06-15 12:00:00';
  db.prepare(
    `INSERT INTO coordinators (project, title, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  ).run(project, 'Test coordinator', storedTs, storedTs);

  // Query with an ISO 8601 string (with 'T' separator and 'Z') one hour earlier.
  const afterIso = '2024-06-15T11:00:00.000Z';
  const results = queue.getCoordinatorsCreatedAfter(project, afterIso);

  assert.equal(results.length, 1, 'should return exactly one coordinator');
  assert.equal(results[0].project, project);
  assert.equal(results[0].title, 'Test coordinator');
});

// ── Test 2 — ISO 8601 string after created_at returns empty array ─────────────
test('getCoordinatorsCreatedAfter returns empty array when afterIso is after created_at', () => {
  const project = `proj-${randomUUID()}`;
  const storedTs = '2024-06-15 12:00:00';
  db.prepare(
    `INSERT INTO coordinators (project, title, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  ).run(project, 'Older coordinator', storedTs, storedTs);

  // Query with an ISO 8601 string one hour later — coordinator should be excluded.
  const afterIso = '2024-06-15T13:00:00.000Z';
  const results = queue.getCoordinatorsCreatedAfter(project, afterIso);

  assert.equal(results.length, 0, 'should return no coordinators when afterIso is after created_at');
});

// ── Test 3 — sub-second precision in ISO string does not cause errors ─────────
test('getCoordinatorsCreatedAfter handles sub-second precision in ISO string', () => {
  const project = `proj-${randomUUID()}`;
  const storedTs = '2024-06-15 12:00:00';
  db.prepare(
    `INSERT INTO coordinators (project, title, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  ).run(project, 'Precision test coordinator', storedTs, storedTs);

  // ISO string with milliseconds — datetime() should strip sub-seconds cleanly.
  const afterIso = '2024-06-15T11:59:59.999Z';
  const results = queue.getCoordinatorsCreatedAfter(project, afterIso);

  assert.equal(results.length, 1, 'should return coordinator when afterIso is just before created_at');
});

test('projection row readers include report_summary for worker hydration', () => {
  const project = `projection-summary-${randomUUID()}`;
  const summary = 'Rich completion summary persisted by the agent.';
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, report_summary)
    VALUES (?, ?, 'completed', '5039', ?)
  `).run(project, '[Orbit] Prompt #5039 — Restore report summary hydration', summary);

  const fullRows = queue.getProjectionPromptRows(project);
  const pagedRows = queue.getProjectionPromptRowsPaged(project, 50, 0);

  assert.equal(fullRows.length, 1);
  assert.equal(fullRows[0].report_summary, summary);
  assert.equal(pagedRows.length, 1);
  assert.equal(pagedRows[0].report_summary, summary);
});

test('projection rows use queue row ID instead of per-project prompt number', () => {
  const project = `projection-queue-order-${randomUUID()}`;
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES (?, ?, 'completed', '6007'), (?, ?, 'completed', '757')
  `).run(
    project, '[Orbit] Prompt #6007 — Earlier queue row',
    project, '[Orbit] Prompt #757 — Later queue row',
  );
  const rows = queue.getProjectionPromptRows(project);
  assert.deepEqual(rows.map(row => row.prompt_number), ['757', '6007']);
});

test('projection rows exclude coordinator children by default but reference-delta can opt in', () => {
  const project = `projection-coordinator-${randomUUID()}`;
  const parentContent = '[Orbit] Prompt #5308 — Parent row';
  const childContent = '[Orbit] Prompt #5309a — Coordinator child row';
  const nonPromptContent = '[Orbit] Prompt #5310 — Non-prompt row';

  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, entry_type)
    VALUES (?, ?, 'completed', '5308', 'prompt')
  `).run(project, parentContent);
  const coordinator = db.prepare(`
    INSERT INTO coordinators (project, title) VALUES (?, ?)
  `).run(project, 'Projection test coordinator');
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, coordinator_id, entry_type)
    VALUES (?, ?, 'completed', '5309a', ?, 'prompt')
  `).run(project, childContent, coordinator.lastInsertRowid);
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, entry_type)
    VALUES (?, ?, 'completed', '5310', 'system')
  `).run(project, nonPromptContent);

  const defaultRows = queue.getProjectionPromptRows(project);
  const explicitDefaultRows = queue.getProjectionPromptRows(project, undefined, {});
  const optedInRows = queue.getProjectionPromptRows(project, undefined, { includeCoordinatorChildren: true });
  const pagedRows = queue.getProjectionPromptRowsPaged(project, 50, 0);

  assert.deepEqual(explicitDefaultRows, defaultRows, 'the default call remains unchanged');
  assert.deepEqual(defaultRows.map((row) => row.prompt_number), ['5308']);
  assert.deepEqual(optedInRows.map((row) => row.prompt_number), ['5309a', '5308']);
  assert.deepEqual(pagedRows.map((row) => row.prompt_number), ['5308'], 'paged projection remains excluded');
  assert.equal(queue.getProjectionPromptRowsState(project).split('|')[0], '1', 'projection state remains excluded');
});

// ── Test 4 — new Date().toISOString() format works as expected ────────────────
test('getCoordinatorsCreatedAfter works correctly with new Date().toISOString() format', () => {
  const project = `proj-${randomUUID()}`;
  const storedTs = '2020-01-01 00:00:00';
  db.prepare(
    `INSERT INTO coordinators (project, title, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  ).run(project, 'ISO format test', storedTs, storedTs);

  // Simulate exactly what the coordinator enforcement block passes: new Date().toISOString()
  // Use a well-past time that is guaranteed to be before the stored record.
  const afterIso = new Date('2019-01-01T00:00:00.000Z').toISOString();
  const results = queue.getCoordinatorsCreatedAfter(project, afterIso);

  assert.equal(results.length, 1, 'should return coordinator using standard new Date().toISOString() format');
});

test('applyAssignedPromptNumberToContent rewrites only the first title line', () => {
  assert.equal(
    queue.applyAssignedPromptNumberToContent('[Orbit] Prompt #1234 — Old title\nBody', '3022a').split(/\r?\n/)[0],
    '[Orbit] Prompt #3022a — Old title',
  );
  assert.equal(
    queue.applyAssignedPromptNumberToContent('[Orbit] Prompt #NEXT — New title\nBody', '3023').split(/\r?\n/)[0],
    '[Orbit] Prompt #3023 — New title',
  );
  assert.equal(
    queue.applyAssignedPromptNumberToContent('[Orbit] Fix queue title\nBody', '3024').split(/\r?\n/)[0],
    '[Orbit] Prompt #3024 — Fix queue title',
  );

  const bodyOnlyMention = '[Orbit] Fix queue title\n\nBody mentions Prompt #1234 only.';
  const rewritten = queue.applyAssignedPromptNumberToContent(bodyOnlyMention, '3025');
  assert.match(rewritten.split(/\r?\n/)[0], /#3025/);
  assert.match(rewritten, /Body mentions Prompt #1234 only\./);
});

test('assignAndEnqueue default rewrites title to assigned prompt_number', () => {
  const project = `proj-${randomUUID()}`;
  const result = queue.assignAndEnqueue(
    project,
    '[Orbit] Prompt #100 — Stale title\ncomplexity: low\n\nBody',
    null,
    'pending',
    null,
    { candidateFactory: () => '3022a' },
  );

  const row = db.prepare('SELECT content, prompt_number FROM prompts WHERE id = ?').get(result.id);
  assert.equal(row.prompt_number, '3022a');
  assert.equal(row.content.split(/\r?\n/)[0], '[Orbit] Prompt #3022a — Stale title');
});

test('#7053 initial placement parks an unconfirmable dependency before it can enter Launchpad', () => {
  const project = `dependency-placement-${randomUUID()}`;
  queue.setInitialDependencyPlacementListener(null);
  const result = queue.assignAndEnqueue(
    project,
    '[Orbit] Prompt #100 — dependent\ncomplexity: low\ndepends_on: #99\n\nBody',
    null,
    'pending_approval',
  );
  const row = db.prepare('SELECT status, error, metadata FROM prompts WHERE id = ?').get(result.id);

  assert.equal(result.status, 'waiting');
  assert.equal(row.status, 'waiting');
  // #7344 (9e5bb63df) moved a dependency hold out of the `error` column — which is
  // for failures — and into the structured metadata.prelaunchDeferral record, so the
  // row no longer reads as an error while the placement reason is still durable.
  assert.equal(row.error, null);
  const hold = JSON.parse(row.metadata).prelaunchDeferral;
  assert.equal(hold.state, 'waiting');
  assert.match(hold.waitingFor.join(', '), /Dependency #99 unconfirmable - manual review required/);
});

test('#7053 initial placement keeps a completed-but-pruned dependency dispatchable from durable evidence', () => {
  const project = `dependency-placement-${randomUUID()}`;
  queue.setInitialDependencyPlacementListener((id, intendedStatus) => {
    const dependency = dependencySatisfaction.resolveDependencySatisfaction({
      dependency: '7039',
      queueRows: [],
      projectionEntry: {
        number: '7039',
        status: 'completed',
        finalState: 'SHIPPED',
        commit: '6611d3ca4',
        hasImplementationCommit: true,
        flags: ['db-completed-git-shipped'],
      },
    });
    const placement = dependencySatisfaction.decideInitialDependencyPlacement([dependency], { intendedStatus });
    return { ...placement, handled: false, queueRowId: id };
  });
  try {
    const result = queue.assignAndEnqueue(
      project,
      '[Orbit] Prompt #7044 — dependent\ncomplexity: high\ndepends_on: #7039\n\nBody',
      null,
      'pending_approval',
    );
    assert.equal(result.status, 'pending_approval');
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(result.id).status, 'pending_approval');
  } finally {
    queue.setInitialDependencyPlacementListener(null);
  }
});

test('expected outcome inference uses deterministic authoring-time rules', () => {
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('Deploy this to production through Vercel.', {}).expectedOutcome,
    'deploy',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('Add a migration for the account schema.', {}).expectedOutcome,
    'commit',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('Add a PostgreSQL database migration for the account schema.', {}).expectedOutcome,
    'db_change',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('Update the worldgen biome schema and tests.', {}).expectedOutcome,
    'commit',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('Write the audit result to context/audits/audit-123-example.md.', {}).expectedOutcome,
    'file_write',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('Normal code prompt with implementation and tests.', {}).expectedOutcome,
    'commit',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('Migrate the schema and deploy it to Railway.', {}).expectedOutcome,
    'deploy',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('Deploy this to Railway.', { expectedOutcome: 'commit' }).expectedOutcome,
    'commit',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('expected_outcome: commit\n\nPreserve the existing read-only mode description.', {}).expectedOutcome,
    'commit',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('expected_outcome: commit', { expectedOutcome: 'none' }).expectedOutcome,
    'none',
    'API/options value remains authoritative over a body declaration',
  );
  assert.throws(
    () => queue.resolveExpectedOutcomeAssignment('expected_outcome: definitely-not-valid', {}),
    /Invalid expected_outcome 'definitely-not-valid'/,
  );
  assert.throws(
    () => queue.resolveExpectedOutcomeAssignment('expected_outcome:', {}),
    /Invalid expected_outcome declaration: a value is required/,
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('[Orbit] Prompt #100 — AUDIT: queue state\n\nThis is read-only.', {}).expectedOutcome,
    'none',
  );
  const metadataAudit = queue.resolveExpectedOutcomeAssignment(
    '[Orbit] Prompt #100 — Inspect queue state',
    { metadata: { promptType: 'audit' } },
  );
  assert.equal(metadataAudit.expectedOutcome, 'none');
  assert.equal(metadataAudit.outcomeSummary, 'Outcome: none — inferred (audit metadata)');
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('[Orbit] Prompt #100 — Diagnostic queue state', {}).expectedOutcome,
    'none',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('[Orbit] Prompt #100 — Investigate and fix queue state', {}).expectedOutcome,
    'commit',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('[Orbit] Prompt #100 — Probe queue state\n\nWrite findings to context/audits/queue-probe.md.', {}).expectedOutcome,
    'file_write',
  );
  assert.equal(
    queue.resolveExpectedOutcomeAssignment('Normal prompt.', { outcomePaths: ['context/example.md'] }).expectedOutcome,
    'file_write',
  );
});

test('#5227-shaped prompt keeps its body declaration through no-commit finalization', async () => {
  const project = `proj-${randomUUID()}`;
  const content = `[Orbit] Prompt #5227 — Preserve queue outcome declarations
complexity: medium
expected_outcome: commit

## Task
Implement the fix and its tests. The existing read-only audit behavior must remain unchanged for prompts without an explicit declaration.`;
  const assignment = queue.resolveExpectedOutcomeAssignment(content, {});
  assert.deepEqual(
    { expectedOutcome: assignment.expectedOutcome, expectedOutcomeSource: assignment.expectedOutcomeSource },
    { expectedOutcome: 'commit', expectedOutcomeSource: 'explicit' },
  );

  const queued = queue.enqueue(project, content);
  const stored = db.prepare('SELECT expected_outcome, metadata FROM prompts WHERE id = ?').get(queued.id);
  assert.equal(stored.expected_outcome, 'commit');
  assert.equal(JSON.parse(stored.metadata).expectedOutcomeSource, 'explicit');

  const { computeFinalVerdict } = await import('../src/queue-finalization.js');
  const verdict = await computeFinalVerdict({
    prompt: { number: '5227', content, expectedOutcome: assignment.expectedOutcome, expectsCommit: true },
    result: { exitCode: 0, expectsCommit: true, commits: [], agentSummary: 'No commit was produced.' },
  });
  assert.equal(verdict.status, 'partial');
  assert.equal(verdict.category, 'no_commit');
  assert.ok(verdict.reasons.includes('expected-commit-missing'));
});

test('assignAndEnqueue persists expected outcome source metadata', () => {
  const project = `proj-${randomUUID()}`;
  const inferred = queue.assignAndEnqueue(
    project,
    '[Orbit] Prompt #100 — Deploy\ncomplexity: low\n\nDeploy the app through Vercel.',
    null,
    'pending',
    null,
    { candidateFactory: () => '3031' },
  );
  const inferredRow = db.prepare('SELECT expected_outcome, metadata FROM prompts WHERE id = ?').get(inferred.id);
  assert.equal(inferredRow.expected_outcome, 'deploy');
  assert.equal(JSON.parse(inferredRow.metadata).expectedOutcomeSource, 'inferred');
  assert.equal(JSON.parse(inferredRow.metadata).expectedOutcomeReason, 'Outcome: deploy — inferred (deploy keywords)');
  assert.equal(inferred.outcomeSummary, 'Outcome: deploy — inferred from prompt text; override with expected_outcome.');

  const explicit = queue.assignAndEnqueue(
    project,
    '[Orbit] Prompt #100 — Explicit\ncomplexity: low\n\nDeploy the app through Vercel.',
    null,
    'pending',
    null,
    { candidateFactory: () => '3032', expectedOutcome: 'commit' },
  );
  const explicitRow = db.prepare('SELECT expected_outcome, metadata FROM prompts WHERE id = ?').get(explicit.id);
  assert.equal(explicitRow.expected_outcome, 'commit');
  assert.equal(JSON.parse(explicitRow.metadata).expectedOutcomeSource, 'explicit');
  assert.equal(explicit.outcomeSummary, 'Outcome: commit — explicitly provided.');
});

test('assignAndEnqueue preserves body-only prompt number mentions when inserting title number', () => {
  const project = `proj-${randomUUID()}`;
  const content = '[Orbit] Fix queue title\ncomplexity: low\n\nBody mentions Prompt #1234 only.';
  const result = queue.assignAndEnqueue(
    project,
    content,
    null,
    'pending',
    null,
    {
      candidateFactory: () => '3026',
      applyPromptNumber: (promptContent, candidate) => promptContent.replace(/(\bPrompt\s*#)(\d+[a-z]*|NEXT|next)/i, `$1${candidate}`),
    },
  );

  const row = db.prepare('SELECT content, prompt_number FROM prompts WHERE id = ?').get(result.id);
  assert.equal(row.prompt_number, '3026');
  assert.equal(row.content.split(/\r?\n/)[0], '[Orbit] Prompt #3026 — Fix queue title');
  assert.match(row.content, /Body mentions Prompt #1234 only\./);
});

test('assignAndEnqueue exhaustion persists a failed numberless row with intact content', () => {
  const project = `proj-${randomUUID()}`;
  const content = '[Orbit] Prompt #9000 — Contended\ncomplexity: low\n\nKeep this body.';
  for (let i = 0; i < 10; i++) {
    db.prepare(
      `INSERT INTO prompts (project, content, status, prompt_number, preflight_json) VALUES (?, ?, 'pending', ?, ?)`,
    ).run(project, `[Orbit] Prompt #${9000 + i} — Existing`, String(9000 + i), '{}');
  }

  assert.throws(
    () => queue.assignAndEnqueue(
      project,
      content,
      { source: 'test' },
      'pending',
      null,
      { candidateFactory: attempt => String(9000 + attempt) },
    ),
    (err) => {
      assert.equal(err.code, 'PROMPT_NUMBER_ALLOCATION_EXHAUSTED');
      assert.ok(err.durableQueueRowId);
      const row = db.prepare('SELECT status, prompt_number, content, error, metadata FROM prompts WHERE id = ?').get(err.durableQueueRowId);
      assert.equal(row.status, 'failed');
      assert.equal(row.prompt_number, null);
      assert.equal(row.content, content);
      assert.match(row.error, /allocation exhausted after 10 attempts/i);
      const metadata = JSON.parse(row.metadata);
      assert.equal(metadata.source, 'test');
      assert.equal(metadata.allocationFailure, true);
      assert.equal(metadata.allocationAttempts, 10);
      return true;
    },
  );
});

function writePromptNumberProjectConfig(project, projectConfig = {}) {
  writeFileSync(join(testDir, 'config.json'), JSON.stringify({
    settings: {},
    projects: {
      [project]: {
        path: testDir,
        ...projectConfig,
      },
    },
  }, null, 2), 'utf8');
}

function readPromptNumberProjectConfig(project) {
  return JSON.parse(readFileSync(join(testDir, 'config.json'), 'utf8')).projects[project];
}

function promptNumberFixture(number = 'NEXT') {
  return `[Orbit] Prompt #${number} — allocation fixture\ncomplexity: low`;
}

test('assignAndEnqueue atomically bumps an active number collision and advances the stored counter', () => {
  const project = `allocation-active-${randomUUID()}`;
  writePromptNumberProjectConfig(project, { nextPromptNumber: 400 });
  const occupied = db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, preflight_json)
    VALUES (?, ?, 'pending', '400', '{}')
  `).run(project, promptNumberFixture(400));

  const queued = queue.assignAndEnqueue(project, promptNumberFixture(400), null, 'pending', null, {
    candidateFactory: () => '400',
  });

  assert.equal(queued.promptNumber, '401');
  assert.equal(queued.numberAllocationCollisionBumped, true);
  assert.deepEqual(queued.numberAllocationCollisions, [{ number: '400', queueRowId: occupied.lastInsertRowid }]);
  assert.equal(readPromptNumberProjectConfig(project).nextPromptNumber, 402);
});

for (const terminalStatus of ['cancelled', 'superseded', 'failed']) {
  test(`assignAndEnqueue never reuses history held by a ${terminalStatus} row`, () => {
    const project = `allocation-${terminalStatus}-${randomUUID()}`;
    writePromptNumberProjectConfig(project, { nextPromptNumber: 500 });
    db.prepare(`
      INSERT INTO prompts (project, content, status, prompt_number, preflight_json)
      VALUES (?, ?, ?, '500', '{}')
    `).run(project, promptNumberFixture(500), terminalStatus);

    const queued = queue.assignAndEnqueue(project, promptNumberFixture(500), null, 'pending', null, {
      candidateFactory: () => '500',
    });

    assert.equal(queued.promptNumber, '501');
    assert.equal(queued.numberAllocationCollisionBumped, false);
  });
}

test('collision allocation advances through suppressed ranges and renumber-map keys', () => {
  const project = `allocation-exclusions-${randomUUID()}`;
  writePromptNumberProjectConfig(project, {
    nextPromptNumber: 600,
    suppressedNumberRanges: [[601, 602]],
    renumberMap: { 603: 1 },
  });
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, preflight_json)
    VALUES (?, ?, 'pending', '600', '{}')
  `).run(project, promptNumberFixture(600));

  const queued = queue.assignAndEnqueue(project, promptNumberFixture(600), null, 'pending', null, {
    candidateFactory: () => '600',
  });

  assert.equal(queued.promptNumber, '604');
  assert.deepEqual(queued.numberAllocationCollisions.map(collision => collision.number), ['600']);
  assert.equal(readPromptNumberProjectConfig(project).nextPromptNumber, 605);
});

test('stored nextPromptNumber advances sequential enqueues and never regresses', () => {
  const project = `allocation-counter-${randomUUID()}`;
  writePromptNumberProjectConfig(project, { nextPromptNumber: 800 });

  const first = queue.assignAndEnqueue(project, promptNumberFixture());
  assert.equal(first.promptNumber, '800');
  assert.equal(readPromptNumberProjectConfig(project).nextPromptNumber, 801);

  const second = queue.assignAndEnqueue(project, promptNumberFixture());
  assert.equal(second.promptNumber, '801');
  assert.equal(readPromptNumberProjectConfig(project).nextPromptNumber, 802);

  writePromptNumberProjectConfig(project, { nextPromptNumber: 999 });
  const lowerAssignment = queue.assignAndEnqueue(project, promptNumberFixture(700), null, 'pending', null, {
    candidateFactory: () => '700',
  });
  assert.equal(lowerAssignment.promptNumber, '700');
  assert.equal(readPromptNumberProjectConfig(project).nextPromptNumber, 999);
});

test('a lone active floor row and a far-outlier row cannot make allocation throw a unique constraint', () => {
  const project = `allocation-outlier-${randomUUID()}`;
  writePromptNumberProjectConfig(project, { nextPromptNumber: 900 });
  for (const number of [900, 9502]) {
    db.prepare(`
      INSERT INTO prompts (project, content, status, prompt_number, preflight_json)
      VALUES (?, ?, 'pending', ?, '{}')
    `).run(project, promptNumberFixture(number), String(number));
  }

  const queued = queue.assignAndEnqueue(project, promptNumberFixture(900), null, 'pending', null, {
    candidateFactory: () => '900',
  });

  assert.equal(queued.promptNumber, '901');
  assert.equal(queued.numberAllocationCollisionBumped, true);
  assert.doesNotThrow(() => db.prepare('SELECT id FROM prompts WHERE id = ?').get(queued.id));
});

function seedCoordinatorCascadeFixture(project = policyProject()) {
  const coordInfo = db.prepare(`
    INSERT INTO coordinators (project, title, status, base_commit)
    VALUES (?, 'Cascade fixture', 'executing', 'abc123')
  `).run(project);
  const coordinatorId = Number(coordInfo.lastInsertRowid);
  const parentInfo = db.prepare(`
    INSERT INTO prompts (project, content, status, coordinator_id)
    VALUES (?, 'COORDINATOR EXECUTION:\nrun children', 'running', ?)
  `).run(project, coordinatorId);
  return { project, coordinatorId, parentQueueId: Number(parentInfo.lastInsertRowid) };
}

// #7958: createSubtaskQueueEntry only queues the exact approved plan prompt, so
// retries in these fixtures pass the subtask's stored prompt verbatim.
const SUBTASK_FIXTURE_PROMPT = 'child';

function insertSubtaskPrompt({ project, coordinatorId, status = 'pending', subtaskStatus = 'pending', title = 'Child', worktree = null }) {
  const q = db.prepare(`
    INSERT INTO prompts (project, content, status, coordinator_id, cwd_override)
    VALUES (?, 'complexity: low\nchild', ?, ?, ?)
  `).run(project, status, coordinatorId, worktree);
  const queueId = Number(q.lastInsertRowid);
  const s = db.prepare(`
    INSERT INTO subtasks (coordinator_id, title, prompt, phase, status, queue_entry_id, worktree)
    VALUES (?, ?, ?, 1, ?, ?, ?)
  `).run(coordinatorId, title, SUBTASK_FIXTURE_PROMPT, subtaskStatus, queueId, worktree);
  return { queueId, subtaskId: Number(s.lastInsertRowid) };
}

test('coordinator child queue content strips stale queue-id prompt headers', () => {
  const content = queue.buildSubtaskQueueContent(
    '[Orbit] Prompt #7729 — Implement onboarding approval card\n\nKeep the real task body.',
    { complexity: 'medium' },
  );

  assert.equal(content.split(/\r?\n/)[0], '[Project] Prompt #NEXT — Implement onboarding approval card');
  assert.equal(content.split(/\r?\n/)[1], 'complexity: medium');
  assert.equal(content.split(/\r?\n/)[2], 'audit: false');
  assert.doesNotMatch(content, /#7729/);
});

test('coordinator child queue content puts the no-push contract in its header', () => {
  const content = queue.buildSubtaskQueueContent('Implement the child task.', {
    complexity: 'medium', coordinator_id: 64, id: 243,
  });
  const firstTenLines = content.split(/\r?\n/).slice(0, 10).join('\n');
  assert.match(firstTenLines, /COORDINATOR SUBTASK/);
  assert.match(firstTenLines, /coord-64-sub-243/);
  assert.match(firstTenLines, /pushing or integrating is a failure/);
});

test('coordinator child queue content carries the plan shared context after the subtask body', () => {
  const shared = 'All endpoints return { ok, data }.\nIds are UUIDs.';
  const content = queue.buildSubtaskQueueContent('[Orbit] Prompt #7730 — Add the endpoint\n\nBody.', {
    complexity: 'low', coordinator_id: 64, id: 243,
  }, `  ${shared}\n`);
  const lines = content.split(/\r?\n/);
  // Routing header, contract, then the subtask's own title line; shared context last.
  assert.equal(lines[0], '[Project] Prompt #NEXT — Add the endpoint');
  assert.equal(lines[1], 'complexity: low');
  assert.equal(lines[2], 'audit: false');
  assert.match(lines[3], /^COORDINATOR SUBTASK:/);
  assert.equal(lines[4], 'Add the endpoint');
  assert.ok(content.endsWith(`Body.\n\n${queue.SUBTASK_SHARED_CONTEXT_HEADING}\n\n${shared}`));
  assert.equal(queue.buildSubtaskQueueContent('Body.', { complexity: 'low' }, '   '), '[Project] Prompt #NEXT — Body.\ncomplexity: low\naudit: false\nBody.');
  assert.equal(queue.buildSubtaskQueueContent('Body.', { complexity: 'low' }), '[Project] Prompt #NEXT — Body.\ncomplexity: low\naudit: false\nBody.');
});

test('approveCoordinatorGate1 assigns ledger-backed numbers to child prompts', async () => {
  const project = policyProject();
  const coordInfo = db.prepare(`
    INSERT INTO coordinators (project, title, status, base_commit)
    VALUES (?, '[Orbit] #4280 — Coordinator parent', 'pending_gate1', 'abc123')
  `).run(project);
  const coordinatorId = Number(coordInfo.lastInsertRowid);
  db.prepare(`
    INSERT INTO subtasks (coordinator_id, title, prompt, phase, status, complexity)
    VALUES (?, 'Child A', '[Orbit] Prompt #7725 — Implement Apollo onboarding state machine\nBody A', 1, 'pending', 'high')
  `).run(coordinatorId);
  db.prepare(`
    INSERT INTO subtasks (coordinator_id, title, prompt, phase, status, complexity)
    VALUES (?, 'Child B', 'Implement approval card\nBody B', 1, 'pending', 'medium')
  `).run(coordinatorId);

  const result = await queue.approveCoordinatorGate1(coordinatorId, project, 'Coordinator parent');

  assert.equal(result.queueEntryIds.length, 2);
  const rows = db.prepare(`
    SELECT id, prompt_number, content, metadata
      FROM prompts
     WHERE coordinator_id = ?
       AND content NOT LIKE 'COORDINATOR EXECUTION:%'
     ORDER BY id ASC
  `).all(coordinatorId);
  assert.equal(new Set(rows.map(row => row.prompt_number)).size, 2);
  for (const row of rows) {
    assert.match(row.prompt_number, /^\d+$/);
    const metadata = JSON.parse(row.metadata || '{}');
    const assignment = db.prepare(
      'SELECT assignment_id, queue_row_id FROM prompt_number_assignments WHERE assignment_id = ?',
    ).get(metadata.promptNumberAssignmentId);
    assert.equal(metadata.promptNumberAllocation, 'primary-live-assignment');
    assert.equal(assignment?.queue_row_id, row.id);
  }
  assert.equal(rows[0].content.split(/\r?\n/)[0], `[Project] Prompt #${rows[0].prompt_number} — Implement Apollo onboarding state machine`);
  assert.equal(rows[0].content.split(/\r?\n/)[2], 'audit: false');
  assert.doesNotMatch(rows[0].content, /#7725/);
});

test('coordinator retry allocates a fresh ledger-backed number after a terminal attempt', async () => {
  const project = policyProject();
  const coordInfo = db.prepare(`
    INSERT INTO coordinators (project, title, status, base_commit)
    VALUES (?, '[Orbit] Prompt #4293 — Retry coordinator', 'executing', 'abc123')
  `).run(project);
  const coordinatorId = Number(coordInfo.lastInsertRowid);
  const subtaskInfo = db.prepare(`
    INSERT INTO subtasks (coordinator_id, title, prompt, phase, status, complexity)
    VALUES (?, 'Retry child', 'Repair the failed phase', 1, 'completed', 'medium')
  `).run(coordinatorId);
  const subtaskId = Number(subtaskInfo.lastInsertRowid);
  const terminalInfo = db.prepare(`
    INSERT INTO prompts (project, content, status, coordinator_id, prompt_number)
    VALUES (?, 'complexity: medium\nRepair the failed phase', 'completed', ?, '4293a')
  `).run(project, coordinatorId);
  const terminalQueueId = Number(terminalInfo.lastInsertRowid);
  db.prepare(`UPDATE subtasks SET queue_entry_id = ? WHERE id = ?`).run(terminalQueueId, subtaskId);

  const retryQueueId = await queue.createSubtaskQueueEntry(
    subtaskId,
    project,
    'Repair the failed phase',
    coordinatorId,
  );

  const retry = db.prepare(`SELECT id, prompt_number, status, metadata FROM prompts WHERE id = ?`).get(retryQueueId);
  const linkedSubtask = db.prepare(`SELECT queue_entry_id, status FROM subtasks WHERE id = ?`).get(subtaskId);
  assert.match(retry.prompt_number, /^\d+$/);
  assert.notEqual(retry.prompt_number, '4293a');
  assert.equal(retry.status, 'pending');
  assert.equal(linkedSubtask.queue_entry_id, retryQueueId);
  assert.equal(linkedSubtask.status, 'pending');
  assert.equal(
    db.prepare(`SELECT COUNT(*) AS count FROM prompts WHERE project = ? AND prompt_number = ?`).get(project, retry.prompt_number).count,
    1,
  );
  const metadata = JSON.parse(retry.metadata || '{}');
  const assignment = db.prepare(
    'SELECT queue_row_id FROM prompt_number_assignments WHERE assignment_id = ?',
  ).get(metadata.promptNumberAssignmentId);
  assert.equal(metadata.promptNumberAllocation, 'primary-live-assignment');
  assert.equal(assignment?.queue_row_id, retryQueueId);
});

test('cancelCoordinatorCascade retires pending child rows as canceled-by-parent', () => {
  const fx = seedCoordinatorCascadeFixture();
  const child = insertSubtaskPrompt(fx);

  const result = queue.cancelCoordinatorCascade(fx.coordinatorId, { reason: 'test cancel', source: 'queue.test' });

  // #4272/#4282: the coordinator's own non-terminal COORDINATOR EXECUTION row is
  // retired with its children so a cancelled parent cannot be relaunched.
  assert.deepEqual(result.cancelled, [fx.parentQueueId, child.queueId]);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(fx.parentQueueId).status, 'canceled-by-parent');
  const prompt = db.prepare('SELECT status, error FROM prompts WHERE id = ?').get(child.queueId);
  const subtask = db.prepare('SELECT status, error_message FROM subtasks WHERE id = ?').get(child.subtaskId);
  const coord = db.prepare('SELECT status FROM coordinators WHERE id = ?').get(fx.coordinatorId);
  assert.equal(prompt.status, 'canceled-by-parent');
  assert.match(prompt.error, /test cancel/);
  assert.equal(subtask.status, 'canceled-by-parent');
  assert.equal(coord.status, 'cancelled');
});

test('cancelCoordinatorCascade signals running child rows and marks cancel_requested', () => {
  const fx = seedCoordinatorCascadeFixture();
  const child = insertSubtaskPrompt({ ...fx, status: 'running', subtaskStatus: 'running', worktree: 'C:/tmp/coord-1-sub-1' });
  const signalled = [];

  const result = queue.cancelCoordinatorCascade(fx.coordinatorId, {
    reason: 'test running cancel',
    source: 'queue.test',
    signalChild: row => {
      signalled.push({ id: row.id, worktree: row.worktree });
      return { ok: true, pid: 1234, worktree: row.worktree };
    },
  });

  assert.deepEqual(result.cancelRequested, [child.queueId]);
  assert.deepEqual(signalled, [{ id: child.queueId, worktree: 'C:/tmp/coord-1-sub-1' }]);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(child.queueId).status, 'cancel_requested');
  assert.equal(db.prepare('SELECT status FROM subtasks WHERE id = ?').get(child.subtaskId).status, 'cancel_requested');
});

test('handleSubtaskQueueCompletion discards child output when parent is cancelled', async () => {
  const fx = seedCoordinatorCascadeFixture();
  const child = insertSubtaskPrompt({ ...fx, status: 'running', subtaskStatus: 'running' });
  db.prepare(`UPDATE coordinators SET status = 'cancelled' WHERE id = ?`).run(fx.coordinatorId);

  const result = await queue.handleSubtaskQueueCompletion(child.queueId, 'completed', { commitHash: 'abc123' });

  assert.equal(result.discarded, true);
  assert.equal(result.finalStatus, 'cancelled');
  const subtask = db.prepare('SELECT status, commit_hash, error_message FROM subtasks WHERE id = ?').get(child.subtaskId);
  assert.equal(subtask.status, 'orphaned_discarded');
  assert.equal(subtask.commit_hash, null);
  assert.match(subtask.error_message, /Discarded child output/);
});

test('createSubtaskQueueEntry blocks relaunch when cleanup-required child exists', async () => {
  const fx = seedCoordinatorCascadeFixture();
  const child = insertSubtaskPrompt({ ...fx, status: 'orphaned', subtaskStatus: 'orphaned' });

  await assert.rejects(
    queue.createSubtaskQueueEntry(child.subtaskId, fx.project, SUBTASK_FIXTURE_PROMPT, fx.coordinatorId),
    (err) => {
      assert.equal(err.code, 'COORDINATOR_CHILD_CLEANUP_REQUIRED');
      assert.match(err.message, /Clean-up required/);
      return true;
    },
  );
});

test('shared runner claim only transitions explicit claimable statuses', () => {
  const project = policyProject();
  const claimable = ['pending', 'queued', 'retrying'];
  for (const status of claimable) {
    const info = db.prepare(`
      INSERT INTO prompts (project, content, status)
      VALUES (?, ?, ?)
    `).run(project, `[Orbit] Prompt #7705 — ${status}\ncomplexity: low`, status);
    const claimed = queue.claimPromptForRunner(Number(info.lastInsertRowid), { source: `test-${status}` });
    assert.equal(claimed.ok, true);
    assert.equal(claimed.changedRows, 1);
    const row = db.prepare('SELECT status, launch_state, claimed_by, launch_attempt_id FROM prompts WHERE id = ?').get(info.lastInsertRowid);
    assert.equal(row.status, 'launching');
    assert.equal(row.launch_state, 'claimed');
    assert.ok(row.claimed_by);
    assert.ok(row.launch_attempt_id);
  }

  const terminalOrBlocked = ['launching', 'running', 'completed', 'failed', 'cancelled', 'superseded', 'fallback_spawned', 'shipped', 'needs_input', 'stuck'];
  for (const status of terminalOrBlocked) {
    const info = db.prepare(`
      INSERT INTO prompts (project, content, status)
      VALUES (?, ?, ?)
    `).run(project, `[Orbit] Prompt #7705 — ${status}\ncomplexity: low`, status);
    const claimed = queue.claimPromptForRunner(Number(info.lastInsertRowid), { source: `test-${status}` });
    assert.equal(claimed.ok, false);
    assert.equal(claimed.changedRows, 0);
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(info.lastInsertRowid).status, status);
  }
});

test('q7680 manual embedded ref shape extracts #[4267] as shipped candidate', () => {
  const candidates = queue.promptNumberCandidatesFromContent({
    id: 7680,
    prompt_number: null,
    content: '[Orbit] Manual recovery row\ncomplexity: high\n\nRecover stale shipped work for #[4267].',
  });
  assert.deepEqual(candidates, [{ number: '4267', source: 'bracket-ref' }]);
});

test('q7706 coordinator parent claim uses shared prompt claim once', () => {
  const fx = seedCoordinatorCascadeFixture(policyProject());
  db.prepare(`UPDATE coordinators SET status = 'approved_gate1' WHERE id = ?`).run(fx.coordinatorId);
  db.prepare(`UPDATE prompts SET status = 'pending' WHERE id = ?`).run(fx.parentQueueId);

  const first = queue.claimCoordinatorAndDequeue(fx.coordinatorId, fx.parentQueueId);
  assert.equal(first.ok, true);
  assert.equal(first.promptRow.status, 'launching');
  assert.ok(first.promptRow.claimed_by);
  assert.ok(first.promptRow.launch_attempt_id);

  const second = queue.claimCoordinatorAndDequeue(fx.coordinatorId, fx.parentQueueId);
  assert.equal(second.ok, false);
});

test('launch failure before process registration becomes failed_setup, not running', () => {
  const project = policyProject();
  const id = queue.enqueue(project, '[Orbit] Prompt #7705 — launch fail\ncomplexity: low', null, 'pending');
  const claimed = queue.claimPromptForRunner(id, { source: 'launch-test' });
  assert.equal(claimed.ok, true);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'launching');

  assert.equal(queue.markLaunchFailed(id, 'setup exploded', { setup: true }), true);
  const row = db.prepare('SELECT status, launch_state, launch_failure_count, error FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'failed_setup');
  assert.equal(row.launch_state, 'terminal');
  assert.equal(row.launch_failure_count, 1);
  assert.match(row.error, /setup exploded/);
});

test('#5846 failed_setup can be requeued as a linked pending attempt', () => {
  const project = `proj-${randomUUID()}`;
  const inserted = db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, authoritative_prompt_number)
    VALUES (?, ?, 'failed_setup', '7705', '7705')
  `).run(project, '[Orbit] Prompt #7705 — retry setup failure\ncomplexity: low');
  const id = Number(inserted.lastInsertRowid);

  const retry = queue.requeue(id);
  assert.equal(retry.ok, true);
  const parent = db.prepare('SELECT status, metadata FROM prompts WHERE id = ?').get(id);
  const child = db.prepare(`
    SELECT status, parent_queue_row_id, root_queue_row_id, prompt_number, authoritative_prompt_number
      FROM prompts WHERE id = ?
  `).get(retry.newId);
  assert.equal(parent.status, 'superseded');
  assert.equal(JSON.parse(parent.metadata).retrySuperseded.retryQueueRowId, retry.newId);
  assert.equal(child.status, 'pending');
  assert.equal(child.parent_queue_row_id, id);
  assert.equal(child.root_queue_row_id, id);
  assert.equal(child.prompt_number, null);
  assert.equal(child.authoritative_prompt_number, '7705');
  assert.equal(retry.retryPromptNumber, '7705');
  assert.equal(JSON.parse(parent.metadata).retrySuperseded.retryPromptNumber, '7705');
});

test('evidence-incomplete results can be requeued under their original prompt identity', () => {
  const project = `proj-${randomUUID()}`;
  const inserted = db.prepare(`
    INSERT INTO prompts (project, content, status, verdict, prompt_number, authoritative_prompt_number)
    VALUES (?, ?, 'evidence_incomplete', 'evidence_incomplete', '5932', '5932')
  `).run(project, '[Orbit] Prompt #5932 — retry missing evidence\ncomplexity: medium');
  const id = Number(inserted.lastInsertRowid);

  const retry = queue.requeue(id);
  assert.equal(retry.ok, true);
  const parent = db.prepare('SELECT status FROM prompts WHERE id = ?').get(id);
  const child = db.prepare(`
    SELECT status, parent_queue_row_id, authoritative_prompt_number
      FROM prompts WHERE id = ?
  `).get(retry.newId);
  assert.equal(parent.status, 'superseded');
  assert.equal(child.status, 'pending');
  assert.equal(child.parent_queue_row_id, id);
  assert.equal(child.authoritative_prompt_number, '5932');
});

test('accepted launch is the only transition from launching to visible running', () => {
  const project = policyProject();
  const id = queue.enqueue(project, '[Orbit] Prompt #7705 — accepted launch\ncomplexity: low', null, 'pending');
  const claimed = queue.claimPromptForRunner(id, { source: 'accepted-launch-test' });
  assert.equal(claimed.ok, true);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'launching');

  assert.equal(queue.markLaunchRunning(id, { pid: 2468, sessionId: `${project}--q${id}`, runner: 'codex' }), true);
  const row = db.prepare('SELECT status, launch_state, metadata FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'running');
  assert.equal(row.launch_state, 'accepted');
  const metadata = JSON.parse(row.metadata);
  assert.equal(metadata.launchAccepted, true);
  assert.ok(metadata.launchAcceptedAt);
  assert.equal(metadata.launchSessionId, `${project}--q${id}`);
});

test('codex launch not accepted terminalizes retryable without duplicate prompt number', () => {
  const project = policyProject();
  const launchFailedAt = '2026-07-06T01:40:00.000Z';
  const id = queue.enqueue(project, '[Orbit] Prompt #7705 — launch not accepted\ncomplexity: low', null, 'pending');
  const first = queue.claimPromptForRunner(id, { source: 'launch-not-accepted-1' });
  assert.equal(first.ok, true);
  const firstRow = db.prepare('SELECT prompt_number, launch_attempt_id FROM prompts WHERE id = ?').get(id);

  assert.equal(queue.markLaunchNotAccepted(id, 'shell exited 0 but no first turn detected', {
    exitCode: 0,
    firstTurnDetected: false,
    anchoredSessionJsonl: false,
    sameProjectCodexAttached: true,
    liveCodexSessions: 2,
    launchStartedAt: '2026-07-06T01:39:10.000Z',
    launchFailedAt,
    launchAttemptId: firstRow.launch_attempt_id,
  }), true);
  const failed = db.prepare('SELECT id, status, launch_state, prompt_number, completed_at, terminal_reason, metadata FROM prompts WHERE id = ?').get(id);
  assert.equal(failed.id, id);
  assert.equal(failed.status, 'launch_failed');
  assert.equal(failed.launch_state, 'terminal');
  assert.equal(failed.prompt_number, firstRow.prompt_number);
  assert.equal(failed.completed_at, launchFailedAt);
  assert.equal(JSON.parse(failed.terminal_reason).state, 'LAUNCH_NOT_ACCEPTED');
  const failedMeta = JSON.parse(failed.metadata);
  assert.equal(failedMeta.launchAccepted, false);
  assert.equal(failedMeta.retryable, true);

  queue.resetToPending(id);
  const second = queue.claimPromptForRunner(id, { source: 'launch-not-accepted-2' });
  assert.equal(second.ok, true);
  const retried = db.prepare('SELECT id, prompt_number, launch_attempt_id FROM prompts WHERE id = ?').get(id);
  assert.equal(retried.id, id);
  assert.equal(retried.prompt_number, firstRow.prompt_number);
  assert.notEqual(retried.launch_attempt_id, firstRow.launch_attempt_id);
});

test('ghost recovery ignores fresh launching leases until timeout', () => {
  const project = policyProject();
  const id = queue.enqueue(project, '[Orbit] Prompt #7706 — launching\ncomplexity: low', null, 'pending');
  queue.claimPromptForRunner(id, { source: 'lease-test' });

  const fresh = queue.recoverExpiredLaunchingLeases({ timeoutMs: 60_000, now: Date.now() });
  assert.ok(fresh.ignored.includes(id));
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'launching');

  db.prepare(`UPDATE prompts SET lease_started_at = '2020-01-01 00:00:00' WHERE id = ?`).run(id);
  const expired = queue.recoverExpiredLaunchingLeases({ timeoutMs: 60_000, now: Date.now() });
  assert.ok(expired.recovered.includes(id));
  const row = db.prepare('SELECT status, launch_state, claimed_by, launch_attempt_id, launch_failure_count, next_recheck_at, error FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'retrying');
  assert.equal(row.launch_state, 'retry_scheduled');
  assert.equal(row.claimed_by, null);
  assert.equal(row.launch_attempt_id, null);
  assert.equal(row.launch_failure_count, 1);
  assert.ok(row.next_recheck_at);
  assert.match(row.error, /Launch lease expired before process registration/);
});

test('orphaned retrying launch lease is re-queued, but live and committed leases are not re-run', () => {
  const project = policyProject();
  const deadId = queue.enqueue(project, '[Orbit] Prompt #7713 — dead lease\ncomplexity: low', null, 'retrying');
  const liveId = queue.enqueue(project, '[Orbit] Prompt #7714 — live lease\ncomplexity: low', null, 'retrying');
  const committedId = queue.enqueue(project, '[Orbit] Prompt #7715 — committed lease\ncomplexity: low', null, 'launching');
  const fakeDeadPid = process.pid + 100000;

  db.prepare(`UPDATE prompts SET claimed_by = ?, launch_state = 'claimed', launch_attempt_id = 'dead-attempt', error = 'Launch lease expired before process registration' WHERE id = ?`).run(`${fakeDeadPid}:dequeue`, deadId);
  db.prepare(`UPDATE prompts SET claimed_by = ?, launch_state = 'claimed', launch_attempt_id = 'live-attempt' WHERE id = ?`).run(`${process.pid}:dequeue`, liveId);
  db.prepare(`UPDATE prompts SET claimed_by = ?, launch_state = 'claimed', launch_attempt_id = 'committed-attempt', commit_verified_hash = ? WHERE id = ?`).run(`${fakeDeadPid + 1}:dequeue`, 'a'.repeat(40), committedId);
  db.prepare(`UPDATE prompts SET prompt_number = ? WHERE id = ?`).run('7713', deadId);

  const recovered = queue.recoverOrphanedLaunchLeases();
  assert.deepEqual(recovered.reclaimed, [deadId]);
  assert.deepEqual(recovered.completed, [committedId]);
  assert.ok(recovered.ignored.includes(liveId));

  const dead = db.prepare('SELECT status, claimed_by, launch_attempt_id, content, prompt_number FROM prompts WHERE id = ?').get(deadId);
  assert.equal(dead.status, 'pending');
  assert.equal(dead.claimed_by, null);
  assert.equal(dead.launch_attempt_id, null);
  assert.match(dead.content, /dead lease/);
  assert.equal(dead.prompt_number, '7713');
  assert.equal(queue.claimPromptForRunner(deadId, { source: 'orphan-recovery-test' }).ok, true);

  assert.equal(db.prepare('SELECT status, claimed_by FROM prompts WHERE id = ?').get(liveId).status, 'retrying');
  const committed = db.prepare('SELECT status, claimed_by, terminal_reason FROM prompts WHERE id = ?').get(committedId);
  assert.equal(committed.status, 'partial', 'commit evidence prevents a rerun but cannot claim Shipped without canonical reachability');
  assert.equal(committed.claimed_by, null);
  assert.equal(JSON.parse(committed.terminal_reason).state, 'REMOTE_STATUS_UNKNOWN');
});

test('launch lease expiry increments failure count and stops at cap', () => {
  const project = policyProject();
  const id = queue.enqueue(project, '[Orbit] Prompt #7707 — launch cap\ncomplexity: low', null, 'pending');

  queue.claimPromptForRunner(id, { source: 'lease-cap-1' });
  db.prepare(`UPDATE prompts SET lease_started_at = '2020-01-01 00:00:00' WHERE id = ?`).run(id);
  const first = queue.recoverExpiredLaunchingLeases({ timeoutMs: 60_000, now: Date.now(), maxLaunchFailures: 2 });
  assert.deepEqual(first.recovered, [id]);
  assert.deepEqual(first.failed, []);
  assert.equal(db.prepare('SELECT status, launch_failure_count FROM prompts WHERE id = ?').get(id).status, 'retrying');

  const retryAt = db.prepare('SELECT next_recheck_at FROM prompts WHERE id = ?').get(id).next_recheck_at;
  queue.claimPromptForRunner(id, { source: 'lease-cap-2', now: new Date(retryAt) });
  db.prepare(`UPDATE prompts SET lease_started_at = '2020-01-01 00:00:00' WHERE id = ?`).run(id);
  const second = queue.recoverExpiredLaunchingLeases({ timeoutMs: 60_000, now: Date.now(), maxLaunchFailures: 2 });
  assert.deepEqual(second.recovered, []);
  assert.deepEqual(second.failed, [id]);
  const row = db.prepare('SELECT status, launch_state, launch_failure_count, error FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'failed');
  assert.equal(row.launch_state, 'terminal');
  assert.equal(row.launch_failure_count, 2);
  assert.match(row.error, /Launch failed after 2 automatic attempts/);
});

test('expired launch lease owned by this server stays untouched while its session is live', () => {
  const project = `proj-${randomUUID()}`;
  const id = Number(db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, launch_state, claimed_by, lease_started_at, launch_attempt_id, launch_failure_count)
    VALUES (?, ?, 'launching', '7708', 'claimed', ?, ?, 'same-pid-live-attempt', 0)
  `).run(project, '[Orbit] Prompt #7708 — self-owned cleanup\ncomplexity: low', `${process.pid}:lease-cleanup`, new Date().toISOString()).lastInsertRowid);
  const sessionId = `${project}--q${id}`;
  assert.equal(spawnLock.acquireLock(sessionId, { source: 'queue', promptId: String(id) }), true);

  let killCalls = 0;
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  const cleanup = queue.cleanupExpiredLaunchLease(row, {
    pidAlive: () => true,
    killTree: () => { killCalls++; return { ok: true }; },
    hasLiveProcess: () => true,
  });

  assert.equal(cleanup.cleaned, false);
  assert.equal(cleanup.reason, 'self-owned-lock');
  assert.equal(killCalls, 0);
  assert.equal(spawnLock.isLocked(sessionId), true);

  db.prepare(`UPDATE prompts SET lease_started_at = '2020-01-01 00:00:00' WHERE id = ?`).run(id);
  const recovered = queue.recoverExpiredLaunchingLeases({
    timeoutMs: 60_000,
    now: Date.now(),
    hasLiveProcess: () => true,
  });
  assert.ok(recovered.ignored.includes(id));
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'launching');
  spawnLock.releaseLock(sessionId);
  db.prepare('DELETE FROM prompts WHERE id = ?').run(id);
});

test('expired same-pid launch lease with no live session is scheduled for retry', () => {
  const project = `proj-${randomUUID()}`;
  const id = Number(db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, launch_state, claimed_by, lease_started_at, launch_attempt_id, launch_failure_count)
    VALUES (?, ?, 'launching', '5787', 'claimed', ?, '2020-01-01 00:00:00', 'same-pid-dead-attempt', 0)
  `).run(project, '[Orbit] Prompt #5787 — dead same-pid cleanup\ncomplexity: low', `${process.pid}:same-pid-recovery`).lastInsertRowid);
  const sessionId = `${project}--q${id}`;
  assert.equal(spawnLock.acquireLock(sessionId, { source: 'queue', promptId: String(id) }), true);

  const recovered = queue.recoverExpiredLaunchingLeases({
    timeoutMs: 11 * 60_000,
    now: Date.now(),
    hasLiveProcess: () => false,
  });

  assert.deepEqual(recovered.recovered, [id]);
  const row = db.prepare('SELECT status, launch_state, claimed_by, lease_started_at, launch_attempt_id, launch_failure_count, next_recheck_at FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'retrying');
  assert.equal(row.launch_state, 'retry_scheduled');
  assert.equal(row.claimed_by, null);
  assert.equal(row.lease_started_at, null);
  assert.equal(row.launch_attempt_id, null);
  assert.equal(row.launch_failure_count, 1);
  assert.ok(row.next_recheck_at);
  assert.equal(spawnLock.isLocked(sessionId), false);
  db.prepare('DELETE FROM prompts WHERE id = ?').run(id);
});

test('fresh same-pid launch lease with no live session remains untouched inside timeout', () => {
  const project = `proj-${randomUUID()}`;
  const id = Number(db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, launch_state, claimed_by, lease_started_at, launch_attempt_id, launch_failure_count)
    VALUES (?, ?, 'launching', '5787a', 'claimed', ?, ?, 'same-pid-fresh-attempt', 0)
  `).run(project, '[Orbit] Prompt #5787 — fresh same-pid cleanup\ncomplexity: low', `${process.pid}:same-pid-fresh`, new Date(Date.now() - 5 * 60_000).toISOString()).lastInsertRowid);
  const sessionId = `${project}--q${id}`;
  assert.equal(spawnLock.acquireLock(sessionId, { source: 'queue', promptId: String(id) }), true);

  const recovered = queue.recoverExpiredLaunchingLeases({
    timeoutMs: 10 * 60_000,
    now: Date.now(),
    hasLiveProcess: () => false,
  });

  assert.ok(recovered.ignored.includes(id));
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(id).status, 'launching');
  assert.equal(spawnLock.isLocked(sessionId), true);
  spawnLock.releaseLock(sessionId);
  db.prepare('DELETE FROM prompts WHERE id = ?').run(id);
});

test('repeated dead same-pid launch leases still stop at the failure cap', () => {
  const project = `proj-${randomUUID()}`;
  // The retry cap counts the identical-failure streak recorded in
  // metadata.launchRetry (the legacy launch_failure_count column is only a
  // compatibility mirror), so seed two prior identical lease expiries.
  const claimedBy = `${process.pid}:same-pid-cap`;
  const priorRetry = {
    launchRetry: {
      attempt: 2,
      identicalFailureCount: 2,
      failureReason: `Launch lease expired before process registration (claimed_by=${claimedBy})`,
      failureStage: 'launch_lease_expired',
      failureClass: 'hard_provisioning_failure',
    },
  };
  const id = Number(db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, launch_state, claimed_by, lease_started_at, launch_attempt_id, launch_failure_count, metadata)
    VALUES (?, ?, 'launching', '5787b', 'claimed', ?, '2020-01-01 00:00:00', 'same-pid-cap-attempt', 2, ?)
  `).run(project, '[Orbit] Prompt #5787 — same-pid failure cap\ncomplexity: low', claimedBy, JSON.stringify(priorRetry)).lastInsertRowid);
  const sessionId = `${project}--q${id}`;
  assert.equal(spawnLock.acquireLock(sessionId, { source: 'queue', promptId: String(id) }), true);

  const recovered = queue.recoverExpiredLaunchingLeases({
    timeoutMs: 10 * 60_000,
    now: Date.now(),
    maxLaunchFailures: 3,
    hasLiveProcess: () => false,
  });

  assert.deepEqual(recovered.failed, [id]);
  const row = db.prepare('SELECT status, launch_state, launch_failure_count FROM prompts WHERE id = ?').get(id);
  // #6313/#6758: an exhausted launch is a terminal, operator-visible paused
  // launch failure (same contract as tests/launch-retry-5902.test.mjs).
  assert.equal(row.status, 'launch_failed');
  assert.equal(row.launch_state, 'paused_launch_failed');
  assert.equal(row.launch_failure_count, 3);
  assert.equal(spawnLock.isLocked(sessionId), false);
  db.prepare('DELETE FROM prompts WHERE id = ?').run(id);
});

test('expired launch lease cleanup still kills a different verified live pid', () => {
  const project = policyProject();
  const id = queue.enqueue(project, '[Orbit] Prompt #7708b — foreign verified cleanup\ncomplexity: low', null, 'pending');
  queue.claimPromptForRunner(id, { source: 'lease-cleanup' });
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  let killedPid = null;
  let released = false;
  const cleanup = queue.cleanupExpiredLaunchLease(row, {
    inspect: () => ({ state: 'live', reason: 'live', verified: true, data: { pid: process.pid + 100000, source: 'queue', promptId: String(id) } }),
    pidAlive: () => true,
    killTree: (pid) => { killedPid = pid; return { ok: true }; },
    release: () => { released = true; },
    lockHeld: () => false,
  });
  assert.equal(cleanup.cleaned, true);
  assert.equal(killedPid, process.pid + 100000);
  assert.equal(released, true);
});

test('expired launch lease cleanup releases dead pid lock without tree kill', () => {
  const project = policyProject();
  const id = queue.enqueue(project, '[Orbit] Prompt #7709 — dead cleanup\ncomplexity: low', null, 'pending');
  queue.claimPromptForRunner(id, { source: 'lease-cleanup' });
  const sessionId = `${project}--q${id}`;
  assert.equal(spawnLock.acquireLock(sessionId, { source: 'queue', promptId: String(id) }), true);
  db.prepare(`UPDATE prompts SET lease_started_at = '2020-01-01 00:00:00' WHERE id = ?`).run(id);

  let killCalls = 0;
  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  const cleanup = queue.cleanupExpiredLaunchLease(row, {
    pidAlive: () => false,
    killTree: () => { killCalls++; return { ok: true }; },
  });

  assert.equal(cleanup.cleaned, true);
  assert.equal(killCalls, 0);
  assert.equal(spawnLock.isLocked(sessionId), false);
});

test('expired launch lease with unverifiable live pid is not killed or reset retryable', () => {
  const project = policyProject();
  const id = queue.enqueue(project, '[Orbit] Prompt #7710 — unverifiable cleanup\ncomplexity: low', null, 'pending');
  queue.claimPromptForRunner(id, { source: 'lease-cleanup' });
  const sessionId = `${project}--q${id}`;
  assert.equal(spawnLock.acquireLock(sessionId, { source: 'queue', promptId: 'other-row' }), true);
  db.prepare(`UPDATE prompts SET lease_started_at = '2020-01-01 00:00:00' WHERE id = ?`).run(id);

  const recovered = queue.recoverExpiredLaunchingLeases({
    timeoutMs: 60_000,
    now: Date.now(),
    cleanupLease: () => ({
      cleaned: false,
      reason: 'identity-unverified-live-pid',
      pid: process.pid,
      lockState: 'live',
      lockReason: 'live',
    }),
  });
  assert.deepEqual(recovered.recovered, []);
  assert.ok(recovered.blocked.includes(id));
  const row = db.prepare('SELECT status, metadata FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'launching');
  assert.equal(JSON.parse(row.metadata).launchCleanupBlocked.reason, 'identity-unverified-live-pid');
  assert.equal(spawnLock.isLocked(sessionId), true);
  spawnLock.releaseLock(sessionId);
});

test('expired launch lease kill failure is recorded without deciding the run verdict', () => {
  const project = policyProject();
  const id = queue.enqueue(project, '[Orbit] Prompt #7711 — kill failure\ncomplexity: low', null, 'pending');
  queue.claimPromptForRunner(id, { source: 'lease-cleanup' });
  const sessionId = `${project}--q${id}`;
  assert.equal(spawnLock.acquireLock(sessionId, { source: 'queue', promptId: String(id) }), true);
  db.prepare(`UPDATE prompts SET lease_started_at = '2020-01-01 00:00:00' WHERE id = ?`).run(id);

  const recovered = queue.recoverExpiredLaunchingLeases({
    timeoutMs: 60_000,
    now: Date.now(),
    cleanupLease: () => ({
      cleaned: false,
      reason: 'kill-failed: simulated taskkill failure',
      pid: process.pid,
      lockState: 'live',
      lockReason: 'live',
    }),
  });

  assert.deepEqual(recovered.recovered, []);
  assert.ok(recovered.blocked.includes(id));
  const row = db.prepare('SELECT status, metadata FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'launching');
  assert.match(JSON.parse(row.metadata).launchCleanupBlocked.reason, /kill-failed/);
  assert.equal(spawnLock.isLocked(sessionId), true);
  spawnLock.releaseLock(sessionId);
});

test('cleanup diagnostics do not overwrite a row that already has report and commit evidence', () => {
  const project = policyProject();
  const id = queue.enqueue(project, '[Orbit] Prompt #7711b — report evidence\ncomplexity: low', null, 'pending');
  queue.claimPromptForRunner(id, { source: 'lease-cleanup' });
  db.prepare(`
    UPDATE prompts
       SET report_seen_at = ?, report_status = ?, reported_commit_hash = ?,
           lease_started_at = '2020-01-01 00:00:00'
     WHERE id = ?
  `).run('2026-07-21T21:31:21.000Z', 'Shipped', 'f2a17f7a', id);

  const recovered = queue.recoverExpiredLaunchingLeases({
    timeoutMs: 60_000,
    now: Date.now(),
    cleanupLease: () => ({ cleaned: false, reason: 'release-failed: simulated unlink failure' }),
  });
  const row = db.prepare('SELECT status, report_seen_at, report_status, reported_commit_hash, metadata FROM prompts WHERE id = ?').get(id);
  assert.ok(recovered.blocked.includes(id));
  assert.equal(row.status, 'launching');
  assert.equal(row.report_seen_at, '2026-07-21T21:31:21.000Z');
  assert.equal(row.report_status, 'Shipped');
  assert.equal(row.reported_commit_hash, 'f2a17f7a');
  assert.match(JSON.parse(row.metadata).launchCleanupBlocked.reason, /release-failed/);
});

test('expired launch lease release failure reports cleanup blocked', () => {
  const project = policyProject();
  const id = queue.enqueue(project, '[Orbit] Prompt #7712 — release failure\ncomplexity: low', null, 'pending');
  queue.claimPromptForRunner(id, { source: 'lease-cleanup' });
  const sessionId = `${project}--q${id}`;
  assert.equal(spawnLock.acquireLock(sessionId, { source: 'queue', promptId: String(id) }), true);

  const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
  const cleanup = queue.cleanupExpiredLaunchLease(row, {
    pidAlive: () => false,
    release: () => { throw new Error('simulated unlink failure'); },
  });

  assert.equal(cleanup.cleaned, false);
  assert.match(cleanup.reason, /release-failed/);
  assert.equal(spawnLock.isLocked(sessionId), true);
  spawnLock.releaseLock(sessionId);
});

test('manual and automatic subtask retries reuse one live replacement row', async () => {
  const fx = seedCoordinatorCascadeFixture(policyProject());
  const child = insertSubtaskPrompt({ ...fx, status: 'failed', subtaskStatus: 'failed' });
  const first = await queue.createSubtaskQueueEntry(child.subtaskId, fx.project, SUBTASK_FIXTURE_PROMPT, fx.coordinatorId);
  const second = await queue.createSubtaskQueueEntry(child.subtaskId, fx.project, SUBTASK_FIXTURE_PROMPT, fx.coordinatorId);
  assert.equal(second, first);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM prompts WHERE retry_of_queue_id = ?').get(child.queueId).c, 1);
  const old = db.prepare('SELECT status, replaced_by_queue_id FROM prompts WHERE id = ?').get(child.queueId);
  assert.equal(old.status, 'replaced');
  assert.equal(old.replaced_by_queue_id, first);
});

test('cancelCoordinatorCascade cancels retry replacement rows without detachment_failed when no process exists', async () => {
  const fx = seedCoordinatorCascadeFixture(policyProject());
  const child = insertSubtaskPrompt({ ...fx, status: 'failed', subtaskStatus: 'failed' });
  const replacementId = await queue.createSubtaskQueueEntry(child.subtaskId, fx.project, SUBTASK_FIXTURE_PROMPT, fx.coordinatorId);
  const result = queue.cancelCoordinatorCascade(fx.coordinatorId, { reason: 'cancel retry lineage', source: 'test' });
  assert.ok(result.cancelled.includes(replacementId), `expected replacement ${replacementId} in cancelled list`);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(replacementId).status, 'canceled-by-parent');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM prompts WHERE coordinator_id = ? AND status = ?').get(fx.coordinatorId, 'detachment_failed').c, 0);
});

test('clearAllFailed archives coordinator-linked failed/orphaned/detachment rows without FK errors', () => {
  const fx = seedCoordinatorCascadeFixture(policyProject());
  const failed = insertSubtaskPrompt({ ...fx, status: 'failed', subtaskStatus: 'failed' });
  const orphaned = insertSubtaskPrompt({ ...fx, status: 'orphaned', subtaskStatus: 'orphaned' });
  const detached = insertSubtaskPrompt({ ...fx, status: 'detachment_failed', subtaskStatus: 'detachment_failed' });
  // A failed terminal row always carries its canonical verdict (setVerdict writes
  // both); a bare status without one is not a countable error (#5887).
  db.prepare(`UPDATE prompts SET verdict = 'failed' WHERE id = ?`).run(failed.queueId);

  assert.doesNotThrow(() => queue.clearAllFailed());
  for (const [id, priorStatus] of [[failed.queueId, 'failed'], [orphaned.queueId, 'orphaned'], [detached.queueId, 'detachment_failed']]) {
    const row = db.prepare('SELECT status, cleared_at, clear_reason FROM prompts WHERE id = ?').get(id);
    assert.equal(row.status, 'cleared_error');
    assert.ok(row.cleared_at);
    // #5887: clearing is an acknowledgement that keeps the original outcome.
    assert.match(row.clear_reason, new RegExp(`original status ${priorStatus};`));
  }
  assert.equal(db.prepare('SELECT COUNT(*) c FROM prompts WHERE coordinator_id = ? AND status IN (?,?,?)').get(fx.coordinatorId, 'failed', 'orphaned', 'detachment_failed').c, 0);
});

test('clearAllFailed clears error and stuck rows from the error list while keeping their history', () => {
  const project = `proj-${randomUUID()}`;
  const errorId = queue.enqueue(project, '[Orbit] Prompt #clear-error', null, 'error', 'primary-model');
  const stuckId = queue.enqueue(project, '[Orbit] Prompt #clear-stuck', null, 'stuck', 'primary-model');

  queue.clearAllFailed();

  // #5887: "Clearing is an acknowledgement, never a deletion."
  for (const [id, priorStatus] of [[errorId, 'error'], [stuckId, 'stuck']]) {
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);
    assert.ok(row, `q${id} must be retained`);
    assert.equal(row.status, 'cleared_error');
    assert.ok(row.cleared_at);
    assert.match(row.clear_reason, new RegExp(`original status ${priorStatus};`));
    assert.equal(queue.isCountableQueueError(row), false);
  }
  assert.equal(db.prepare(`SELECT COUNT(*) c FROM prompts WHERE id IN (?, ?) AND status IN ('error', 'stuck')`).get(errorId, stuckId).c, 0);
});

test('q7712 q7713 q7714 retired coordinator children cannot be relaunched by shared claim', () => {
  const fx = seedCoordinatorCascadeFixture(policyProject());
  const statuses = ['canceled-by-parent', 'orphaned', 'cancelled'];
  for (const status of statuses) {
    const child = insertSubtaskPrompt({ ...fx, status, subtaskStatus: status });
    const claimed = queue.claimPromptForRunner(child.queueId, { source: `child-${status}` });
    assert.equal(claimed.ok, false);
    assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(child.queueId).status, status);
  }
});

test('concurrent fallback enqueue race reuses one fallback row', () => {
  const project = `proj-${randomUUID()}`;
  const sourceId = queue.enqueue(project, '[Orbit] Prompt #7705 — fallback\ncomplexity: high', null, 'failed', 'primary-model');
  const source = db.prepare('SELECT * FROM prompts WHERE id = ?').get(sourceId);

  const first = queue.enqueueFallback(source, 'fallback-model', { failureReason: 'quota' });
  const second = queue.enqueueFallback(source, 'fallback-model', { failureReason: 'quota' });

  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.newId, first.newId);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM prompts WHERE fallback_from = ? AND is_fallback = 1').get(sourceId).c, 1);
  const sourceMeta = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(sourceId).metadata);
  assert.equal(sourceMeta.fallback_to, first.newId);
});

test('cancel source cancels pending fallback, cancel fallback does not resurrect source', () => {
  const project = `proj-${randomUUID()}`;
  const sourceId = queue.enqueue(project, '[Orbit] Prompt #7705 — source\ncomplexity: high', null, 'failed', 'primary-model');
  const source = db.prepare('SELECT * FROM prompts WHERE id = ?').get(sourceId);
  const fallback = queue.enqueueFallback(source, 'fallback-model');
  assert.equal(fallback.ok, true);

  queue.markCancelledByUser(sourceId);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(sourceId).status, 'cancelled');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(fallback.newId).status, 'cancelled');

  const source2Id = queue.enqueue(project, '[Orbit] Prompt #7706 — source\ncomplexity: high', null, 'failed', 'primary-model');
  const source2 = db.prepare('SELECT * FROM prompts WHERE id = ?').get(source2Id);
  const fallback2 = queue.enqueueFallback(source2, 'fallback-model');
  queue.markCancelledByUser(fallback2.newId);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(fallback2.newId).status, 'cancelled');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(source2Id).status, 'failed');
});

test('updateContent preserves numberless rows and rewrites numbered row titles', () => {
  const project = `proj-${randomUUID()}`;
  const numberlessId = queue.enqueue(project, '[Orbit] Numberless edit\ncomplexity: low', null, 'pending');
  const numberlessEdit = '[Orbit] Still numberless\ncomplexity: low\n\nBody mentions Prompt #777 only.';
  const numberlessResult = queue.updateContent(numberlessId, numberlessEdit);
  assert.equal(numberlessResult.ok, true);
  assert.equal(numberlessResult.content, numberlessEdit);
  assert.equal(db.prepare('SELECT prompt_number, content FROM prompts WHERE id = ?').get(numberlessId).prompt_number, null);

  const numbered = queue.assignAndEnqueue(
    project,
    '[Orbit] Prompt #111 — Original\ncomplexity: low',
    null,
    'pending',
    null,
    { candidateFactory: () => '3030' },
  );
  const numberedResult = queue.updateContent(numbered.id, '[Orbit] Prompt #222 — Edited\ncomplexity: low');
  assert.equal(numberedResult.ok, true);
  const row = db.prepare('SELECT content, prompt_number FROM prompts WHERE id = ?').get(numbered.id);
  assert.equal(row.prompt_number, '3030');
  assert.equal(row.content.split(/\r?\n/)[0], '[Orbit] Prompt #3030 — Edited');
});

test('isPromptChainPreApproved recursively verifies dependencies and handles failed, rejected, circular, and cross-project edge cases', async () => {
  const project = manualProject();

  // 1. Setup an approved prompt (status = pending). #8168: approval is a native
  // receipt bound to the final subject, so approve after the number is set.
  const approvedId = queue.enqueue(project, '[Orbit] Prompt #1001 — Approved\ncomplexity: low\n\nBody', null, 'pending');
  db.prepare(`UPDATE prompts SET prompt_number = '1001' WHERE id = ?`).run(approvedId);
  await nativeApprove(project, [approvedId]);
  const approvedRow = db.prepare('SELECT * FROM prompts WHERE id = ?').get(approvedId);

  // 2. Setup a waiting prompt A that depends on the approved prompt (#1001)
  const aId = queue.enqueue(project, '[Orbit] Prompt #1002 — Dep A\ncomplexity: low\ndepends_on: 1001\n\nBody', null, 'waiting');
  db.prepare(`UPDATE prompts SET prompt_number = '1002' WHERE id = ?`).run(aId);
  const aRow = db.prepare('SELECT * FROM prompts WHERE id = ?').get(aId);

  // It should be pre-approved because its dependency (#1001) is approved
  assert.equal(queue.isPromptChainPreApproved(db, aRow), true);

  // 3. Setup a waiting prompt B that depends on a non-approved prompt (#1004)
  const bId = queue.enqueue(project, '[Orbit] Prompt #1003 — Dep B\ncomplexity: low\ndepends_on: 1004\n\nBody', null, 'waiting');
  db.prepare(`UPDATE prompts SET prompt_number = '1003' WHERE id = ?`).run(bId);

  // Insert #1004 as pending_approval (not approved, running, shipped, or pre-approved)
  const nonApprovedId = queue.enqueue(project, '[Orbit] Prompt #1004 — NonApproved\ncomplexity: low\n\nBody', null, 'pending_approval');
  db.prepare(`UPDATE prompts SET prompt_number = '1004' WHERE id = ?`).run(nonApprovedId);

  const bRow = db.prepare('SELECT * FROM prompts WHERE id = ?').get(bId);
  assert.equal(queue.isPromptChainPreApproved(db, bRow), false);

  // 4. Setup a waiting prompt C that depends on a failed prompt (#1006)
  const cId = queue.enqueue(project, '[Orbit] Prompt #1005 — Dep C\ncomplexity: low\ndepends_on: 1006\n\nBody', null, 'waiting');
  db.prepare(`UPDATE prompts SET prompt_number = '1005' WHERE id = ?`).run(cId);

  const failedId = queue.enqueue(project, '[Orbit] Prompt #1006 — Failed\ncomplexity: low\n\nBody', null, 'failed');
  db.prepare(`UPDATE prompts SET prompt_number = '1006' WHERE id = ?`).run(failedId);

  const cRow = db.prepare('SELECT * FROM prompts WHERE id = ?').get(cId);
  assert.equal(queue.isPromptChainPreApproved(db, cRow), false);

  // 5. Setup circular dependency A -> B -> A and verify it does not crash but
  // returns false. enqueue() now REJECTS cycles at insert time
  // (_assertNoCircularDependency, #6021 diagnosis: the old setup threw there
  // before the traversal under test ever ran — a test defect, not a traversal
  // defect). Build the cycle with direct DB writes, the only way one can still
  // exist (legacy rows, imports), so the traversal's cycle handling stays
  // covered.
  const circ1Id = queue.enqueue(project, '[Orbit] Prompt #2001 — Circ 1\ncomplexity: low\n\nBody', null, 'waiting');
  db.prepare(`UPDATE prompts SET prompt_number = '2001', depends_on = '2002' WHERE id = ?`).run(circ1Id);

  const circ2Id = queue.enqueue(project, '[Orbit] Prompt #2002 — Circ 2\ncomplexity: low\n\nBody', null, 'waiting');
  db.prepare(`UPDATE prompts SET prompt_number = '2002', depends_on = '2001' WHERE id = ?`).run(circ2Id);

  const circ1Row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(circ1Id);
  assert.equal(queue.isPromptChainPreApproved(db, circ1Row), false);

  // 6. Cross-project spoofing validation
  const otherProject = manualProject();
  const otherApprovedId = queue.enqueue(otherProject, '[Orbit] Prompt #3001 — Approved Other\ncomplexity: low\n\nBody', null, 'pending');
  db.prepare(`UPDATE prompts SET prompt_number = '3001' WHERE id = ?`).run(otherApprovedId);
  await nativeApprove(otherProject, [otherApprovedId]);

  const spoofId = queue.enqueue(project, '[Orbit] Prompt #3002 — Spoof\ncomplexity: low\ndepends_on: 3001\n\nBody', null, 'waiting');
  db.prepare(`UPDATE prompts SET prompt_number = '3002' WHERE id = ?`).run(spoofId);

  const spoofRow = db.prepare('SELECT * FROM prompts WHERE id = ?').get(spoofId);
  assert.equal(queue.isPromptChainPreApproved(db, spoofRow), false);
});

test('setWaiting can preserve approval for dependency-blocked approved prompts', async () => {
  const project = manualProject();
  const id = queue.enqueue(
    project,
    '[Orbit] Prompt #4102 — Depends on approved prompt\ncomplexity: low\ndepends_on: 4101\n\nBody',
    null,
    'pending_approval',
  );
  // #8168: preApproved only preserves an existing durable approval; it never mints one.
  await nativeApprove(project, [id]);

  queue.setWaiting(id, ['4101'], { preApproved: true });

  const row = db.prepare('SELECT status, pre_approved, error, metadata FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'waiting');
  assert.equal(row.pre_approved, 1);
  assert.equal(row.error, null);
  const hold = JSON.parse(row.metadata).prelaunchDeferral;
  assert.deepEqual(hold.waitingFor, ['4101']);
  assert.equal(hold.waitingReason, 'Required dependency evidence is not yet available.');
});

test('setWaiting preserves existing approval during a later dependency re-evaluation', async () => {
  const project = manualProject();
  const id = queue.enqueue(
    project,
    '[Orbit] Prompt #4202 — Re-evaluated hold\ncomplexity: low\ndepends_on: 4201\n\nBody',
    null,
    'pending_approval',
  );
  await nativeApprove(project, [id]);

  queue.setWaiting(id, ['Dependency #4201 is partial (no implementation commit found)'], { preApproved: true });
  queue.setWaiting(id, ['Dependency #4201 is partial (no implementation commit found)']);

  const row = db.prepare('SELECT status, pre_approved, error, metadata FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'waiting');
  assert.equal(row.pre_approved, 1);
  assert.equal(row.error, null);
  assert.match(JSON.parse(row.metadata).prelaunchDeferral.waitingFor.join(', '), /Dependency #4201 is partial/);
});

// #4565 — approving a dependency-blocked (waiting) prompt must be an idempotent
// no-op that records pre-approval and never returns an error, even on repeat clicks.
test('approvePrompt on a dependency-blocked waiting prompt is idempotent and never errors', () => {
  // #8168: queue.approvePrompt without a native capability records authority only
  // for a project whose operator enabled dispatch without human approval.
  const project = policyProject();
  const id = queue.enqueue(
    project,
    '[Orbit] Prompt #4302 — Blocked on chain\ncomplexity: low\ndepends_on: 4301\n\nBody',
    null,
    'pending_approval',
  );
  queue.setWaiting(id, ['4301'], { preApproved: false });

  // First approve: pre-approves, stays waiting (does NOT advance past the dependency).
  const first = queue.approvePrompt(id);
  assert.equal(first.ok, true);
  assert.equal(first.pre_approved, true);
  let row = db.prepare('SELECT status, pre_approved FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'waiting');
  assert.equal(row.pre_approved, 1);

  // Second approve (e.g. a double click): still ok, still waiting, no error surfaced.
  const second = queue.approvePrompt(id);
  assert.equal(second.ok, true);
  assert.equal(second.error, undefined);
  row = db.prepare('SELECT status, pre_approved FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'waiting');
  assert.equal(row.pre_approved, 1);
});

// #4565 — once the dependency ships, releaseFromWaiting clears the block to a normal
// pending item; it never leaves the prompt in an un-approvable/error state.
test('releaseFromWaiting clears a dependency-blocked prompt to pending', async () => {
  const project = manualProject();
  const id = queue.enqueue(
    project,
    '[Orbit] Prompt #4402 — Blocked then released\ncomplexity: low\ndepends_on: 4401\n\nBody',
    null,
    'pending_approval',
  );
  await nativeApprove(project, [id]);
  queue.setWaiting(id, ['4401'], { preApproved: true });
  queue.releaseFromWaiting(id);

  const row = db.prepare('SELECT status, pre_approved FROM prompts WHERE id = ?').get(id);
  assert.equal(row.status, 'pending');
});

test('dispatch collision fails closed instead of allocating from a retired block', () => {
  const project = `dispatch-renumber-${randomUUID()}`;
  db.prepare(`INSERT INTO prompts (project, content, status, prompt_number, authoritative_prompt_number)
    VALUES (?, ?, 'completed', '630', '630')`).run(project, '[Orbit] Prompt #630 — Shipped owner');
  // The queue has a uniqueness constraint, so model an external-number collision
  // by passing the claimed row's stale requested number. This is the state the
  // dispatch hook receives before it repairs a number already owned in the queue.
  const queued = queue.enqueue(project, '[Orbit] Prompt #632 — Unrelated queued work\ncomplexity: low', null, 'launching');
  const dependent = queue.enqueue(project, '[Orbit] Prompt #631 — Already satisfied follow-up\ndepends_on: 630\n\nBody', null, 'pending');
  db.prepare(`UPDATE prompts SET prompt_number = '631', authoritative_prompt_number = '631' WHERE id = ?`).run(dependent);

  const claimedRow = db.prepare('SELECT * FROM prompts WHERE id = ?').get(queued);
  assert.throws(
    () => queue.renumberClaimedPromptInTransaction(db, {
      ...claimedRow,
      prompt_number: '630',
      authoritative_prompt_number: '630',
      content: '[Orbit] Prompt #630 — Unrelated queued work\ncomplexity: low',
    }, { reason: 'dispatch-completion_log' }),
    error => error.code === 'PROMPT_NUMBER_ASSIGNMENT_CONFLICT'
      && /Local renumbering is retired/.test(error.message),
  );
  const untouchedDependent = db.prepare('SELECT depends_on, content FROM prompts WHERE id = ?').get(dependent);
  assert.equal(untouchedDependent.depends_on, '630');
  assert.match(untouchedDependent.content, /depends_on: 630/);
  const shippedOwner = db.prepare(`SELECT status FROM prompts WHERE project = ? AND prompt_number = '630'`).get(project);
  assert.equal(shippedOwner.status, 'completed');
});

test('dispatch collision rolls the claim back and leaves dependents unchanged', () => {
  const project = policyProject('dispatch-renumber-sole');
  const queued = queue.enqueue(project, '[Orbit] Prompt #5471 — Queued work\ncomplexity: low', null, 'pending');
  db.prepare(`UPDATE prompts SET prompt_number = '5471', authoritative_prompt_number = '5471' WHERE id = ?`).run(queued);
  const dependent = queue.enqueue(project, '[Orbit] Prompt #5472 — Follow-up\ndepends_on: 5471\n\nBody', null, 'pending');
  db.prepare(`UPDATE prompts SET prompt_number = '5472', authoritative_prompt_number = '5472' WHERE id = ?`).run(dependent);

  assert.throws(
    () => queue.claimPromptForRunnerWithDb(db, queued, {
      source: 'dispatch-renumber-sole-test',
      afterClaim: (row, tx) => queue.renumberClaimedPromptInTransaction(tx, row, { reason: 'dispatch-completion_log' }),
    }),
    error => error.code === 'PROMPT_NUMBER_ASSIGNMENT_CONFLICT',
  );
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(queued).status, 'pending');
  const repairedDependent = db.prepare('SELECT depends_on, content FROM prompts WHERE id = ?').get(dependent);
  assert.equal(repairedDependent.depends_on, '5471');
  assert.match(repairedDependent.content, /depends_on: 5471/);
});

test('#6263 dequeue scans past a rejected head row in the same dispatch cycle', () => {
  const project = policyProject('dispatch-head-rejection');
  const rejected = queue.enqueue(project, '[Orbit] Prompt #6259 — Rejected head', null, 'pending');
  const eligible = queue.enqueue(project, '[Orbit] Prompt #6260 — Healthy follower', null, 'pending');
  const rejectedRows = [];

  const selected = queue.dequeue(project, {
    source: '6263-head-of-line-test',
    isolationClaimHook: (_tx, rowId) => {
      if (rowId === rejected) throw new Error('synthetic unclaimable head');
    },
    onClaimRejected: (row, claim) => rejectedRows.push({ id: row.id, reason: claim.reason }),
  });

  assert.equal(selected.id, eligible, 'the same dequeue call must claim the next eligible row');
  assert.deepEqual(rejectedRows, [{ id: rejected, reason: 'isolation-claim-hook-failed' }]);
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(rejected).status, 'pending');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(eligible).status, 'launching');
});

test('#6263 suffix collision preserves the primary-issued base and queue/log identity', () => {
  const project = policyProject('dispatch-suffix');
  const id = queue.enqueue(project, '[Orbit] Prompt #6259 — External completion collision', null, 'pending');
  const claimed = queue.claimPromptForRunnerWithDb(db, id, { source: '6263-suffix-test' }).row;
  const result = queue.suffixClaimedPromptInTransaction(db, claimed, {
    suffixLabel: '6259a',
    evidence: 'completion_log',
  });

  assert.equal(result.changed, true);
  assert.equal(result.newNumber, '6259a');
  const row = db.prepare('SELECT prompt_number, authoritative_prompt_number, content, metadata FROM prompts WHERE id = ?').get(id);
  assert.equal(row.prompt_number, '6259a');
  assert.equal(row.authoritative_prompt_number, '6259a');
  assert.match(row.content, /Prompt #6259a/);
  assert.deepEqual(JSON.parse(row.metadata).dispatchNumberCollision, {
    baseNumber: '6259', evidence: 'completion_log', suffixIssued: '6259a', reason: 'dispatch-history-collision',
  });
  assert.match(`[Orbit] Prompt #${row.prompt_number} — collision-safe`, /#6259a/);
  assert.match(`## PROMPT #${row.prompt_number} — collision-safe`, /#6259a/);
});

test('#6263 uses the next supplied suffix and leaves a free base unchanged', () => {
  const project = policyProject('dispatch-suffix-next');
  const id = queue.enqueue(project, '[Orbit] Prompt #6259 — Second collision', null, 'pending');
  const claimed = queue.claimPromptForRunnerWithDb(db, id, { source: '6263-suffix-next-test' }).row;
  const result = queue.suffixClaimedPromptInTransaction(db, claimed, {
    suffixLabel: '6259b', evidence: 'completion_log+git_history',
  });
  assert.equal(result.newNumber, '6259b', '6259 and 6259a evidence must issue 6259b via nextSuffixLabel');

  const free = queue.enqueue(project, '[Orbit] Prompt #6261 — Free base', null, 'pending');
  const freeRow = queue.claimPromptForRunnerWithDb(db, free, { source: '6263-free-base-test' }).row;
  const unchanged = queue.suffixClaimedPromptInTransaction(db, freeRow, { suffixLabel: '6261' });
  assert.equal(unchanged.changed, false, 'a free base must not acquire a suffix');
  assert.equal(db.prepare('SELECT prompt_number FROM prompts WHERE id = ?').get(free).prompt_number, '6261');
});
