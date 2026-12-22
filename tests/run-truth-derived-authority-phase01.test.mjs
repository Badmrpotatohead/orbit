import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';

import { runMechanicalStallOperatorAction } from '../src/mechanical-stall-healer.js';
import { RETRY_CLASSIFICATIONS, classifyRetryIdentityAsync } from '../src/retry-identity.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scratchRoot = resolve(projectRoot, '.orbit/tmp');
const execFileAsync = promisify(execFileCallback);

async function rawGit(cwd, args, { input } = {}) {
  return new Promise(resolveResult => {
    const child = execFileCallback('git', ['-c', 'core.hooksPath=.disabled-hooks', ...args], {
      cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true,
    }, (error, stdout, stderr) => resolveResult({
      status: error ? (Number.isInteger(error.code) ? error.code : 1) : 0,
      stdout: String(stdout || ''), stderr: String(stderr || error?.message || ''),
    }));
    if (input !== undefined) child.stdin.end(input);
  });
}

async function git(cwd, args) {
  const result = await rawGit(cwd, args);
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function healerFixture(t) {
  await mkdir(scratchRoot, { recursive: true });
  const root = await mkdtemp(join(scratchRoot, 'run-truth-phase01-'));
  const repo = join(root, 'repo');
  await mkdir(repo);
  await git(repo, ['init', '-b', 'master']);
  await git(repo, ['config', 'user.email', 'orbit-tests@example.invalid']);
  await git(repo, ['config', 'user.name', 'Orbit Tests']);
  await writeFile(join(repo, 'base.txt'), 'base\n');
  await git(repo, ['add', 'base.txt']);
  await git(repo, ['commit', '-m', 'base']);
  await git(repo, ['switch', '-c', 'run/q4']);
  await writeFile(join(repo, 'surviving.txt'), 'surviving work\n');
  await git(repo, ['add', 'surviving.txt']);
  await git(repo, ['commit', '-m', 'surviving unrecorded work']);
  await git(repo, ['switch', 'master']);

  const db = new Database(join(root, 'queue.db'));
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT,
      error TEXT, stderr TEXT, terminal_reason TEXT, metadata TEXT,
      updated_at TEXT, started_at TEXT, created_at TEXT, owner_pid INTEGER,
      owner_process_started_at TEXT, process_started_at TEXT, launch_state TEXT,
      claimed_by TEXT, lease_started_at TEXT, launch_attempt_id TEXT,
      owner_session_id TEXT, state_entered_at TEXT, state_deadline_at TEXT,
      next_recheck_at TEXT, commit_verified_hash TEXT, reported_commit_hash TEXT,
      run_commit_hash TEXT, integrated_commit_hash TEXT, initial_head TEXT
    );
    CREATE TABLE run_integration_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, queue_row_id INTEGER, project TEXT,
      canonical_ref TEXT, run_branch TEXT, run_commit_hash TEXT, state TEXT,
      integrated_commit_hash TEXT, completed_at TEXT, recovery_settled_at TEXT,
      conflict_files TEXT, stderr TEXT, created_at TEXT, updated_at TEXT,
      worker_pid INTEGER, worker_process_started_at TEXT, attempt_number INTEGER
    );
    CREATE TABLE prompt_commit_ownership (queue_row_id INTEGER, project TEXT, commit_hash TEXT, is_task_commit INTEGER);
    CREATE TABLE agent_cli_processes (queue_row_id INTEGER, pid INTEGER, os_start_identity TEXT, exit_code INTEGER, exited_at TEXT, reaped_at TEXT);
  `);
  db.prepare(`INSERT INTO prompts
    (id, project, prompt_number, status, metadata, updated_at, started_at, created_at, launch_state)
    VALUES (4, 'fixture', '6103', 'running', '{}', '2000-01-01T00:00:00.000Z',
      '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', 'running')`).run();
  t.after(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  return { db, repo };
}

test('an abandoned row with an unrecorded surviving run branch is preserved', async t => {
  const fixture = await healerFixture(t);
  const result = await runMechanicalStallOperatorAction({
    db: fixture.db,
    projectRootsBySlug: { fixture: fixture.repo },
    canonicalRefsBySlug: { fixture: 'refs/heads/master' },
    runGit: rawGit,
    operatorAction: {
      type: 'abandoned-no-work-row', project: 'fixture', queueRowId: 4,
      actor: 'phase01-test', confirmedEntity: 'RESET q4 TO PENDING',
    },
  });
  const row = fixture.db.prepare('SELECT status FROM prompts WHERE id = 4').get();
  assert.equal(row.status, 'running');
  assert.equal(result.repaired, null);
  assert.ok(result.alarms.some(alarm => alarm.type === 'run-truth-candidate-work-preserved'));
});

test('a run branch still at the recorded baseline is Git-verified no work', async t => {
  const fixture = await healerFixture(t);
  await git(fixture.repo, ['branch', '-D', 'run/q4']);
  const baseline = await git(fixture.repo, ['rev-parse', 'master']);
  await git(fixture.repo, ['branch', 'run/q4', baseline]);
  fixture.db.prepare('UPDATE prompts SET initial_head = ? WHERE id = 4').run(baseline);
  await runMechanicalStallOperatorAction({
    db: fixture.db,
    projectRootsBySlug: { fixture: fixture.repo },
    canonicalRefsBySlug: { fixture: 'refs/heads/master' },
    runGit: rawGit,
    operatorAction: {
      type: 'abandoned-no-work-row', project: 'fixture', queueRowId: 4,
      actor: 'phase01-test', confirmedEntity: 'RESET q4 TO PENDING',
    },
  });
  assert.equal(fixture.db.prepare('SELECT status FROM prompts WHERE id=4').get().status, 'pending');
});

test('a multi-row healer pass batches Git candidate discovery per project', async t => {
  const fixture = await healerFixture(t);
  await git(fixture.repo, ['branch', '-D', 'run/q4']);
  fixture.db.prepare(`INSERT INTO prompts
    (id, project, prompt_number, status, metadata, updated_at, started_at, created_at, launch_state)
    VALUES (5, 'fixture', '6104', 'running', '{}', '2000-01-01T00:00:00.000Z',
      '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z', 'running')`).run();
  const calls = [];
  const countingGit = async (cwd, args, options) => {
    calls.push([...args]);
    return rawGit(cwd, args, options);
  };
  await runMechanicalStallOperatorAction({
    db: fixture.db,
    projectRootsBySlug: { fixture: fixture.repo },
    canonicalRefsBySlug: { fixture: 'refs/heads/master' },
    runGit: countingGit,
    operatorAction: {
      type: 'abandoned-no-work-row', project: 'fixture', queueRowId: 4,
      actor: 'phase01-test', confirmedEntity: 'RESET q4 TO PENDING',
    },
  });
  assert.equal(calls.filter(args => args[0] === 'for-each-ref').length, 1);
  assert.equal(calls.filter(args => args[0] === 'log' && args.includes('--all')).length, 1);
  assert.equal(fixture.db.prepare('SELECT status FROM prompts WHERE id=4').get().status, 'pending');
});

async function runQueueTruthScript(configDir, repo, source) {
  const electronNode = join(projectRoot, 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const truthUrl = new URL('../src/run-truth.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    const { deriveRunTruth } = await import(${JSON.stringify(truthUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const repo = ${JSON.stringify(repo)};
    ${source}
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: projectRoot,
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 8 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

async function verdictRepo(t, name) {
  await mkdir(scratchRoot, { recursive: true });
  const root = await mkdtemp(join(scratchRoot, `${name}-`));
  const repo = join(root, 'repo');
  const configDir = join(root, 'config');
  await mkdir(repo);
  await mkdir(configDir);
  await git(repo, ['init', '-b', 'master']);
  await git(repo, ['config', 'user.email', 'orbit-tests@example.invalid']);
  await git(repo, ['config', 'user.name', 'Orbit Tests']);
  await writeFile(join(repo, 'base.txt'), 'base\n');
  await git(repo, ['add', 'base.txt']);
  await git(repo, ['commit', '-m', 'base']);
  const baseline = await git(repo, ['rev-parse', 'HEAD']);
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, repo, configDir, baseline };
}

test('stored complete cannot keep a shipped verdict when derived truth proves no', async t => {
  const fixture = await verdictRepo(t, 'run-truth-derived-no');
  await git(fixture.repo, ['switch', '-c', 'run/q1']);
  await writeFile(join(fixture.repo, 'absent.txt'), 'absent\n');
  await git(fixture.repo, ['add', 'absent.txt']);
  await git(fixture.repo, ['commit', '-m', '[Orbit] Prompt #1 — absent work']);
  const absent = await git(fixture.repo, ['rev-parse', 'HEAD']);
  await git(fixture.repo, ['switch', 'master']);
  const result = await runQueueTruthScript(fixture.configDir, fixture.repo, `
    const id = Number(db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome, commit_verified_hash, initial_head) VALUES ('fixture','fixture','running','1',CURRENT_TIMESTAMP,'commit',?,?)").run(${JSON.stringify(absent)}, ${JSON.stringify(fixture.baseline)}).lastInsertRowid);
    db.prepare("INSERT INTO run_integration_transactions (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, integrated_commit_hash, observed_canonical_tip, state, created_at, updated_at, completed_at) VALUES (?, 'fixture', 'refs/heads/master', 'run/q1', ?, ?, ?, 'complete', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(id, ${JSON.stringify(absent)}, ${JSON.stringify(absent)}, ${JSON.stringify(fixture.baseline)});
    const [runTruth] = await deriveRunTruth(db, [db.prepare('SELECT * FROM prompts WHERE id=?').get(id)], { projectRoot: repo, canonicalRef: 'master' });
    const applied = queue.applyCanonicalVerdict(id, { verdict: 'shipped', source: 'git_commit', evidence: { writer: 'process-exit-attribution', commit: ${JSON.stringify(absent)}, runTruth }, terminalReason: { state: 'SHIPPED', evidence: {} } });
    console.log(JSON.stringify({ runTruth, applied, row: db.prepare('SELECT status, verdict, terminal_reason FROM prompts WHERE id=?').get(id) }));
  `);
  assert.equal(result.runTruth.integrated, 'no');
  assert.equal(result.row.verdict, 'failed');
  assert.equal(JSON.parse(result.row.terminal_reason).evidence.runTruth.integrated, 'no');
});

test('derived unknown with a stored complete transaction ends capacity in evidence_incomplete', async t => {
  const fixture = await verdictRepo(t, 'run-truth-derived-unknown');
  const missing = 'f'.repeat(40);
  const result = await runQueueTruthScript(fixture.configDir, fixture.repo, `
    const id = Number(db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome, commit_verified_hash, initial_head) VALUES ('fixture','fixture','running','2',CURRENT_TIMESTAMP,'commit',?,?)").run(${JSON.stringify(missing)}, ${JSON.stringify(fixture.baseline)}).lastInsertRowid);
    db.prepare("INSERT INTO run_integration_transactions (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, integrated_commit_hash, observed_canonical_tip, state, created_at, updated_at, completed_at) VALUES (?, 'fixture', 'refs/heads/master', 'run/q2', ?, ?, ?, 'complete', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)").run(id, ${JSON.stringify(missing)}, ${JSON.stringify(missing)}, ${JSON.stringify(fixture.baseline)});
    const [runTruth] = await deriveRunTruth(db, [db.prepare('SELECT * FROM prompts WHERE id=?').get(id)], { projectRoot: repo, canonicalRef: 'master' });
    const applied = queue.applyCanonicalVerdict(id, { verdict: 'shipped', source: 'git_commit', evidence: { writer: 'process-exit-attribution', commit: ${JSON.stringify(missing)}, runTruth }, terminalReason: { state: 'SHIPPED', evidence: {} } });
    console.log(JSON.stringify({ runTruth, applied, row: db.prepare('SELECT status, verdict FROM prompts WHERE id=?').get(id) }));
  `);
  assert.equal(result.runTruth.integrated, 'unknown');
  assert.equal(result.applied.changed, true);
  assert.equal(result.row.verdict, 'evidence_incomplete');
  assert.equal(result.row.status, 'evidence_incomplete');
});

test('retry classification preserves possible work on derived unknown and accepts only derived no-work', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT);
    CREATE TABLE run_integration_transactions (
      id INTEGER PRIMARY KEY, queue_row_id INTEGER, project TEXT, state TEXT,
      completed_at TEXT, recovery_settled_at TEXT
    );
  `);
  const row = { id: 77, project: 'fixture', status: 'failed' };
  const probes = Object.fromEntries([
    'chainMembership', 'unsettledAttempt', 'launchSucceeded', 'processRegistration',
    'liveSession', 'commitOwnership', 'worktree', 'recoveryArtifacts',
    'openIntegration', 'chainBoundary',
  ].map(name => [name, () => false]));
  const unknown = await classifyRetryIdentityAsync({
    row, db, projectRoot: 'unused', probes,
    deriveTruth: async () => [{
      queueRowId: row.id, integrated: 'unknown',
      provenance: { reason: 'run-work-candidate-unresolved' },
    }],
  });
  assert.equal(unknown.classification, RETRY_CLASSIFICATIONS.SUPERSEDE_POSSIBLE_WORK);
  assert.deepEqual(unknown.evidence, ['openIntegration']);

  const noWork = await classifyRetryIdentityAsync({
    row, db, projectRoot: 'unused', probes,
    deriveTruth: async () => [{
      queueRowId: row.id, integrated: 'no', provenance: { reason: 'no-work-product' },
    }],
  });
  assert.equal(noWork.classification, RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK);
  db.close();
});
