import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = join(process.cwd(), '.orbit', 'tmp', `prompt-number-head-single-definition-${randomUUID()}`);
const configDir = join(root, 'config');
const noHooks = join(root, 'no-hooks');
mkdirSync(configDir, { recursive: true });
mkdirSync(noHooks, { recursive: true });

function git(repo, args, input = undefined) {
  const result = spawnSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    input,
    windowsHide: true,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return String(result.stdout || '').trim();
}

function createFixtureRepo(slug, subjects) {
  const repo = join(root, slug);
  mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  const tree = git(repo, ['mktree'], '');
  let parent = null;
  for (const subject of subjects) {
    const args = ['-c', `core.hooksPath=${noHooks}`, 'commit-tree', tree, '-m', subject];
    if (parent) args.push('-p', parent);
    parent = git(repo, args);
  }
  git(repo, ['update-ref', 'refs/heads/main', parent]);
  git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  return repo;
}

function promptSubjects(numbers, project = 'Fixture') {
  return numbers.map(number => `[${project}] Prompt #${number} — fixture evidence`);
}

const denseOneTo49 = Array.from({ length: 49 }, (_, index) => index + 1);
const projects = {
  repo_foreign: {
    path: createFixtureRepo('repo-foreign', promptSubjects([...denseOneTo49, 824, 825, 826, 827])),
    nextPromptNumber: 1,
  },
  ledger_foreign: {
    path: createFixtureRepo('ledger-foreign', promptSubjects(denseOneTo49)),
    nextPromptNumber: 1,
  },
  suppressed_ledger: {
    path: createFixtureRepo('suppressed-ledger', promptSubjects(denseOneTo49)),
    nextPromptNumber: 1,
    suppressedNumberRanges: [[824, 827]],
  },
};
projects.import_suppressed = {
  path: projects.suppressed_ledger.path,
  nextPromptNumber: 1,
  suppressedNumberRanges: [[824, 827]],
};

const realShapes = [
  ['worldgen_shape', 50, 827],
  ['blc_shape', 1146, 3934],
  ['hereforit_shape', 1441, 3799],
  ['danceos_shape', 516, 3799],
  ['sivants_api_shape', 226, 492],
];
for (const [slug, expected, foreignMax] of realShapes) {
  const own = Array.from({ length: 5 }, (_, index) => expected - 5 + index);
  const foreign = Array.from({ length: 4 }, (_, index) => foreignMax - 3 + index);
  projects[slug] = {
    path: createFixtureRepo(slug, promptSubjects([...own, ...foreign], slug)),
    nextPromptNumber: 1,
  };
}

// The two real commits were unrelated but shared #6394. The first completion
// entry was stranded in an abandoned worktree, so repository evidence could not
// protect the number until its branch was preserved. The durable assignment
// ledger must protect it even when completion-log projection is absent.
projects.duplicate_6394 = {
  path: createFixtureRepo('duplicate-6394', [
    ...promptSubjects([6390, 6391, 6392, 6393], 'Orbit'),
    '[Orbit] PROMPT #6394 - Register CodeWhale as a PTY coding runner',
    '[Orbit] Prompt #6394 - Fix Windows npm launch under Node 24',
  ]),
  nextPromptNumber: 1,
};

writeFileSync(join(configDir, 'config.json'), JSON.stringify({ projectsRoot: root, projects }));
process.env.ORBIT_CONFIG_DIR = configDir;

const queue = await import('../src/queue.js');
const {
  logDiscardedPromptNumberCorrection,
  resetDiscardedPromptNumberCorrectionLogForTests,
} = await import('../src/prompt-number-correction-log.js');
const { buildNeedsYouEntries } = await import('../src/needs-you.js');
const {
  ensurePromptNumberAssignmentSchema,
  importPromptNumberAssignmentLedgerWithDb,
} = await import('../src/prompt-number-block-leases.js');

const PRIMARY = '11111111-1111-4111-8111-111111111111';
await queue.initQueue();
const db = queue.getDb();
ensurePromptNumberAssignmentSchema(db);
queue.configurePromptNumberAssignments({
  localNodeId: PRIMARY,
  authorityNodeId: PRIMARY,
  authorityReady: true,
});

function setUnpinnedCounter(project, nextNumber = 1) {
  db.prepare(`
    INSERT INTO prompt_number_assignment_counters (project, next_number, updated_at, reseat_active)
    VALUES (?, ?, 'fixture', 0)
    ON CONFLICT(project) DO UPDATE SET
      next_number = excluded.next_number,
      updated_at = excluded.updated_at,
      reseat_active = 0
  `).run(project, nextNumber);
}

function insertLedgerNumbers(project, numbers) {
  const insert = db.prepare(`
    INSERT INTO prompt_number_assignments
      (assignment_id, project, assigned_number, canonical_number, authority_node_id,
       source_node_id, request_key, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'assigned', 'fixture')
  `);
  for (const number of numbers) {
    insert.run(`${project}-${number}`, project, number, number, PRIMARY, PRIMARY, `${project}-request-${number}`);
  }
}

function issue(project, requestKey) {
  return queue.issuePromptNumberAssignment({
    project,
    sourceNodeId: PRIMARY,
    authorityNodeId: PRIMARY,
    requesterFloor: 1,
    requestKey,
  });
}

test.after(() => {
  try { db.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
});

test('fresh dense #1-#49 project ignores foreign #824-#827 Git subjects and issues #50', async () => {
  setUnpinnedCounter('repo_foreign');
  assert.equal((await issue('repo_foreign', 'repo-foreign-first')).canonicalNumber, 50);
});

test('foreign numbers found only in the assignment ledger do not redefine the head', async () => {
  insertLedgerNumbers('ledger_foreign', [...denseOneTo49, 824, 825, 826, 827]);
  setUnpinnedCounter('ledger_foreign', 828);
  assert.equal((await issue('ledger_foreign', 'ledger-foreign-first')).canonicalNumber, 50);
});

test('repeated assignments advance the dense sequence without ratcheting to the foreign cluster', async () => {
  assert.equal((await issue('ledger_foreign', 'ledger-foreign-second')).canonicalNumber, 51);
  assert.equal((await issue('ledger_foreign', 'ledger-foreign-third')).canonicalNumber, 52);
  assert.equal(db.prepare(`
    SELECT next_number FROM prompt_number_assignment_counters WHERE project = 'ledger_foreign'
  `).get().next_number, 53);
});

test('suppression removes a contaminated ledger high-water and its already-ratcheted counter', async () => {
  insertLedgerNumbers('suppressed_ledger', [...denseOneTo49, 824, 825, 826, 827]);
  setUnpinnedCounter('suppressed_ledger', 828);
  assert.equal((await issue('suppressed_ledger', 'suppressed-ledger-first')).canonicalNumber, 50);
  assert.equal(db.prepare(`
    SELECT next_number FROM prompt_number_assignment_counters WHERE project = 'suppressed_ledger'
  `).get().next_number, 51);
});

test('suppression also repairs a contaminated counter during ledger import', () => {
  const numbers = [...denseOneTo49, 824, 825, 826, 827];
  importPromptNumberAssignmentLedgerWithDb(db, {
    version: 1,
    authorityNodeId: PRIMARY,
    assignments: numbers.map(number => ({
      assignmentId: `import-suppressed-${number}`,
      project: 'import_suppressed',
      assignedNumber: number,
      canonicalNumber: number,
      authorityNodeId: PRIMARY,
      sourceNodeId: PRIMARY,
      requestKey: `import-suppressed-request-${number}`,
      state: 'assigned',
      createdAt: 'fixture',
    })),
    counters: [{ project: 'import_suppressed', nextNumber: 828, updatedAt: 'fixture' }],
  }, {
    expectedAuthorityNodeId: PRIMARY,
    suppressedNumberRangesByProject: { import_suppressed: [[824, 827]] },
  });
  assert.equal(db.prepare(`
    SELECT next_number FROM prompt_number_assignment_counters WHERE project = 'import_suppressed'
  `).get().next_number, 50);
});

test('all five measured contamination shapes issue from their dense project-owned run', async () => {
  const actual = {};
  for (const [slug, expected] of realShapes) {
    setUnpinnedCounter(slug);
    actual[slug] = (await issue(slug, `${slug}-first`)).canonicalNumber;
    assert.equal(actual[slug], expected, `${slug} should issue ${expected}`);
  }
  assert.deepEqual(actual, {
    worldgen_shape: 50,
    blc_shape: 1146,
    hereforit_shape: 1441,
    danceos_shape: 516,
    sivants_api_shape: 226,
  });
});

test('the duplicate #6394 commit pair remains consumed when its completion projection is absent', async () => {
  setUnpinnedCounter('duplicate_6394');
  const assigned = await issue('duplicate_6394', 'duplicate-6394-next');
  assert.equal(assigned.canonicalNumber, 6395);
});

test('prompt-number head has one definition and no call site takes a raw repository maximum', () => {
  const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const coreSource = readFileSync(new URL('../src/prompt-number-core.js', import.meta.url), 'utf8');
  const ledgerSource = readFileSync(new URL('../src/prompt-number-block-leases.js', import.meta.url), 'utf8');
  assert.match(queueSource, /function _promptNumberAuthorityEvidenceSnapshot[\s\S]*?computePromptNumberFloor\(/);
  assert.doesNotMatch(queueSource, /Math\.max\(\.\.\.claimedSources\.keys\(\)\)/);
  assert.doesNotMatch(ledgerSource, /MAX\(COALESCE\(canonical_number, assigned_number\)\)/);
  assert.match(ledgerSource, /function promptNumberAssignmentHighWaterWithDb[\s\S]*?computePromptNumberFloor\(/);
  assert.equal((coreSource.match(/export function computePromptNumberFloor\b/g) || []).length, 1);
});

test('discarded corrections raise one RECORD-mode Needs You item per project/day', () => {
  resetDiscardedPromptNumberCorrectionLogForTests();
  assert.equal(logDiscardedPromptNumberCorrection({
    path: 'fixture-authority', project: 'repo_foreign', incoming: 50, kept: 828,
  }), true);
  assert.equal(logDiscardedPromptNumberCorrection({
    path: 'fixture-counter', project: 'repo_foreign', incoming: 51, kept: 829,
  }), true);
  const incidents = db.prepare(`
    SELECT * FROM autonomy_stall_incidents
     WHERE condition_id = 'prompt-number-disagreement' AND project = 'repo_foreign'
  `).all();
  assert.equal(incidents.length, 1);
  assert.match(incidents[0].diagnosis, /repo_foreign[\s\S]*#50[\s\S]*#828[\s\S]*Remedy:/i);
  const entries = buildNeedsYouEntries({ incidents });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].conditionId, 'prompt-number-disagreement');
  assert.equal(entries[0].metadata.posture, 'record');
});
