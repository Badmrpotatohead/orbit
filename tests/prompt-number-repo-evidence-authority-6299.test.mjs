import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-authority-6299-${randomUUID()}`);
const configDir = join(root, 'config');
const projectRoot = join(root, 'project');
const brokenProjectRoot = join(root, 'broken-project');
const noHooks = join(root, 'no-hooks');
mkdirSync(configDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });
mkdirSync(brokenProjectRoot, { recursive: true });
mkdirSync(noHooks, { recursive: true });
writeFileSync(join(brokenProjectRoot, 'COMPLETION_LOG.md'), [
  '# Completion Log — Broken authority fixture',
  '## PROMPT #6297 — evidence that must not be reused',
].join('\n'));
writeFileSync(join(brokenProjectRoot, '.git'), 'gitdir: missing-authority-git-dir\n');
writeFileSync(join(projectRoot, 'COMPLETION_LOG.md'), '# Completion Log — Authority fixture\n');
for (const args of [
  ['init'],
  ['config', 'user.email', 'orbit-test@example.invalid'],
  ['config', 'user.name', 'Orbit Test'],
  ['add', 'COMPLETION_LOG.md'],
  ['-c', `core.hooksPath=${noHooks}`, 'commit', '-m', 'Initialize prompt-number authority fixture'],
]) {
  const result = spawnSync('git', ['-C', projectRoot, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
}
writeFileSync(join(projectRoot, 'COMPLETION_LOG.md'), [
  '# Completion Log — Authority fixture',
  '## PROMPT #6297 — completion-only shipped claim',
  '**Status:** ✅ Shipped',
  '**Commit:** completion-only',
].join('\n'));
writeFileSync(join(projectRoot, 'git-only.txt'), 'Git-only shipped work for the allocator fixture.\n');
for (const args of [
  ['add', 'git-only.txt'],
  ['-c', `core.hooksPath=${noHooks}`, 'commit', '-m', '[Orbit] Prompt #6298 — Git-only shipped claim'],
]) {
  const result = spawnSync('git', ['-C', projectRoot, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
}

const projects = Object.fromEntries([
  'local', 'remote', 'restart', 'concurrent', 'failure', 'shape', 'preserve', 'reseat',
].map(slug => [slug, {
  path: projectRoot,
  completion_log: 'COMPLETION_LOG.md',
  nextPromptNumber: 1,
}]));
projects.preserve.suppressedNumberRanges = [[6301, 6301]];
projects.preserve.renumberMap = { 6302: 400 };
projects.failure.path = brokenProjectRoot;
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot: root, projects }));
process.env.ORBIT_CONFIG_DIR = configDir;

const queue = await import('../src/queue.js');
const relay = await import('../src/relay-client.js');
const { getDatabase } = await import('../src/db-driver.js');
const {
  assignPromptNumberWithDb,
  ensurePromptNumberAssignmentSchema,
} = await import('../src/prompt-number-block-leases.js');

const PRIMARY = '11111111-1111-4111-8111-111111111111';
const REQUESTER = '22222222-2222-4222-8222-222222222222';

await queue.initQueue();
const db = queue.getDb();
queue.configurePromptNumberAssignments({
  localNodeId: PRIMARY,
  authorityNodeId: PRIMARY,
  authorityReady: true,
});

function seedThrough6296(project) {
  const seed = assignPromptNumberWithDb(db, {
    project,
    sourceNodeId: PRIMARY,
    authorityNodeId: PRIMARY,
    requestKey: `seed-${project}`,
    minimumNumber: 6296,
  });
  assert.equal(seed.canonicalNumber, 6296);
}

test.after(() => {
  relay.__setPromptNumberBlockRelayTestHooks(null);
  try { db.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

test('cached evidence heals initialized ledger over completion-only and Git-only claims for local issue and request-key retry', async () => {
  seedThrough6296('local');
  await queue.refreshPromptNumberAuthorityEvidence('local');
  const first = await queue.issuePromptNumberAssignment({
    project: 'local', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requesterFloor: 1, requestKey: 'local-6299',
  });
  const retry = await queue.issuePromptNumberAssignment({
    project: 'local', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requesterFloor: 999999, requestKey: 'local-6299',
  });
  assert.equal(first.canonicalNumber, 6299);
  assert.deepEqual(retry, first);
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count FROM prompt_number_assignments
     WHERE project = 'local' AND request_key = 'local-6299'
  `).get().count, 1);
  assert.equal(db.prepare(`
    SELECT next_number FROM prompt_number_assignment_counters WHERE project = 'local'
  `).get().next_number, 6300);
  const logText = readFileSync(join(configDir, 'orbit.log'), 'utf8');
  assert.match(logText, /authority-evidence-heal project=local ledger_high_water=6296 repo_history_floor=6299 healed_candidate=6299 evidence_source=git/);
});

test('relay-authenticated remote requester uses the corrected authority primitive and cannot raise its floor', async () => {
  seedThrough6296('remote');
  await queue.refreshPromptNumberAuthorityEvidence('remote');
  const sent = [];
  relay.__setPromptNumberBlockRelayTestHooks({
    currentNodeId: PRIMARY,
    send: message => { sent.push(message); return true; },
  });
  await relay.__handlePromptNumberBlockMessageForTests({
    type: 'prompt-number:assignment:request',
    sourceNodeId: REQUESTER,
    relayAuthenticated: true,
    request: {
      requestId: 'remote-6299',
      project: 'remote',
      nodeId: REQUESTER,
      requesterFloor: 999999,
    },
  });
  const response = sent.find(message => message.type === 'prompt-number:assignment:response');
  assert.ok(response);
  assert.equal(response.error, null);
  assert.equal(response.assignment.canonicalNumber, 6299);
});

test('healed counter survives a separate database reopen', async () => {
  seedThrough6296('restart');
  await queue.refreshPromptNumberAuthorityEvidence('restart');
  const healed = await queue.issuePromptNumberAssignment({
    project: 'restart', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requesterFloor: 1, requestKey: 'restart-heal',
  });
  assert.equal(healed.canonicalNumber, 6299);
  const databasePath = db.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file;
  const reopened = getDatabase(databasePath);
  ensurePromptNumberAssignmentSchema(reopened);
  const afterRestart = assignPromptNumberWithDb(reopened, {
    project: 'restart', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requestKey: 'restart-next', minimumNumber: 1,
  });
  assert.equal(afterRestart.canonicalNumber, 6300);
  reopened.close();
});

test('concurrent issuers remain unique after authority evidence healing', async () => {
  seedThrough6296('concurrent');
  await queue.refreshPromptNumberAuthorityEvidence('concurrent');
  const issue = requestKey => queue.issuePromptNumberAssignment({
    project: 'concurrent', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requesterFloor: 1, requestKey,
  });
  const [first, second] = await Promise.all([issue('concurrent-a'), issue('concurrent-b')]);
  assert.deepEqual(
    [first.canonicalNumber, second.canonicalNumber].sort((a, b) => a - b),
    [6299, 6300],
  );
});

test('first bootstrap evidence inspection failure refuses issuance', async () => {
  await assert.rejects(queue.issuePromptNumberAssignment({
    project: 'failure', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requesterFloor: 1, requestKey: 'must-fail-closed',
  }), error => error.code === 'PROMPT_NUMBER_AUTHORITY_EVIDENCE_UNAVAILABLE'
    && /repair the authority checkout and retry/i.test(error.message));
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count FROM prompt_number_assignments WHERE project = 'failure'
  `).get().count, 0);
});

test('suppression, renumber, cancelled, and superseded spent-number semantics remain enforced', async () => {
  seedThrough6296('preserve');
  await queue.refreshPromptNumberAuthorityEvidence('preserve');
  db.prepare(`
    INSERT INTO prompts (project, content, status, prompt_number)
    VALUES ('preserve', 'cancelled claim', 'cancelled', '6299'),
           ('preserve', 'superseded claim', 'superseded', '6300')
  `).run();
  const assigned = await queue.issuePromptNumberAssignment({
    project: 'preserve', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requesterFloor: 1, requestKey: 'preserved-exclusions',
  });
  assert.equal(assigned.canonicalNumber, 6303);
});

test('deliberate reseat cannot bypass the authoritative repository floor', async () => {
  const old = assignPromptNumberWithDb(db, {
    project: 'reseat', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requestKey: 'reseat-old-high', minimumNumber: 7000,
  });
  assert.equal(old.canonicalNumber, 7000);
  queue.reseatProjectPromptNumber({
    project: 'reseat', newNumber: 6200, actor: 'authority-test',
    reason: 'preserve deliberate reseat semantics', confirmation: 'RESEAT reseat TO 6200',
  });
  await queue.refreshPromptNumberAuthorityEvidence('reseat');
  const assigned = await queue.issuePromptNumberAssignment({
    project: 'reseat', sourceNodeId: PRIMARY, authorityNodeId: PRIMARY,
    requesterFloor: 999999, requestKey: 'reseat-low',
  });
  assert.equal(assigned.canonicalNumber, 6299);
});

test('the #6261 / requester row 679 failure shape is healed by authority repo evidence', async () => {
  seedThrough6296('shape');
  await queue.refreshPromptNumberAuthorityEvidence('shape');
  const requesterDb = getDatabase(join(root, 'requester-shape.db'));
  requesterDb.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      status TEXT NOT NULL
    )
  `);
  requesterDb.prepare(`
    INSERT INTO prompts (id, project, prompt_number, status)
    VALUES (679, 'shape', '6297', 'cancelled')
  `).run();
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count FROM prompts WHERE project = 'shape'
  `).get().count, 0, 'the authority has no requester queue row to protect this number');
  const assigned = await queue.issuePromptNumberAssignment({
    project: 'shape', sourceNodeId: REQUESTER, authorityNodeId: PRIMARY,
    requesterFloor: 6297, requestKey: 'row-679-replacement',
  });
  assert.equal(requesterDb.prepare('SELECT id FROM prompts').get().id, 679);
  assert.equal(assigned.canonicalNumber, 6299);
  requesterDb.close();
});
