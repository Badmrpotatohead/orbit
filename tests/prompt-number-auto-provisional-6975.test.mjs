import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-auto-provisional-6975-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeFileSync(join(root, 'config.json'), JSON.stringify({
  projectsRoot: root,
  settings: { queueWithProvisionalNumbersWhenPrimaryOffline: false },
  projects: {
    off: { path: root, nextPromptNumber: 1 },
    automatic: { path: root, nextPromptNumber: 1 },
    reachable: { path: root, nextPromptNumber: 1 },
    renumber: { path: root, nextPromptNumber: 1 },
    retryable: { path: root, nextPromptNumber: 1 },
  },
}));
process.env.ORBIT_CONFIG_DIR = root;

const queue = await import('../src/queue.js');
const { seedLegacyProvisional } = await import('./fixtures/legacy-provisional-numbering.mjs');
const { mutateConfig } = await import('../src/config.js');

const PRIMARY = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';

await queue.initQueue();
const db = queue.getDb();

test.after(async () => {
  await (await import('../src/git-executor.js')).resetGitExecutorForTests();
  try { db.close(); } catch { /* already closed */ }
  try { rmSync(root, { recursive: true, force: true }); }
  catch (error) {
    if (error.code !== 'EBUSY') throw error;
    console.warn('Windows retained the disposable authority fixture directory until process exit.');
  }
});

function setAutomaticProvisional(enabled) {
  mutateConfig((config) => {
    config.settings = {
      ...(config.settings || {}),
      queueWithProvisionalNumbersWhenPrimaryOffline: enabled === true,
    };
  });
}

function configureRequester(requestAssignment) {
  queue.configurePromptNumberAssignments({
    localNodeId: REQUESTER,
    authorityNodeId: PRIMARY,
    authorityReady: true,
    requestAssignment,
  });
}

function assignmentFor(input, overrides = {}) {
  return {
    assignmentId: `assignment-${randomUUID()}`,
    project: input.project,
    number: 9000,
    canonicalNumber: 9000,
    authorityNodeId: PRIMARY,
    sourceNodeId: REQUESTER,
    requestKey: randomUUID(),
    state: 'assigned',
    createdAt: '2026-09-11T00:00:00.000Z',
    ...overrides,
  };
}

test('setting off refuses offline queueing including the former one-action override', async () => {
  setAutomaticProvisional(false);
  configureRequester(async () => {
    throw Object.assign(new Error('primary transport is offline'), { code: 'node_offline' });
  });

  await assert.rejects(
    queue.waitForPromptNumberBlockForAllocation('off'),
    error => error.code === 'PROMPT_NUMBER_AUTHORITY_UNREACHABLE',
  );
  await assert.rejects(queue.waitForPromptNumberBlockForAllocation('off', { provisionalOverride: true }),
    error => error.code === 'PROVISIONAL_PROMPT_NUMBERS_RETIRED' && /retired in #8406/.test(error.message));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM prompt_number_assignments WHERE project='off'").get().n, 0);
  assert.equal(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).settings.queueWithProvisionalNumbersWhenPrimaryOffline, false);
});

test('legacy setting on cannot allocate while the primary is unreachable', async () => {
  setAutomaticProvisional(true);
  configureRequester(async () => {
    throw Object.assign(new Error('primary roster reports offline'), { code: 'node_offline' });
  });

  const outcomes = await Promise.allSettled([
    queue.waitForPromptNumberBlockForAllocation('automatic'),
    queue.waitForPromptNumberBlockForAllocation('automatic'),
    queue.waitForPromptNumberBlockForAllocation('automatic'),
  ]);
  for (const outcome of outcomes) {
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.reason.code, 'PROMPT_NUMBER_AUTHORITY_UNREACHABLE');
  }
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM prompt_number_assignments WHERE project='automatic'").get().n, 0);
});

test('setting on never bypasses a reachable primary assignment', async () => {
  setAutomaticProvisional(true);
  let requests = 0;
  configureRequester(async input => {
    requests += 1;
    return assignmentFor(input, { number: 4401, canonicalNumber: 4401 });
  });

  const assignment = await queue.waitForPromptNumberBlockForAllocation('reachable');
  const queued = queue.assignAndEnqueue(
    'reachable',
    '[Orbit] Prompt #NEXT — canonical primary assignment',
    null,
    'pending',
    null,
    { promptNumberAssignment: assignment },
  );
  const metadata = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(queued.id).metadata);
  assert.equal(requests, 1);
  assert.equal(assignment.state, 'assigned');
  assert.equal(metadata.promptNumberProvisional, false);
  assert.equal(metadata.promptNumberReconciliationRequired, false);
  assert.equal(queued.numberAllocationProvisional, false);
});

test('reconciliation renumbers the queued row, rewrites dependencies, and retains the collision audit', async () => {
  setAutomaticProvisional(true);
  configureRequester(async () => {
    throw Object.assign(new Error('primary offline'), { code: 'node_offline' });
  });
  const { provisional, queued } = seedLegacyProvisional(db, {
    project: 'renumber', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
  });
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number, depends_on)
    VALUES ('renumber', 'depends_on: #1\n[Orbit] dependent', 'pending', '2', '1')
  `).run();

  configureRequester(async input => assignmentFor(input, {
    number: 4,
    canonicalNumber: 4,
    reconciliations: [{ assignmentId: provisional.assignmentId, project: 'renumber', canonicalNumber: 7 }],
  }));
  await queue.waitForPromptNumberBlockForAllocation('renumber');

  const row = db.prepare('SELECT prompt_number, content, metadata FROM prompts WHERE id = ?').get(queued.id);
  const dependent = db.prepare("SELECT prompt_number, content, depends_on FROM prompts WHERE project = 'renumber' AND id != ?").get(queued.id);
  const metadata = JSON.parse(row.metadata);
  assert.equal(row.prompt_number, '7');
  assert.match(row.content, /Prompt #7/);
  assert.equal(dependent.depends_on, '7');
  assert.match(dependent.content, /depends_on: 7/);
  assert.equal(metadata.promptNumberReconciliationStatus, 'reconciled');
  assert.equal(metadata.promptNumberReconciliationRequired, false);
  assert.ok(db.prepare(`
    SELECT 1 FROM prompt_number_collision_ledger
     WHERE queue_row_id = ? AND resolved_prompt_number = '7' AND state = 'reconciled'
  `).get(queued.id));
});

test('a reconciliation failure remains visible and retryable across restart', async () => {
  setAutomaticProvisional(true);
  configureRequester(async () => {
    throw Object.assign(new Error('primary offline'), { code: 'node_offline' });
  });
  const { provisional, queued } = seedLegacyProvisional(db, {
    project: 'retryable', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
  });
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES ('retryable', 'occupied canonical row', 'pending', '42')
  `).run();

  configureRequester(async input => assignmentFor(input, {
    number: 4,
    canonicalNumber: 4,
    reconciliations: [{ assignmentId: provisional.assignmentId, project: 'retryable', canonicalNumber: 42 }],
  }));
  await assert.rejects(
    queue.waitForPromptNumberBlockForAllocation('retryable'),
    error => error.code === 'PROMPT_NUMBER_LOCAL_OPERATION_FAILED',
  );
  const failedRow = db.prepare('SELECT prompt_number, metadata FROM prompts WHERE id = ?').get(queued.id);
  const failedMetadata = JSON.parse(failedRow.metadata);
  assert.equal(failedRow.prompt_number, String(provisional.number));
  assert.equal(failedMetadata.promptNumberReconciliationRequired, true);
  assert.equal(failedMetadata.promptNumberReconciliationStatus, 'failed');
  assert.match(failedMetadata.promptNumberReconciliationError, /already uses|constraint|occupied/i);

  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { readFileSync } from 'node:fs';
    import { getDatabase } from './src/db-driver.js';
    const root = process.env.ORBIT_CONFIG_DIR;
    const config = JSON.parse(readFileSync(root + '/config.json', 'utf8'));
    const db = getDatabase(root + '/queue.db');
    const row = db.prepare('SELECT metadata FROM prompts WHERE id = ${queued.id}').get();
    console.log(JSON.stringify({ enabled: config.settings.queueWithProvisionalNumbersWhenPrimaryOffline, metadata: JSON.parse(row.metadata) }));
    db.close();
  `], {
    cwd: process.cwd(),
    env: { ...process.env, ORBIT_CONFIG_DIR: root },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  const afterRestart = JSON.parse(child.stdout.trim());
  assert.equal(afterRestart.enabled, true);
  assert.equal(afterRestart.metadata.promptNumberReconciliationRequired, true);
  assert.equal(afterRestart.metadata.promptNumberReconciliationStatus, 'failed');

  db.prepare('DELETE FROM prompts WHERE project = ? AND prompt_number = ?').run('retryable', '42');
  configureRequester(async input => assignmentFor(input, {
    number: 5,
    canonicalNumber: 5,
    reconciliations: [{ assignmentId: provisional.assignmentId, project: 'retryable', canonicalNumber: 42 }],
  }));
  await queue.waitForPromptNumberBlockForAllocation('retryable');
  const retried = JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(queued.id).metadata);
  assert.equal(retried.promptNumberReconciliationRequired, false);
  assert.equal(retried.promptNumberReconciliationStatus, 'reconciled');
  assert.equal(retried.promptNumberReconciliationError, null);
  assert.equal(retried.promptNumberAllocationWarning, null);
});
