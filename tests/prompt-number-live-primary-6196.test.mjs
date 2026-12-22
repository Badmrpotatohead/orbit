import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-live-6196-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeFileSync(join(root, 'config.json'), JSON.stringify({
  projectsRoot: root,
  projects: {
    reachable: { path: root, nextPromptNumber: 7000 },
    concurrent: { path: root, nextPromptNumber: 1 },
    primary: { path: root, nextPromptNumber: 1 },
    offline: { path: root, nextPromptNumber: 1 },
  },
}));
process.env.ORBIT_CONFIG_DIR = root;

const queue = await import('../src/queue.js');
const { seedLegacyProvisional } = await import('./fixtures/legacy-provisional-numbering.mjs');
const { getDatabase } = await import('../src/db-driver.js');
const {
  assignPromptNumberWithDb,
  bindPromptNumberAssignmentWithDb,
  ensurePromptNumberAssignmentSchema,
  reconcilePromptNumberBlockLeaseCursorsWithDb,
  reconcileUnattachedPromptNumberAssignmentsWithDb,
} = await import('../src/prompt-number-block-leases.js');

const PRIMARY = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';

await queue.initQueue();
const requesterDb = queue.getDb();
const authorityDb = getDatabase(join(root, 'authority.db'));
ensurePromptNumberAssignmentSchema(authorityDb);

function primaryAssignment(input) {
  return assignPromptNumberWithDb(authorityDb, {
    project: input.project,
    sourceNodeId: input.sourceNodeId || input.nodeId,
    authorityNodeId: input.authorityNodeId,
    requestKey: input.requestKey || randomUUID(),
    minimumNumber: input.requesterFloor,
    provisionalAssignments: input.provisionalAssignments,
  });
}

test.after(() => {
  try { authorityDb.close(); } catch { /* already closed */ }
  try { requesterDb.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

test('reachable requester uses exactly the live primary assignment and advances only the authority lease cursor', async () => {
  requesterDb.prepare(`
    INSERT INTO prompt_number_block_leases
      (lease_id, project, node_id, start_number, end_number, next_number,
       authority_node_id, request_key, issued_at, accepted_at)
    VALUES ('historical-requester', 'reachable', ?, 6137, 6648, 6196, ?, 'old-block', ?, ?)
  `).run(REQUESTER, REQUESTER, new Date().toISOString(), new Date().toISOString());
  authorityDb.prepare(`
    INSERT INTO prompt_number_block_leases
      (lease_id, project, node_id, start_number, end_number, next_number,
       authority_node_id, request_key, issued_at, accepted_at)
    VALUES ('historical-authority', 'reachable', ?, 7000, 7511, 7000, ?, 'old-authority-block', ?, ?)
  `).run(REQUESTER, PRIMARY, new Date().toISOString(), new Date().toISOString());

  let liveRequests = 0;
  queue.configurePromptNumberAssignments({
    localNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    requestAssignment: async input => {
      liveRequests += 1;
      return primaryAssignment(input);
    },
    attachAssignment: input => {
      bindPromptNumberAssignmentWithDb(authorityDb, input.assignmentId, input.queueRowId);
      return true;
    },
  });
  const before = requesterDb.prepare(`
    SELECT next_number FROM prompt_number_block_leases WHERE lease_id = 'historical-requester'
  `).get().next_number;
  const authorityBefore = authorityDb.prepare(`
    SELECT next_number FROM prompt_number_block_leases WHERE lease_id = 'historical-authority'
  `).get().next_number;
  const assignment = await queue.waitForPromptNumberBlockForAllocation('reachable');
  const queued = queue.assignAndEnqueue(
    'reachable',
    '[Orbit] Prompt #NEXT — live primary fixture',
    null,
    'pending',
    null,
    { promptNumberAssignment: assignment },
  );
  const row = requesterDb.prepare(`SELECT prompt_number, content, metadata FROM prompts WHERE id = ?`).get(queued.id);

  assert.equal(liveRequests, 1);
  assert.equal(assignment.number, 7000);
  assert.equal(assignment.canonicalNumber, 7000);
  assert.equal(row.prompt_number, String(assignment.number));
  assert.match(row.content, /Prompt #7000/);
  assert.equal(JSON.parse(row.metadata).promptNumberAllocation, 'primary-live-assignment');
  assert.equal(requesterDb.prepare(`SELECT next_number FROM prompt_number_block_leases WHERE lease_id = 'historical-requester'`).get().next_number, before);
  assert.equal(requesterDb.prepare(`SELECT COUNT(*) AS count FROM prompt_number_block_leases`).get().count, 1);
  assert.equal(authorityBefore, 7000);
  assert.equal(authorityDb.prepare(`SELECT next_number FROM prompt_number_block_leases WHERE lease_id = 'historical-authority'`).get().next_number, 7001);
  assert.equal(authorityDb.prepare(`SELECT COUNT(*) AS count FROM prompt_number_block_leases`).get().count, 1);
  assert.equal(requesterDb.prepare(`
    SELECT queue_row_id FROM prompt_number_assignments WHERE assignment_id = ?
  `).get(assignment.assignmentId).queue_row_id, queued.id);
  assert.equal(authorityDb.prepare(`
    SELECT queue_row_id FROM prompt_number_assignments WHERE assignment_id = ?
  `).get(assignment.assignmentId).queue_row_id, queued.id);
  console.log(`[prompt-number-live] non-authority assigned_number=${assignment.canonicalNumber} queue_row_id=${queued.id}`);
});

test('two simultaneous primary requests receive distinct atomic assignments', async () => {
  const request = requestKey => Promise.resolve().then(() => assignPromptNumberWithDb(authorityDb, {
    project: 'concurrent',
    sourceNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    requestKey,
    minimumNumber: 7000,
  }));
  const [first, second] = await Promise.all([request('concurrent-a'), request('concurrent-b')]);
  assert.notEqual(first.number, second.number);
  assert.deepEqual([first.number, second.number].sort((a, b) => a - b), [7000, 7001]);
  assert.equal(authorityDb.prepare(`
    SELECT COUNT(DISTINCT canonical_number) AS count
      FROM prompt_number_assignments WHERE project = 'concurrent' AND state = 'assigned'
  `).get().count, 2);
});

test('the primary queues through the same atomic assignment ledger path', async () => {
  queue.configurePromptNumberAssignments({
    localNodeId: PRIMARY,
    authorityNodeId: PRIMARY,
    authorityReady: true,
  });
  const assignment = await queue.waitForPromptNumberBlockForAllocation('primary');
  const queued = queue.assignAndEnqueue(
    'primary',
    '[Orbit] Prompt #NEXT — primary local fixture',
    null,
    'pending',
    null,
    { promptNumberAssignment: assignment },
  );
  const ledger = requesterDb.prepare(`
    SELECT state, assigned_number, canonical_number, source_node_id, authority_node_id, queue_row_id
      FROM prompt_number_assignments WHERE assignment_id = ?
  `).get(assignment.assignmentId);
  assert.deepEqual(ledger, {
    state: 'assigned',
    assigned_number: Number(queued.promptNumber),
    canonical_number: Number(queued.promptNumber),
    source_node_id: PRIMARY,
    authority_node_id: PRIMARY,
    queue_row_id: queued.id,
  });
});

test('unreachable primary refuses all allocation; historical provisional rows reconcile on reconnect', async () => {
  const unreachable = Object.assign(new Error('roster says last seen never'), { code: 'node_offline' });
  queue.configurePromptNumberAssignments({
    localNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    requestAssignment: async () => { throw unreachable; },
  });

  await assert.rejects(
    queue.waitForPromptNumberBlockForAllocation('offline'),
    error => error.code === 'PROMPT_NUMBER_AUTHORITY_UNREACHABLE'
      && error.message.includes(PRIMARY)
      && /unreachable/i.test(error.message),
  );
  assert.equal(requesterDb.prepare(`SELECT COUNT(*) AS count FROM prompts WHERE project = 'offline'`).get().count, 0);

  await assert.rejects(queue.waitForPromptNumberBlockForAllocation('offline', {
    provisionalOverride: true,
  }), error => error.code === 'PROVISIONAL_PROMPT_NUMBERS_RETIRED');
  const { provisional, queued } = seedLegacyProvisional(requesterDb, {
    project: 'offline', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
  });
  const provisionalRow = requesterDb.prepare(`SELECT prompt_number, metadata FROM prompts WHERE id = ?`).get(queued.id);
  const provisionalMetadata = JSON.parse(provisionalRow.metadata);
  assert.equal(provisional.state, 'provisional');
  assert.equal(provisional.sourceNodeId, REQUESTER);
  assert.equal(provisionalMetadata.promptNumberProvisional, true);
  assert.equal(provisionalMetadata.promptNumberReconciliationRequired, true);

  assignPromptNumberWithDb(authorityDb, {
    project: 'offline', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requestKey: 'seed-before-reconnect', minimumNumber: 10,
  });
  queue.configurePromptNumberAssignments({
    localNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    requestAssignment: async input => primaryAssignment(input),
  });
  const reconnectAssignment = await queue.waitForPromptNumberBlockForAllocation('offline');
  queue.assignAndEnqueue(
    'offline',
    '[Orbit] Prompt #NEXT — post-reconciliation fixture',
    null,
    'pending',
    null,
    { promptNumberAssignment: reconnectAssignment },
  );

  const reconciled = requesterDb.prepare(`SELECT prompt_number, content, metadata FROM prompts WHERE id = ?`).get(queued.id);
  const assignmentLedger = requesterDb.prepare(`
    SELECT state, assigned_number, canonical_number, source_node_id
      FROM prompt_number_assignments WHERE assignment_id = ?
  `).get(provisional.assignmentId);
  assert.notEqual(reconciled.prompt_number, provisionalRow.prompt_number);
  assert.match(reconciled.content, new RegExp(`Prompt #${reconciled.prompt_number}\\b`));
  assert.equal(JSON.parse(reconciled.metadata).promptNumberProvisional, false);
  assert.deepEqual(assignmentLedger, {
    state: 'reconciled',
    assigned_number: Number(provisionalRow.prompt_number),
    canonical_number: Number(reconciled.prompt_number),
    source_node_id: REQUESTER,
  });
  assert.ok(requesterDb.prepare(`
    SELECT 1 FROM prompt_number_collision_ledger
     WHERE original_prompt_number = ? AND resolved_prompt_number = ? AND source_node = ?
  `).get(provisionalRow.prompt_number, reconciled.prompt_number, REQUESTER));
});

test('known unattached live assignments are marked orphaned and remain reserved', () => {
  const rows = [
    ['orphan-orbit-6213', 'orbit', 6213],
    ['orphan-orbit-6217', 'orbit', 6217],
    ['orphan-orbit-6230', 'orbit', 6230],
    ['orphan-blc-1134', 'blc', 1134],
    ['orphan-blc-1135', 'blc', 1135],
    ['orphan-blc-1136', 'blc', 1136],
  ];
  const insert = requesterDb.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'assigned', ?)
  `);
  for (const [assignmentId, project, number] of rows) {
    insert.run(assignmentId, project, number, number, PRIMARY, REQUESTER, `request-${assignmentId}`, new Date().toISOString());
  }

  const recovery = reconcileUnattachedPromptNumberAssignmentsWithDb(requesterDb, {
    sourceNodeId: REQUESTER,
    now: '2026-08-11T00:00:00.000Z',
  });
  assert.equal(recovery.orphaned, 6);
  assert.deepEqual(requesterDb.prepare(`
    SELECT project, canonical_number, state, queue_row_id, orphaned_at
      FROM prompt_number_assignments
     WHERE assignment_id LIKE 'orphan-%'
     ORDER BY project, canonical_number
  `).all(), [
    { project: 'blc', canonical_number: 1134, state: 'orphaned', queue_row_id: null, orphaned_at: '2026-08-11T00:00:00.000Z' },
    { project: 'blc', canonical_number: 1135, state: 'orphaned', queue_row_id: null, orphaned_at: '2026-08-11T00:00:00.000Z' },
    { project: 'blc', canonical_number: 1136, state: 'orphaned', queue_row_id: null, orphaned_at: '2026-08-11T00:00:00.000Z' },
    { project: 'orbit', canonical_number: 6213, state: 'orphaned', queue_row_id: null, orphaned_at: '2026-08-11T00:00:00.000Z' },
    { project: 'orbit', canonical_number: 6217, state: 'orphaned', queue_row_id: null, orphaned_at: '2026-08-11T00:00:00.000Z' },
    { project: 'orbit', canonical_number: 6230, state: 'orphaned', queue_row_id: null, orphaned_at: '2026-08-11T00:00:00.000Z' },
  ]);
  assert.throws(() => insert.run(
    'duplicate-orbit-6217', 'orbit', 6217, 6217, PRIMARY, REQUESTER,
    'request-duplicate-orbit-6217', new Date().toISOString(),
  ), /UNIQUE constraint failed/);
});

test('lease cursor stops at an unissued gap instead of advancing past it', () => {
  authorityDb.prepare(`
    INSERT INTO prompt_number_block_leases
      (lease_id, project, node_id, start_number, end_number, next_number,
       authority_node_id, request_key, issued_at, accepted_at)
    VALUES ('gap-lease', 'gap', ?, 8000, 8511, 8000, ?, 'gap-block', ?, ?)
  `).run(REQUESTER, PRIMARY, new Date().toISOString(), new Date().toISOString());
  const insert = authorityDb.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, created_at)
    VALUES (?, 'gap', ?, ?, ?, ?, ?, 'assigned', ?)
  `);
  insert.run('gap-8000', 8000, 8000, PRIMARY, REQUESTER, 'gap-request-8000', new Date().toISOString());
  insert.run('gap-8002', 8002, 8002, PRIMARY, REQUESTER, 'gap-request-8002', new Date().toISOString());
  const result = reconcilePromptNumberBlockLeaseCursorsWithDb(authorityDb, {
    project: 'gap', authorityNodeId: PRIMARY,
  });
  assert.deepEqual(result, { advancedLeases: 1, advancedNumbers: 1 });
  assert.equal(authorityDb.prepare(`SELECT next_number FROM prompt_number_block_leases WHERE lease_id = 'gap-lease'`).get().next_number, 8001);
});

test('queue insert treats canonical_number as authoritative and binds the accepted assignment', async () => {
  requesterDb.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES ('canonical', 'local history', 'completed', '100')
  `).run();
  queue.configurePromptNumberAssignments({
    localNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    requestAssignment: async input => ({
      assignmentId: 'canonical-live-assignment',
      project: input.project,
      number: 9000,
      canonicalNumber: 9001,
      authorityNodeId: PRIMARY,
      sourceNodeId: REQUESTER,
      requestKey: 'canonical-live-request',
      state: 'assigned',
      createdAt: '2026-08-11T00:00:00.000Z',
    }),
  });
  const assignment = await queue.waitForPromptNumberBlockForAllocation('canonical');
  const queued = queue.assignAndEnqueue(
    'canonical',
    '[Orbit] Prompt #NEXT — canonical number fixture',
    null,
    'pending',
    null,
    { promptNumberAssignment: assignment },
  );
  const promptRow = requesterDb.prepare(`
    SELECT id, prompt_number, content FROM prompts WHERE id = ?
  `).get(queued.id);
  const assignmentRow = requesterDb.prepare(`
    SELECT assigned_number, canonical_number, queue_row_id, state
      FROM prompt_number_assignments WHERE assignment_id = 'canonical-live-assignment'
  `).get();
  assert.deepEqual(promptRow, {
    id: queued.id,
    prompt_number: '9001',
    content: '[Orbit] Prompt #9001 — canonical number fixture',
  });
  assert.deepEqual(assignmentRow, {
    assigned_number: 9000,
    canonical_number: 9001,
    queue_row_id: queued.id,
    state: 'assigned',
  });
  console.log(`[prompt-number-live] verification local_max=100 canonical_number=9001 queue_row_id=${queued.id}`);
});

test('a live assignment whose insert fails is explicitly marked orphaned', async () => {
  queue.configurePromptNumberAssignments({
    localNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    requestAssignment: async input => ({
      assignmentId: 'failed-live-assignment',
      project: input.project,
      number: 9100,
      canonicalNumber: 9100,
      authorityNodeId: PRIMARY,
      sourceNodeId: REQUESTER,
      requestKey: 'failed-live-request',
      state: 'assigned',
      createdAt: '2026-08-11T00:00:00.000Z',
    }),
  });
  const assignment = await queue.waitForPromptNumberBlockForAllocation('failed-insert');
  requesterDb.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES ('failed-insert', 'conflicting row', 'completed', '9100')
  `).run();
  assert.throws(() => queue.assignAndEnqueue(
    'failed-insert',
    '[Orbit] Prompt #NEXT — must fail',
    null,
    'pending',
    null,
    { promptNumberAssignment: assignment },
  ), error => error.code === 'PROMPT_NUMBER_ASSIGNMENT_CONFLICT');
  const leaked = requesterDb.prepare(`
    SELECT state, queue_row_id, orphaned_at, orphan_reason
      FROM prompt_number_assignments WHERE assignment_id = 'failed-live-assignment'
  `).get();
  assert.equal(leaked.state, 'orphaned');
  assert.equal(leaked.queue_row_id, null);
  assert.ok(leaked.orphaned_at);
  assert.match(leaked.orphan_reason, /queue insert failed/);
});

test('legacy assignment schema migrates without losing unattached records', () => {
  const legacyDb = getDatabase(join(root, 'legacy-assignment-schema.db'));
  try {
    legacyDb.exec(`
      CREATE TABLE prompt_number_assignments (
        assignment_id TEXT PRIMARY KEY,
        project TEXT NOT NULL,
        assigned_number INTEGER NOT NULL CHECK (assigned_number > 0),
        canonical_number INTEGER CHECK (canonical_number IS NULL OR canonical_number > 0),
        authority_node_id TEXT NOT NULL,
        source_node_id TEXT NOT NULL,
        request_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('assigned', 'provisional', 'reconciled')),
        queue_row_id INTEGER,
        created_at TEXT NOT NULL,
        reconciled_at TEXT,
        UNIQUE(authority_node_id, request_key)
      );
      INSERT INTO prompt_number_assignments
        (assignment_id, project, assigned_number, canonical_number, authority_node_id,
         source_node_id, request_key, state, created_at)
      VALUES ('legacy-orphan', 'orbit', 6217, 6217,
              '${PRIMARY}', '${REQUESTER}', 'legacy-orphan-request', 'assigned',
              '2026-08-11T00:00:00.000Z');
    `);
    ensurePromptNumberAssignmentSchema(legacyDb);
    const columns = new Set(legacyDb.prepare('PRAGMA table_info(prompt_number_assignments)').all().map(row => row.name));
    assert.ok(columns.has('orphaned_at'));
    assert.ok(columns.has('orphan_reason'));
    const recovery = reconcileUnattachedPromptNumberAssignmentsWithDb(legacyDb, {
      sourceNodeId: REQUESTER,
      now: '2026-08-11T00:01:00.000Z',
    });
    assert.equal(recovery.orphaned, 1);
    assert.deepEqual(legacyDb.prepare(`
      SELECT assignment_id, canonical_number, state, queue_row_id, orphaned_at
        FROM prompt_number_assignments
    `).get(), {
      assignment_id: 'legacy-orphan',
      canonical_number: 6217,
      state: 'orphaned',
      queue_row_id: null,
      orphaned_at: '2026-08-11T00:01:00.000Z',
    });
  } finally {
    legacyDb.close();
  }
});
