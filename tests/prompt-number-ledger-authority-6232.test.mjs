import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-ledger-6232-${randomUUID()}`);
const configDir = join(root, 'config');
const bootstrapProject = join(root, 'bootstrap-project');
const staleProject = join(root, 'stale-project');
mkdirSync(configDir, { recursive: true });
mkdirSync(bootstrapProject, { recursive: true });
mkdirSync(staleProject, { recursive: true });
writeFileSync(join(bootstrapProject, 'COMPLETION_LOG.md'), [
  '# Completion Log — Bootstrap',
  '## PROMPT #112 — pre-check-in history',
].join('\n'));

const bootstrapInit = spawnSync('git', ['-C', bootstrapProject, 'init'], {
  encoding: 'utf8', windowsHide: true,
});
assert.equal(bootstrapInit.status, 0, bootstrapInit.stderr);

for (const args of [
  ['init'],
  ['config', 'user.email', 'orbit-test@example.invalid'],
  ['config', 'user.name', 'Orbit Test'],
  ['remote', 'add', 'origin', join(root, 'missing-remote.git')],
]) {
  const result = spawnSync('git', ['-C', staleProject, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
}

writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: root,
  projects: {
    bootstrap: { path: bootstrapProject, completion_log: 'COMPLETION_LOG.md', nextPromptNumber: 40 },
    steady: { path: staleProject, completion_log: 'COMPLETION_LOG.md', nextPromptNumber: 40 },
    'fetch-failure': { path: staleProject, completion_log: 'COMPLETION_LOG.md', nextPromptNumber: 40 },
    remote: { path: staleProject, completion_log: 'COMPLETION_LOG.md', nextPromptNumber: 1 },
  },
}));
process.env.ORBIT_CONFIG_DIR = configDir;

const queue = await import('../src/queue.js');
const relay = await import('../src/relay-client.js');
const { getDatabase } = await import('../src/db-driver.js');
const {
  assignPromptNumberWithDb,
  bindPromptNumberAssignmentWithDb,
  ensurePromptNumberAssignmentSchema,
  reconcileUnattachedPromptNumberAssignmentsWithDb,
} = await import('../src/prompt-number-block-leases.js');
const {
  computeRepoSharedPromptNumberBootstrapFloor,
} = await import('../src/prompt-number-repo-floor.js');

const PRIMARY = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';

await queue.initQueue();
const sourceDb = queue.getDb();
const authorityDb = getDatabase(join(root, 'authority.db'));
ensurePromptNumberAssignmentSchema(authorityDb);

test.after(() => {
  try { authorityDb.close(); } catch { /* already closed */ }
  try { sourceDb.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

test('bootstrap refreshes before reading evidence and reports fetch failure without returning a floor', () => {
  let refreshed = false;
  const successful = computeRepoSharedPromptNumberBootstrapFloor(
    { path: bootstrapProject, completion_log: 'COMPLETION_LOG.md', nextPromptNumber: 40 },
    {
      refreshRemoteRefs: () => {
        refreshed = true;
        return { ok: true, refreshed: true, reason: 'test-fetch', projectRoot: bootstrapProject };
      },
      readGitSubjects: () => {
        assert.equal(refreshed, true, 'remote refs must refresh before Git evidence is read');
        return '[Orbit] Prompt #112 — fetched history';
      },
    },
  );
  assert.equal(successful.floor, 113);

  let reported = null;
  assert.throws(() => computeRepoSharedPromptNumberBootstrapFloor(
    { path: staleProject, completion_log: 'COMPLETION_LOG.md' },
    {
      refreshRemoteRefs: () => ({
        ok: false,
        refreshed: false,
        reason: 'git-fetch-failed',
        projectRoot: staleProject,
        error: 'remote unavailable',
      }),
      onRefreshFailure: failure => { reported = failure; },
      readGitSubjects: () => assert.fail('a failed refresh must not read stale Git evidence'),
    },
  ), error => error.code === 'PROMPT_NUMBER_BOOTSTRAP_REFRESH_FAILED');
  assert.equal(reported.reason, 'git-fetch-failed');
});

test('empty ledger bootstraps from repo evidence, then stale requester floors cannot move the ledger counter', async () => {
  queue.configurePromptNumberAssignments({
    localNodeId: PRIMARY,
    authorityNodeId: PRIMARY,
    authorityReady: true,
  });
  const first = await queue.issuePromptNumberAssignment({
    project: 'bootstrap', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY, requesterFloor: 1,
  });
  assert.equal(first.canonicalNumber, 113);
  const second = await queue.issuePromptNumberAssignment({
    project: 'bootstrap', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY, requesterFloor: 9000,
  });
  assert.equal(second.canonicalNumber, 114, 'steady-state must advance from the ledger, not requester/repo state');
  assert.equal(sourceDb.prepare(`
    SELECT next_number FROM prompt_number_assignment_counters WHERE project = 'bootstrap'
  `).get().next_number, 115);
});

test('steady-state allocation never fetches a deliberately stale clone, while empty-ledger fetch failure refuses safely', async () => {
  assignPromptNumberWithDb(sourceDb, {
    project: 'steady', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requestKey: 'steady-seed', minimumNumber: 112,
  });
  queue.configurePromptNumberAssignments({
    localNodeId: PRIMARY,
    authorityNodeId: PRIMARY,
    authorityReady: true,
  });
  const steady = await queue.issuePromptNumberAssignment({
    project: 'steady', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY, requesterFloor: 40,
  });
  assert.equal(steady.canonicalNumber, 113, 'the invalid remote would fail if steady-state attempted a fetch');

  await assert.rejects(queue.issuePromptNumberAssignment({
    project: 'fetch-failure', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY, requesterFloor: 40,
  }), error => error.code === 'PROMPT_NUMBER_BOOTSTRAP_REFRESH_FAILED');
  assert.equal(sourceDb.prepare(`
    SELECT COUNT(*) AS count FROM prompt_number_assignments WHERE project = 'fetch-failure'
  `).get().count, 0);
  assert.equal(sourceDb.prepare(`
    SELECT next_number FROM prompt_number_assignment_counters WHERE project = 'fetch-failure'
  `).get(), undefined);
});

test('stored counter and ledger paths are monotonic and never regress', () => {
  authorityDb.prepare(`
    INSERT INTO prompt_number_assignment_counters (project, next_number, updated_at)
    VALUES ('monotonic', 500, '2026-08-11T00:00:00.000Z')
  `).run();
  const first = assignPromptNumberWithDb(authorityDb, {
    project: 'monotonic', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
    requestKey: 'monotonic-first', minimumNumber: 100,
  });
  const second = assignPromptNumberWithDb(authorityDb, {
    project: 'monotonic', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
    requestKey: 'monotonic-second', minimumNumber: 50,
  });
  const counter = authorityDb.prepare(`
    SELECT next_number FROM prompt_number_assignment_counters WHERE project = 'monotonic'
  `).get().next_number;
  assert.deepEqual([first.canonicalNumber, second.canonicalNumber, counter], [500, 501, 502]);
});

test('an orphaned reconcile request retains its original reservation', () => {
  authorityDb.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, created_at, orphaned_at, orphan_reason)
    VALUES ('orphaned-reconcile', 'orphaned-reconciliation', 100, 100, ?, ?,
            'reconcile:requester:provisional-1', 'orphaned',
            '2026-08-11T00:00:00.000Z', '2026-08-11T00:01:00.000Z', 'unattached')
  `).run(PRIMARY, REQUESTER);
  authorityDb.prepare(`
    INSERT INTO prompt_number_assignment_counters (project, next_number, updated_at)
    VALUES ('orphaned-reconciliation', 150, '2026-08-11T00:02:00.000Z')
  `).run();

  const replacement = assignPromptNumberWithDb(authorityDb, {
    project: 'orphaned-reconciliation', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
    requestKey: 'reconcile:requester:provisional-1', minimumNumber: 1,
  });
  const rows = authorityDb.prepare(`
    SELECT assignment_id, canonical_number, state, request_key, replaces_assignment_id
      FROM prompt_number_assignments
     WHERE project = 'orphaned-reconciliation'
     ORDER BY created_at, assignment_id
  `).all();

  assert.equal(replacement.canonicalNumber, 100);
  assert.deepEqual(rows.map(row => [row.canonical_number, row.state, row.replaces_assignment_id]), [
    [100, 'assigned', null],
  ]);
  assert.equal(rows[0].request_key, 'reconcile:requester:provisional-1');
  assert.equal(authorityDb.prepare(`
    SELECT next_number FROM prompt_number_assignment_counters WHERE project = 'orphaned-reconciliation'
  `).get().next_number, 150);
});

test('a live prior remains idempotent after an orphaned reissue', () => {
  const first = assignPromptNumberWithDb(authorityDb, {
    project: 'orphaned-reconciliation', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
    requestKey: 'reconcile:requester:provisional-1', minimumNumber: 1,
  });
  const second = assignPromptNumberWithDb(authorityDb, {
    project: 'orphaned-reconciliation', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
    requestKey: 'reconcile:requester:provisional-1', minimumNumber: 999,
  });
  assert.deepEqual(second, first);
  assert.equal(authorityDb.prepare(`
    SELECT COUNT(*) AS count FROM prompt_number_assignments WHERE project = 'orphaned-reconciliation'
  `).get().count, 1);
  assert.equal(authorityDb.prepare(`
    SELECT next_number FROM prompt_number_assignment_counters WHERE project = 'orphaned-reconciliation'
  `).get().next_number, 150);
});

test('a live assignment for the same request key is returned without a second row', () => {
  const first = assignPromptNumberWithDb(authorityDb, {
    project: 'live-idempotency', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
    requestKey: 'live-idempotency-key', minimumNumber: 200,
  });
  const second = assignPromptNumberWithDb(authorityDb, {
    project: 'live-idempotency', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
    requestKey: 'live-idempotency-key', minimumNumber: 999,
  });
  assert.deepEqual(second, first);
  assert.equal(authorityDb.prepare(`
    SELECT COUNT(*) AS count FROM prompt_number_assignments
     WHERE authority_node_id = ? AND request_key = 'live-idempotency-key'
  `).get(PRIMARY).count, 1);
});

test('non-authority queueing uses canonical_number and attaches the created row on both ledgers', async () => {
  assignPromptNumberWithDb(authorityDb, {
    project: 'remote', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
    requestKey: 'remote-seed', minimumNumber: 200,
  });
  queue.configurePromptNumberAssignments({
    localNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    requestAssignment: async input => assignPromptNumberWithDb(authorityDb, {
      project: input.project,
      sourceNodeId: input.sourceNodeId,
      authorityNodeId: input.authorityNodeId,
      requestKey: 'remote-live',
      minimumNumber: input.requesterFloor,
    }),
    attachAssignment: attachment => {
      bindPromptNumberAssignmentWithDb(authorityDb, attachment.assignmentId, attachment.queueRowId);
      return true;
    },
  });
  const assignment = await queue.waitForPromptNumberBlockForAllocation('remote');
  const queued = queue.assignAndEnqueue(
    'remote',
    '[Orbit] Prompt #NEXT — remote ledger attachment',
    null,
    'pending',
    null,
    { promptNumberAssignment: assignment },
  );
  const prompt = sourceDb.prepare('SELECT id, prompt_number FROM prompts WHERE id = ?').get(queued.id);
  const sourceLedger = sourceDb.prepare(`
    SELECT canonical_number, queue_row_id FROM prompt_number_assignments WHERE assignment_id = ?
  `).get(assignment.assignmentId);
  const authorityLedger = authorityDb.prepare(`
    SELECT canonical_number, queue_row_id FROM prompt_number_assignments WHERE assignment_id = ?
  `).get(assignment.assignmentId);
  assert.deepEqual(prompt, { id: queued.id, prompt_number: String(assignment.canonicalNumber) });
  assert.deepEqual(sourceLedger, { canonical_number: assignment.canonicalNumber, queue_row_id: queued.id });
  assert.deepEqual(authorityLedger, { canonical_number: assignment.canonicalNumber, queue_row_id: queued.id });
  console.log(`[prompt-number-ledger-6232] non-authority assigned_number=${assignment.canonicalNumber} queue_row_id=${queued.id}`);
});

test('relay attachment acknowledgement authenticates the source and stamps the authority ledger', () => {
  const assignment = assignPromptNumberWithDb(sourceDb, {
    project: 'relay-attachment', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
    requestKey: 'relay-attachment', minimumNumber: 300,
  });
  const sent = [];
  relay.__setPromptNumberBlockRelayTestHooks({
    currentNodeId: REQUESTER,
    send: message => { sent.push(message); return true; },
  });
  assert.equal(relay.reportPromptNumberAssignmentAttachment({
    assignmentId: assignment.assignmentId,
    project: assignment.project,
    queueRowId: 77,
    promptNumber: assignment.canonicalNumber,
    sourceNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
  }), true);
  const outbound = sent.find(message => message.type === 'prompt-number:assignment:attached');
  assert.ok(outbound);

  queue.configurePromptNumberAssignments({
    localNodeId: PRIMARY,
    authorityNodeId: PRIMARY,
    authorityReady: true,
  });
  relay.__setPromptNumberBlockRelayTestHooks({ currentNodeId: PRIMARY, send: () => true });
  relay.__handlePromptNumberBlockMessageForTests({
    ...outbound,
    sourceNodeId: REQUESTER,
    relayAuthenticated: true,
  });
  assert.equal(sourceDb.prepare(`
    SELECT queue_row_id FROM prompt_number_assignments WHERE assignment_id = ?
  `).get(assignment.assignmentId).queue_row_id, 77);
});

test('known historical unattached assignments are marked orphaned and remain reserved', () => {
  const orphanDb = getDatabase(join(root, 'orphan-recovery.db'));
  ensurePromptNumberAssignmentSchema(orphanDb);
  const known = [
    ['orbit-6213', 'orbit', 6213],
    ['orbit-6217', 'orbit', 6217],
    ['orbit-6230', 'orbit', 6230],
    ['blc-1134', 'blc', 1134],
    ['blc-1135', 'blc', 1135],
    ['blc-1136', 'blc', 1136],
  ];
  const insert = orphanDb.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'assigned', '2026-08-11T00:00:00.000Z')
  `);
  for (const [id, project, number] of known) {
    insert.run(id, project, number, number, PRIMARY, REQUESTER, `request-${id}`);
  }
  const result = reconcileUnattachedPromptNumberAssignmentsWithDb(orphanDb, {
    sourceNodeId: PRIMARY,
    authorityNodeId: PRIMARY,
    now: '2026-08-11T01:00:00.000Z',
  });
  assert.equal(result.orphaned, 6);
  assert.equal(orphanDb.prepare(`
    SELECT COUNT(*) AS count FROM prompt_number_assignments
     WHERE assignment_id IN ('orbit-6213','orbit-6217','orbit-6230','blc-1134','blc-1135','blc-1136')
       AND state = 'assigned' AND queue_row_id IS NULL
  `).get().count, 0);
  assert.equal(orphanDb.prepare(`
    SELECT COUNT(*) AS count FROM prompt_number_assignments
     WHERE assignment_id IN ('orbit-6213','orbit-6217','orbit-6230','blc-1134','blc-1135','blc-1136')
       AND state = 'orphaned' AND queue_row_id IS NULL
  `).get().count, 6);
  orphanDb.close();
});
