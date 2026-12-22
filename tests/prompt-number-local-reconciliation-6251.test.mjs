import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-local-reconciliation-6251-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeFileSync(join(root, 'config.json'), JSON.stringify({
  projectsRoot: root,
  projects: {
    'origin-project': { path: root, nextPromptNumber: 1 },
    'affected-project': { path: root, nextPromptNumber: 1 },
    'timeout-project': { path: root, nextPromptNumber: 1 },
    'refused-project': { path: root, nextPromptNumber: 1 },
    'cascade-project': { path: root, nextPromptNumber: 1 },
    'cycle-project': { path: root, nextPromptNumber: 1 },
    'cancelled-project': { path: root, nextPromptNumber: 1 },
    'rollback-project': { path: root, nextPromptNumber: 1 },
  },
}));
process.env.ORBIT_CONFIG_DIR = root;

const queue = await import('../src/queue.js');
const { assignProvisionalPromptNumberWithDb, bindPromptNumberAssignmentWithDb } = await import('../src/prompt-number-block-leases.js');

const PRIMARY = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';

await queue.initQueue();
const db = queue.getDb();

function createProvisionalRows(project, numbers) {
  return numbers.map(number => {
    const provisional = assignProvisionalPromptNumberWithDb(db, {
      project,
      sourceNodeId: REQUESTER,
      authorityNodeId: PRIMARY,
      requestKey: `${project}-${number}-${randomUUID()}`,
      minimumNumber: number,
    });
    assert.equal(provisional.number, number);
    const row = db.prepare(`
      INSERT INTO prompts (project, content, status, prompt_number)
      VALUES (?, ?, 'pending', ?)
    `).run(project, `[Orbit] Prompt #${number} — provisional row`, String(number));
    bindPromptNumberAssignmentWithDb(db, provisional.assignmentId, row.lastInsertRowid);
    return { ...provisional, rowId: row.lastInsertRowid };
  });
}

async function applyReconciliations(project, reconciliations) {
  queue.configurePromptNumberAssignments({
    localNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    requestAssignment: async () => ({
      assignmentId: randomUUID(),
      project,
      number: 900000,
      canonicalNumber: 900000,
      authorityNodeId: PRIMARY,
      sourceNodeId: REQUESTER,
      requestKey: randomUUID(),
      state: 'assigned',
      createdAt: '2026-08-11T00:00:00.000Z',
      reconciliations,
    }),
  });
  return queue.waitForPromptNumberBlockForAllocation(project);
}

test.after(() => {
  try { db.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

test('local reconciliation failure is not reported as a primary refusal', async () => {
  const provisional = assignProvisionalPromptNumberWithDb(db, {
    project: 'affected-project',
    sourceNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    requestKey: 'local-reconciliation-provisional',
    minimumNumber: 1,
  });
  const provisionalRow = db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES ('affected-project', ?, 'pending', ?)
  `).run('[Orbit] Prompt #1 — provisional row', String(provisional.number));
  bindPromptNumberAssignmentWithDb(db, provisional.assignmentId, provisionalRow.lastInsertRowid);
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES ('affected-project', 'existing canonical row', 'completed', '42')
  `).run();

  queue.configurePromptNumberAssignments({
    localNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    requestAssignment: async input => ({
      assignmentId: 'origin-assignment-local-failure',
      project: input.project,
      number: 2,
      canonicalNumber: 2,
      authorityNodeId: PRIMARY,
      sourceNodeId: REQUESTER,
      requestKey: 'origin-request-local-failure',
      state: 'assigned',
      createdAt: '2026-08-11T00:00:00.000Z',
      reconciliations: [{
        assignmentId: provisional.assignmentId,
        project: 'affected-project',
        canonicalNumber: 42,
      }],
    }),
  });

  await assert.rejects(
    queue.waitForPromptNumberBlockForAllocation('origin-project'),
    error => error.name === 'PromptNumberLocalOperationError'
      && error.code === 'PROMPT_NUMBER_LOCAL_OPERATION_FAILED'
      && error.operation === 'apply prompt-number reconciliation'
      && error.project === 'affected-project'
      && !error.name.includes('PromptNumberAuthorityRefusedError')
      && !error.message.includes('refused a live assignment'),
  );

  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count FROM prompt_number_assignments
     WHERE assignment_id = 'origin-assignment-local-failure'
  `).get().count, 1);
  assert.equal(db.prepare(`
    SELECT queue_row_id FROM prompt_number_assignments
     WHERE assignment_id = 'origin-assignment-local-failure'
  `).get().queue_row_id, null);
  assert.equal(db.prepare(`
    SELECT prompt_number FROM prompts WHERE id = ?
  `).get(provisionalRow.lastInsertRowid).prompt_number, String(provisional.number));
});

test('a genuine relay timeout remains unreachable even with provisionalOverride', async () => {
  queue.configurePromptNumberAssignments({
    localNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    requestAssignment: async () => {
      throw Object.assign(new Error('assignment relay timed out'), { code: 'timeout' });
    },
  });

  await assert.rejects(
    queue.waitForPromptNumberBlockForAllocation('timeout-project'),
    error => error.name === 'PromptNumberAuthorityUnreachableError'
      && error.code === 'PROMPT_NUMBER_AUTHORITY_UNREACHABLE'
      && /timed out/i.test(error.cause?.message),
  );
  await assert.rejects(queue.waitForPromptNumberBlockForAllocation('timeout-project', {
    provisionalOverride: true,
  }), error => error.code === 'PROVISIONAL_PROMPT_NUMBERS_RETIRED');
});

test('a genuine authority refusal remains PromptNumberAuthorityRefusedError', async () => {
  queue.configurePromptNumberAssignments({
    localNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    requestAssignment: async () => {
      throw Object.assign(new Error('authority denied issuance'), { code: 'lease_issue_failed' });
    },
  });

  await assert.rejects(
    queue.waitForPromptNumberBlockForAllocation('refused-project'),
    error => error.name === 'PromptNumberAuthorityRefusedError'
      && error.code === 'PROMPT_NUMBER_AUTHORITY_REFUSED'
      && /check the account settings/i.test(error.message)
      && /authority denied issuance/i.test(error.cause?.message),
  );
});

test('reconciliation applies a contiguous cascade highest target first', async () => {
  const rows = createProvisionalRows('cascade-project', [6204, 6205, 6206, 6207, 6208, 6209]);
  await applyReconciliations('cascade-project', rows.map((row, index) => ({
    assignmentId: row.assignmentId,
    project: 'cascade-project',
    canonicalNumber: 6205 + index,
  })));

  assert.deepEqual(db.prepare(`
    SELECT prompt_number FROM prompts WHERE project = 'cascade-project' ORDER BY id
  `).all().map(row => row.prompt_number), ['6205', '6206', '6207', '6208', '6209', '6210']);
});

test('reconciliation stages a two-row number swap', async () => {
  const rows = createProvisionalRows('cycle-project', [701, 702]);
  await applyReconciliations('cycle-project', [
    { assignmentId: rows[0].assignmentId, project: 'cycle-project', canonicalNumber: 702 },
    { assignmentId: rows[1].assignmentId, project: 'cycle-project', canonicalNumber: 701 },
  ]);

  assert.deepEqual(db.prepare(`
    SELECT prompt_number FROM prompts WHERE project = 'cycle-project' ORDER BY id
  `).all().map(row => row.prompt_number), ['702', '701']);
});

test('reconciliation may use a number held by a cancelled row', async () => {
  const rows = createProvisionalRows('cancelled-project', [109, 110]);
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES ('cancelled-project', 'cancelled row', 'cancelled', '111')
  `).run();
  await applyReconciliations('cancelled-project', [
    { assignmentId: rows[0].assignmentId, project: 'cancelled-project', canonicalNumber: 111 },
    { assignmentId: rows[1].assignmentId, project: 'cancelled-project', canonicalNumber: 112 },
  ]);

  assert.deepEqual(db.prepare(`
    SELECT prompt_number FROM prompts WHERE project = 'cancelled-project' AND status = 'pending' ORDER BY id
  `).all().map(row => row.prompt_number), ['111', '112']);
});

test('a failed reconciliation rolls back every prior row update', async () => {
  const rows = createProvisionalRows('rollback-project', [300, 301]);
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES ('rollback-project', 'unmapped occupied target', 'pending', '302')
  `).run();

  await assert.rejects(
    applyReconciliations('rollback-project', [
      { assignmentId: rows[0].assignmentId, project: 'rollback-project', canonicalNumber: 400 },
      { assignmentId: rows[1].assignmentId, project: 'rollback-project', canonicalNumber: 302 },
    ]),
    error => error.name === 'PromptNumberLocalOperationError',
  );
  assert.deepEqual(db.prepare(`
    SELECT prompt_number FROM prompts WHERE project = 'rollback-project' AND status = 'pending' ORDER BY id
  `).all().map(row => row.prompt_number), ['300', '301', '302']);
});
