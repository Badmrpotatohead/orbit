import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-reseat-6276-${randomUUID()}`);
const configDir = join(root, 'config');
const projectRoot = join(root, 'project');
mkdirSync(configDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
writeFileSync(join(projectRoot, 'COMPLETION_LOG.md'), '# Completion Log\n\n## PROMPT #300 — historical completion\n');
for (const args of [
  ['init'],
  ['config', 'user.email', 'orbit-test@example.invalid'],
  ['config', 'user.name', 'Orbit Test'],
  ['add', 'COMPLETION_LOG.md'],
  ['commit', '-m', '[Demo] Prompt #301 — git-only history'],
]) {
  const result = spawnSync('git', ['-C', projectRoot, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
}
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: root,
  projects: {
    demo: { path: projectRoot, completion_log: 'COMPLETION_LOG.md', nextPromptNumber: 500 },
  },
}));
process.env.ORBIT_CONFIG_DIR = configDir;

const queue = await import('../src/queue.js');
const { createToolExecutor, ORBIT_TOOL_DEFS } = await import('../src/tools.js');
const { getDatabase } = await import('../src/db-driver.js');
const {
  assignPromptNumberWithDb,
  ensurePromptNumberAssignmentSchema,
  reseatPromptNumberAuthorityWithDb,
} = await import('../src/prompt-number-block-leases.js');
const { seedProjectNextPromptNumber, inspectRepoSharedPromptNumberSources } = await import('../src/prompt-number-repo-floor.js');

const PRIMARY = '11111111-1111-4111-8111-111111111111';
await queue.initQueue();
const db = queue.getDb();
queue.configurePromptNumberAssignments({
  localNodeId: PRIMARY,
  authorityNodeId: PRIMARY,
  authorityReady: true,
});

test.after(() => {
  try { db.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

test('wrong-high counters can reseat down but issuance still honors repository evidence', async () => {
  const old = assignPromptNumberWithDb(db, {
    project: 'demo', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requestKey: 'old-high', minimumNumber: 500,
  });
  assert.equal(old.canonicalNumber, 500);

  const reseat = queue.reseatProjectPromptNumber({
    project: 'demo', newNumber: 113, actor: 'operator@test',
    reason: 'repair wrong-high counter', confirmation: 'RESEAT demo TO 113',
  });
  assert.equal(reseat.previousConfigNumber, 500);
  assert.equal(reseat.previousLedgerHighWater, 500);
  assert.equal(reseat.expectedNextAllocation, 113);

  const promptNumberAssignment = await queue.issuePromptNumberAssignment({
    project: 'demo', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requesterFloor: 1, requestKey: 'queue-after-reseat',
  });
  const assigned = queue.assignAndEnqueue(
    'demo',
    '[Demo] Prompt #NEXT — allocation after reseat',
    { source: 'test' },
    'pending',
    null,
    { promptNumberAssignment },
  );
  assert.equal(Number(assigned.promptNumber), 302);
  const persisted = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8')).projects.demo;
  assert.equal(persisted.nextPromptNumber, 303);
  assert.equal(persisted.promptNumberFloorOverride.active, true);
  assert.equal(persisted.promptNumberFloorOverride.nextPromptNumber, 303);
});

test('reseat survives a fresh process and continues below the historical high-water', () => {
  const path = join(root, 'restart.db');
  const fixture = fileURLToPath(new URL('./fixtures/prompt-number-reseat-restart-6276.mjs', import.meta.url));
  const run = mode => spawnSync(process.execPath, [fixture, path, mode], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const first = run('first');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).canonicalNumber, 120);
  const second = run('second');
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).canonicalNumber, 121);
});

test('reseat-mode allocation skips persisted completion and Git evidence without returning to high-water', () => {
  const evidenceDb = getDatabase(join(root, 'evidence.db'));
  ensurePromptNumberAssignmentSchema(evidenceDb);
  assignPromptNumberWithDb(evidenceDb, {
    project: 'evidence', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requestKey: 'evidence-old-high', minimumNumber: 900,
  });
  reseatPromptNumberAuthorityWithDb(evidenceDb, {
    project: 'evidence', newNumber: 299, actor: 'evidence-test', reason: 'wrong-high repair',
    previousConfigNumber: 900,
    reservedEvidence: [
      { source: 'completion_log', number: 300 },
      { source: 'git', number: 301 },
    ],
  });
  const unavailable = number => !!evidenceDb.prepare(`
    SELECT 1 FROM prompt_number_reseat_evidence
     WHERE project = 'evidence' AND prompt_number = ?
  `).get(number);
  const first = assignPromptNumberWithDb(evidenceDb, {
    project: 'evidence', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requestKey: 'evidence-first', minimumNumber: 999, isUnavailable: unavailable,
  });
  const second = assignPromptNumberWithDb(evidenceDb, {
    project: 'evidence', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requestKey: 'evidence-second', minimumNumber: 999, isUnavailable: unavailable,
  });
  assert.deepEqual([first.canonicalNumber, second.canonicalNumber], [299, 302]);
  evidenceDb.close();
});

test('enforced-status prompts collision names prompts and its row id', () => {
  const row = db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES ('demo', 'occupied', 'pending', '200')
  `).run();
  assert.throws(() => queue.reseatProjectPromptNumber({
    project: 'demo', newNumber: 200, actor: 'operator@test', reason: 'collision probe',
    confirmation: 'RESEAT demo TO 200',
  }), error => error.code === 'PROMPT_NUMBER_RESEAT_COLLISION'
    && error.source === 'prompts'
    && error.rowId === Number(row.lastInsertRowid));
});

test('live assignment collision names prompt_number_assignments', () => {
  db.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, created_at)
    VALUES ('live-201', 'demo', 201, 201, ?, ?, 'live-201', 'assigned', ?)
  `).run(PRIMARY, PRIMARY, new Date().toISOString());
  assert.throws(() => queue.reseatProjectPromptNumber({
    project: 'demo', newNumber: 201, actor: 'operator@test', reason: 'collision probe',
    confirmation: 'RESEAT demo TO 201',
  }), error => error.code === 'PROMPT_NUMBER_RESEAT_COLLISION'
    && error.source === 'prompt_number_assignments'
    && error.assignmentId === 'live-201');
});

test('orphaned assignment remains spent and cannot be released by reseat', async () => {
  db.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, created_at, orphaned_at, orphan_reason)
    VALUES ('orphan-202', 'demo', 202, 202, ?, ?, 'orphan-202', 'orphaned', ?, ?, 'unattached')
  `).run(PRIMARY, PRIMARY, new Date().toISOString(), new Date().toISOString());
  assert.throws(() => queue.reseatProjectPromptNumber({
    project: 'demo', newNumber: 202, actor: 'operator@test', reason: 'reuse orphan',
    confirmation: 'RESEAT demo TO 202',
  }), error => error.code === 'PROMPT_NUMBER_RESEAT_COLLISION');
  assert.equal(db.prepare("SELECT canonical_number FROM prompt_number_assignments WHERE assignment_id='orphan-202'").get().canonical_number, 202);
});

test('a number held only by a non-enforced prompt status is accepted and allocated', async () => {
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES ('demo', 'cancelled history', 'cancelled', '204')
  `).run();
  const reseat = queue.reseatProjectPromptNumber({
    project: 'demo', newNumber: 204, actor: 'operator@test', reason: 'reuse cancelled row number',
    confirmation: 'RESEAT demo TO 204',
  });
  assert.equal(reseat.newNumber, 204);
  const assigned = await queue.issuePromptNumberAssignment({
    project: 'demo', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requesterFloor: 999, requestKey: 'reuse-cancelled-204',
  });
  assert.equal(assigned.canonicalNumber, 303);
});

test('completion-log and git-only floor evidence each name the objecting source', () => {
  // The synchronous operator collision preview consumes the warmed Git cache;
  // canonical issuance inspects its own worker snapshot separately.
  inspectRepoSharedPromptNumberSources({ path: projectRoot, slug: 'demo' });
  for (const [target, source] of [[300, 'completion_log'], [301, 'git']]) {
    assert.throws(() => queue.reseatProjectPromptNumber({
      project: 'demo', newNumber: target, actor: 'operator@test', reason: 'repo collision probe',
      confirmation: `RESEAT demo TO ${target}`,
    }), error => error.code === 'PROMPT_NUMBER_RESEAT_COLLISION' && error.source === source);
  }
});

test('seed respects an active override while normal regressed-low protection still raises', () => {
  const reseated = {
    path: projectRoot,
    completion_log: 'COMPLETION_LOG.md',
    nextPromptNumber: 202,
    promptNumberFloorOverride: {
      active: true,
      nextPromptNumber: 202,
      actor: 'seed-test',
      reason: 'wrong-high repair',
      reseatedAt: '2026-08-12T00:00:00.000Z',
    },
  };
  assert.equal(seedProjectNextPromptNumber(reseated, { readGitSubjects: () => '' }), 202);
  const normal = { path: projectRoot, completion_log: 'COMPLETION_LOG.md', nextPromptNumber: 100 };
  assert.equal(seedProjectNextPromptNumber(normal, { readGitSubjects: () => '' }), 301);
  const ahead = { path: projectRoot, completion_log: 'COMPLETION_LOG.md', nextPromptNumber: 500 };
  assert.equal(seedProjectNextPromptNumber(ahead, { readGitSubjects: () => '' }), 500);
  assert.equal(seedProjectNextPromptNumber(ahead, { readGitSubjects: () => '' }), 500);
  const logText = readFileSync(join(configDir, 'orbit.log'), 'utf8');
  const correctionLines = logText.split(/\r?\n/).filter(line =>
    line.includes('path=seedProjectNextPromptNumber')
      && line.includes('incoming=301')
      && line.includes('kept=500'));
  assert.equal(correctionLines.length, 1, 'discarded lower correction must be logged once with both values');
});

test('MCP definition executes the shared reseat operation and HTTP route uses it', async () => {
  assert.ok(ORBIT_TOOL_DEFS.some(def => def.name === 'orbit_reseat_prompt_number'));
  const runtimeConfig = JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf8'));
  const execute = createToolExecutor(runtimeConfig);
  const result = await execute('orbit_reseat_prompt_number', {
    project: 'demo', new_number: 203, actor: 'mcp-operator', reason: 'MCP surface test',
    confirmation: 'RESEAT demo TO 203',
  });
  assert.equal(result.success, true);
  assert.equal(result.newNumber, 203);
  const serverSource = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  assert.match(serverSource, /app\.post\('\/api\/projects\/:project\/prompt-number\/reseat'/);
  assert.match(serverSource, /queueReseatProjectPromptNumber\(/);
});

test('reseat refuses missing confirmation and non-authority execution with explicit counters', () => {
  assert.throws(() => queue.reseatProjectPromptNumber({
    project: 'demo', newNumber: 210, actor: 'operator@test', reason: 'confirmation probe',
  }), error => error.code === 'PROMPT_NUMBER_RESEAT_CONFIRMATION_REQUIRED'
    && error.expectedConfirmation === 'RESEAT demo TO 210');
  queue.configurePromptNumberAssignments({
    localNodeId: '22222222-2222-4222-8222-222222222222',
    authorityNodeId: PRIMARY,
    authorityReady: true,
  });
  assert.throws(() => queue.reseatProjectPromptNumber({
    project: 'demo', newNumber: 210, actor: 'operator@test', reason: 'authority probe',
    confirmation: 'RESEAT demo TO 210',
  }), error => error.code === 'PROMPT_NUMBER_RESEAT_AUTHORITY_REQUIRED'
    && error.configNumber === 203
    && error.ledgerNumber === 203
    && error.ledgerHighWater === 500);
  queue.configurePromptNumberAssignments({
    localNodeId: PRIMARY,
    authorityNodeId: PRIMARY,
    authorityReady: true,
  });
});

test('every accepted reseat records actor, previous values, new value, and reason', () => {
  const audits = db.prepare(`
    SELECT actor, reason, previous_config_number, previous_ledger_number,
           previous_ledger_high_water, new_number
      FROM prompt_number_reseats
     WHERE project = 'demo'
     ORDER BY created_at, rowid
  `).all();
  assert.ok(audits.length >= 3);
  assert.deepEqual(audits.at(-1), {
    actor: 'mcp-operator',
    reason: 'MCP surface test',
    previous_config_number: 304,
    previous_ledger_number: 304,
    previous_ledger_high_water: 500,
    new_number: 203,
  });
});
