import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { DatabaseSync } from './helpers/sqlite.mjs';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { runMechanicalStallHealSweep, runMechanicalStallOperatorAction } from '../src/mechanical-stall-healer.js';
import { STALL_DETECTOR_CONDITIONS, createAutonomyStallDetector } from '../src/autonomy-stall-detector.js';

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: process.platform === 'win32',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
  });
  if (!allowFailure) assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return { status: result.status, stdout: String(result.stdout || '').trim(), stderr: String(result.stderr || '').trim() };
}

function createSchema(db) {
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT NOT NULL, prompt_number TEXT, status TEXT NOT NULL,
      verdict TEXT, verdict_source TEXT, verdict_evidence TEXT, commit_verified_hash TEXT,
      reported_commit_hash TEXT, run_commit_hash TEXT, integrated_commit_hash TEXT,
      error TEXT, stderr TEXT, terminal_reason TEXT, metadata TEXT DEFAULT '{}',
      updated_at TEXT, started_at TEXT, created_at TEXT, owner_pid INTEGER,
      owner_process_started_at TEXT, process_started_at TEXT, launch_state TEXT,
      claimed_by TEXT, lease_started_at TEXT, launch_attempt_id TEXT,
      owner_session_id TEXT, state_entered_at TEXT, state_deadline_at TEXT,
      next_recheck_at TEXT, depends_on TEXT, pre_approved INTEGER DEFAULT 0
    );
    CREATE TABLE worktree_dependency_pool (
      slug TEXT, slot_id INTEGER, worktree_path TEXT, state TEXT,
      owner_queue_row_id INTEGER, owner_run_token TEXT, owner_pid INTEGER,
      owner_process_started_at TEXT, last_error TEXT, updated_at TEXT,
      repair_generation INTEGER NOT NULL DEFAULT 0, repair_token TEXT,
      repair_owner_pid INTEGER, repair_started_at TEXT, repair_expires_at TEXT,
      PRIMARY KEY (slug, slot_id)
    );
    CREATE TABLE worktree_run_lifecycle (
      queue_row_id INTEGER PRIMARY KEY, slug TEXT, state TEXT, ownership_json TEXT,
      owner_pid INTEGER, owner_process_started_at TEXT, cleanup_error TEXT, updated_at TEXT
    );
    CREATE TABLE run_integration_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, queue_row_id INTEGER UNIQUE, project TEXT,
      canonical_ref TEXT, run_branch TEXT, run_commit_hash TEXT, observed_canonical_tip TEXT,
      integrated_commit_hash TEXT, state TEXT, conflict_files TEXT, stderr TEXT,
      created_at TEXT, updated_at TEXT, completed_at TEXT, recovery_settled_at TEXT,
      worker_pid INTEGER, worker_process_started_at TEXT, attempt_number INTEGER DEFAULT 1
    );
    CREATE TABLE prompt_commit_ownership (
      id INTEGER PRIMARY KEY AUTOINCREMENT, queue_row_id INTEGER, project TEXT,
      commit_hash TEXT, is_task_commit INTEGER
    );
    CREATE TABLE agent_cli_processes (
      queue_row_id INTEGER, pid INTEGER, os_start_identity TEXT, exit_code INTEGER,
      exited_at TEXT, reaped_at TEXT
    );
  `);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-6116-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-m', 'base']);
  const baseline = git(repo, ['rev-parse', 'HEAD']).stdout.toLowerCase();

  const slotPath = join(repo, '.worktrees', 'dependency-pool', 'slot-1');
  mkdirSync(join(repo, '.worktrees', 'dependency-pool'), { recursive: true });
  git(repo, ['worktree', 'add', '--detach', slotPath, baseline]);
  git(slotPath, ['switch', '-c', 'run/q1']);
  writeFileSync(join(slotPath, 'finished.txt'), 'preserve this committed run result\n');
  git(slotPath, ['add', '--', 'finished.txt']);
  git(slotPath, ['commit', '-m', '[Orbit] Prompt #6116 — finished fixture']);
  const runTip = git(slotPath, ['rev-parse', 'HEAD']).stdout.toLowerCase();
  writeFileSync(join(slotPath, '.orbit-pool-owner.json'), '{"queueRowId":1,"runToken":"slot-token"}\n');

  writeFileSync(join(repo, 'reachable.txt'), 'reachable\n');
  git(repo, ['add', '--', 'reachable.txt']);
  git(repo, ['commit', '-m', '[Orbit] Prompt #6116 — reachable fixture']);
  const reachable = git(repo, ['rev-parse', 'HEAD']).stdout.toLowerCase();
  git(repo, ['branch', 'unreachable-fixture', baseline]);
  const unreachableTree = git(repo, ['rev-parse', `${baseline}^{tree}`]).stdout;
  const unreachableResult = spawnSync('git', ['commit-tree', unreachableTree, '-p', baseline, '-m', '[Orbit] Prompt #6116 — unreachable fixture'], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Orbit Test', GIT_AUTHOR_EMAIL: 'orbit-test@example.invalid',
      GIT_COMMITTER_NAME: 'Orbit Test', GIT_COMMITTER_EMAIL: 'orbit-test@example.invalid',
    },
  });
  assert.equal(unreachableResult.status, 0, unreachableResult.stderr);
  const unreachable = String(unreachableResult.stdout).trim().toLowerCase();
  git(repo, ['update-ref', 'refs/heads/unreachable-fixture', unreachable]);

  const db = new DatabaseSync(':memory:');
  createSchema(db);
  const old = '2000-01-01T00:00:00.000Z';
  const current = '2026-08-08T05:00:00.000Z';
  const insertPrompt = db.prepare(`INSERT INTO prompts
    (id, project, prompt_number, status, verdict, commit_verified_hash, error, stderr,
     terminal_reason, updated_at, started_at, created_at, owner_pid, owner_process_started_at,
     launch_state, depends_on, pre_approved)
    VALUES (?, 'orbit', ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertPrompt.run(1, '6100', 'failed', 'failed', null, current, old, old, null, null, 'terminal', null, 0);
  insertPrompt.run(2, '6101', 'finalizing', null, null, old, old, old, 111, '111:old', 'finalizing', null, 0);
  insertPrompt.run(3, '6102', 'partial', 'partial', reachable, current, old, old, null, null, 'terminal', null, 0);
  insertPrompt.run(4, '6103', 'running', null, null, old, old, old, null, null, 'running', null, 0);
  insertPrompt.run(5, '6104', 'waiting', null, null, current, old, old, null, null, null, '#6099', 1);
  insertPrompt.run(6, '6105', 'running', null, null, current, old, old, 222, '222:live', 'running', null, 0);
  insertPrompt.run(7, '6106', 'finalizing_blocked', null, null, current, old, old, 333, '333:dead', 'finalizing', null, 0);
  insertPrompt.run(8, '6107', 'partial', 'partial', unreachable, current, old, old, null, null, 'terminal', null, 0);

  const ownership = {
    queueRowId: 1,
    runToken: 'slot-token',
    promptNumber: '6100',
    canonicalRef: 'refs/heads/master',
    baselineCommit: baseline,
    runBranch: 'run/q1',
    worktreePath: slotPath,
    slotId: 1,
  };
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
     owner_pid, owner_process_started_at, last_error, updated_at)
    VALUES ('orbit', 1, ?, 'owned', 1, 'slot-token', 999, '999:dead', NULL, ?),
           ('orbit', 2, 'C:/fake/live-slot', 'owned', 6, 'live-token', 222, '222:live', NULL, ?)`)
    .run(slotPath, current, current);
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, cleanup_error, updated_at)
    VALUES (1, 'orbit', 'finalizing', ?, 999, '999:dead', NULL, ?)`)
    .run(JSON.stringify(ownership), current);
  db.prepare(`INSERT INTO run_integration_transactions
    (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip,
     state, conflict_files, stderr, created_at, updated_at, worker_pid, worker_process_started_at)
    VALUES (2, 'orbit', 'refs/heads/master', 'run/q2', ?, ?, 'planned', NULL, NULL, ?, ?, 111, '111:old'),
           (7, 'orbit', 'refs/heads/master', 'run/q7', ?, ?, 'applying', '["conflicted.txt"]', NULL, ?, ?, 333, '333:dead')`)
    .run(baseline, reachable, old, old, baseline, reachable, old, old);
  db.prepare(`INSERT INTO prompt_commit_ownership
    (queue_row_id, project, commit_hash, is_task_commit) VALUES (3, 'orbit', ?, 1), (8, 'orbit', ?, 1)`)
    .run(reachable, unreachable);

  const notifications = [];
  const logs = [];
  const options = {
    db,
    projectRootsBySlug: { orbit: repo },
    canonicalRefsBySlug: { orbit: 'refs/heads/master' },
    now: new Date('2026-08-08T06:00:00.000Z'),
    staleRowMs: 10 * 60_000,
    verifyOwner: async ({ pid }) => pid === 222 ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS : PROCESS_IDENTITY_RESULTS.DEAD,
    setVerdict: (id, verdict) => {
      const before = db.prepare('SELECT verdict FROM prompts WHERE id = ?').get(id);
      const changed = db.prepare(`UPDATE prompts SET status = 'completed', verdict = ?, verdict_source = 'git_truth_reconciler',
        error = NULL, stderr = NULL WHERE id = ? AND status = 'partial'`).run(verdict, id);
      return { changed: Number(changed.changes || 0) === 1, previous: before?.verdict };
    },
    resolveDependencies: (row) => ({
      deps: [row.depends_on],
      evaluations: [{ dependency: '6099', satisfied: false, resolvedState: 'CANCELLED', reason: 'queue-cancelled' }],
      ready: false,
      nextStatus: 'waiting',
    }),
    releaseDependency: (row) => db.prepare("UPDATE prompts SET status = 'pending', pre_approved = 0 WHERE id = ? AND status = 'waiting'").run(row.id),
    requireDependencyApproval: (row, _resolution, message) => db.prepare("UPDATE prompts SET status = 'pending_approval', pre_approved = 0, error = ? WHERE id = ? AND status = 'waiting'").run(message, row.id),
    notify: async event => notifications.push(event),
    log: message => logs.push(message),
  };
  return {
    root, repo, slotPath, baseline, runTip, reachable, unreachable, db, notifications, logs, options,
    close() { try { db.close(); } catch {} rmSync(root, { recursive: true, force: true }); },
  };
}

async function primeAu1Evidence(f) {
  const ids = new Set([
    'terminal-row-owns-pool-slot',
    'blocked-integration-transaction',
    'reachable-partial-on-default-branch',
    'abandoned-non-advancing-no-work',
    'waiting-on-terminal-dependency',
  ]);
  const conditions = STALL_DETECTOR_CONDITIONS.filter(condition => ids.has(condition.id));
  assert.equal(conditions.length, ids.size, 'all mechanical heals have a registered AU1 condition');
  const detector = createAutonomyStallDetector({
    db: f.db,
    projects: { orbit: { path: f.repo, canonicalBranch: 'master', settings: { maxParallelSessions: 3 } } },
    settings: { maxParallelSessions: 3 },
    thresholds: Object.fromEntries(conditions.map(condition => [condition.thresholdKey, 0])),
    conditions,
    verifyOwner: f.options.verifyOwner,
    now: () => f.options.now.getTime(),
  });
  const result = await detector.cycle();
  assert.deepEqual(result.errors, [], 'AU1 evidence probes succeed before AU2 runs');
  return result;
}

test('all five mechanical stall conditions heal visibly, preserve evidence, and are idempotent', async () => {
  const f = fixture();
  try {
    const detection = await primeAu1Evidence(f);
    const alarmedConditions = new Set(detection.alarms.map(alarm => alarm.conditionId));
    for (const conditionId of [
      'terminal-row-owns-pool-slot',
      'blocked-integration-transaction',
      'reachable-partial-on-default-branch',
      'abandoned-non-advancing-no-work',
      'waiting-on-terminal-dependency',
    ]) assert.ok(alarmedConditions.has(conditionId), `AU1 alarms ${conditionId} before AU2 can heal`);
    const dry = await runMechanicalStallHealSweep({ ...f.options, dryRun: true });
    assert.deepEqual(new Set(dry.wouldHeal.map(item => item.healType)), new Set([
      'terminal-pool-slot',
      'stranded-integration-transaction',
      'reachable-partial',
      'abandoned-no-work-row',
      'terminal-dependency-wait',
    ]));
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 3').get().status, 'partial');
    assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'owned');
    assert.equal(f.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mechanical_stall_heals'").get(), undefined);

    const first = await runMechanicalStallHealSweep(f.options);
    assert.equal(first.healed.length, 5);
    assert.equal(f.notifications.length, 5, 'every repair emits a notification');
    assert.equal(f.logs.filter(line => line.startsWith('[auto-heal] ')).length, 5, 'every repair logs before/after evidence');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM mechanical_stall_heals').get().count, 5);
    for (const audit of f.db.prepare('SELECT * FROM mechanical_stall_heals').all()) {
      assert.ok(jsonObject(audit.before_json));
      assert.ok(jsonObject(audit.after_json));
      assert.ok(jsonObject(audit.evidence_json));
      assert.ok(jsonObject(audit.notification_json));
    }

    const slot = f.db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = 1').get();
    assert.equal(slot.state, 'available');
    assert.equal(slot.owner_queue_row_id, null);
    assert.equal(f.db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = 1').get().state, 'cleaned');
    assert.equal(git(f.slotPath, ['symbolic-ref', '-q', 'HEAD'], { allowFailure: true }).status, 1, 'slot worktree is detached');
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/run/q1']).stdout, f.runTip, 'run branch is preserved');
    const recoveryRef = git(f.repo, ['for-each-ref', '--format=%(refname)', 'refs/orbit/recovery/q1/']).stdout;
    assert.match(recoveryRef, /^refs\/orbit\/recovery\/q1\//, 'the committed run tip is parked under a durable recovery ref');
    assert.equal(git(f.repo, ['rev-parse', `${recoveryRef}^{commit}`]).stdout, f.runTip);

    assert.equal(f.db.prepare('SELECT state FROM run_integration_transactions WHERE queue_row_id = 2').get().state, 'failed');
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 2').get().status, 'finalizing', 'transaction retirement does not decide the row verdict');
    assert.deepEqual({ ...f.db.prepare('SELECT status, verdict FROM prompts WHERE id = 3').get() }, { status: 'completed', verdict: 'shipped' });
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 4').get().status, 'pending');
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 5').get().status, 'pending_approval');

    const second = await runMechanicalStallHealSweep(f.options);
    assert.equal(second.healed.length, 0);
    assert.equal(f.notifications.length, 5);
    assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM mechanical_stall_heals').get().count, 5);
  } finally { f.close(); }
});

test('AU2 refuses non-terminal mechanically plausible candidates until AU1 has alarmed them', async () => {
  const f = fixture();
  try {
    const result = await runMechanicalStallHealSweep({ ...f.options, dryRun: true });
    assert.deepEqual(result.wouldHeal.map(item => item.healType), ['terminal-pool-slot']);
    assert.ok(result.alarms.filter(alarm => alarm.type === 'au1-evidence-not-alarmed').length >= 4);
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 4').get().status, 'running');
    assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'owned', 'dry run preserves the terminal slot until the real pass');
  } finally { f.close(); }
});

test('a terminal slot without an AU1 alarm releases automatically and preserves its run branch', async () => {
  const f = fixture();
  try {
    const result = await runMechanicalStallHealSweep(f.options);
    assert.equal(result.healed.some(item => item.healType === 'terminal-pool-slot'), true);
    assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'available');
    assert.equal(f.db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = 1').get().state, 'cleaned');
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/run/q1']).stdout, f.runTip, 'terminal cleanup preserves the run branch');
    assert.match(git(f.repo, ['for-each-ref', '--format=%(refname)', 'refs/orbit/recovery/q1/']).stdout, /^refs\/orbit\/recovery\/q1\//);
  } finally { f.close(); }
});

test('live slots, conflicts, and unreachable partials remain alarms or untouched', async () => {
  const f = fixture();
  try {
    await primeAu1Evidence(f);
    const result = await runMechanicalStallHealSweep(f.options);
    const liveSlot = f.db.prepare('SELECT state, owner_queue_row_id FROM worktree_dependency_pool WHERE slot_id = 2').get();
    assert.deepEqual({ ...liveSlot }, { state: 'owned', owner_queue_row_id: 6 });
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 6').get().status, 'running');

    const conflict = f.db.prepare('SELECT state, conflict_files FROM run_integration_transactions WHERE queue_row_id = 7').get();
    assert.deepEqual({ ...conflict }, { state: 'applying', conflict_files: '["conflicted.txt"]' });
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 7').get().status, 'finalizing_blocked');
    assert.ok(result.alarms.some(alarm => alarm.type === 'integration-judgment-required' && alarm.queueRowId === 7));

    assert.deepEqual({ ...f.db.prepare('SELECT status, verdict FROM prompts WHERE id = 8').get() }, { status: 'partial', verdict: 'partial' });
    assert.equal(git(f.repo, ['merge-base', '--is-ancestor', f.unreachable, 'master'], { allowFailure: true }).status, 1);
  } finally { f.close(); }
});

test('#6117 operator actions reuse the AU2 repairs without requiring an alarm', async () => {
  const f = fixture();
  try {
    const common = { ...f.options, log: message => f.logs.push(message) };
    const actions = [
      { type: 'terminal-pool-slot', project: 'orbit', queueRowId: 1, resourceId: 1, actor: 'fixture-operator', confirmedEntity: 'RELEASE orbit/slot-1 q1' },
      { type: 'stranded-integration-transaction', project: 'orbit', queueRowId: 2, resourceId: 1, actor: 'fixture-operator', confirmedEntity: 'RETIRE transaction-1 q2' },
      { type: 'reachable-partial', project: 'orbit', queueRowId: 3, actor: 'fixture-operator' },
      { type: 'abandoned-no-work-row', project: 'orbit', queueRowId: 4, actor: 'fixture-operator', confirmedEntity: 'RESET q4 TO PENDING' },
    ];
    for (const operatorAction of actions) {
      const result = await runMechanicalStallOperatorAction({ ...common, operatorAction });
      assert.equal(result.repaired?.healType, operatorAction.type, operatorAction.type);
      assert.equal(result.repaired?.evidence?.au1Alarm?.conditionId, 'operator-request');
    }
    assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id=1').get().state, 'available');
    assert.equal(f.db.prepare('SELECT state FROM run_integration_transactions WHERE id=1').get().state, 'failed');
    assert.deepEqual({ ...f.db.prepare('SELECT status, verdict FROM prompts WHERE id=3').get() }, { status: 'completed', verdict: 'shipped' });
    assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id=4').get().status, 'pending');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS count FROM mechanical_stall_heals').get().count, 4);
    assert.equal(f.logs.filter(line => line.startsWith('[auto-heal] ')).length, 4, 'every manual repair uses the shared durable repair logger');
  } finally { f.close(); }
});

test('debug startup and explicit operator wiring retain healing while queue polling stays scan-free', () => {
  const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
  const dashboard = readFileSync(join(process.cwd(), 'src', 'dashboard.html'), 'utf8');
  assert.match(server, /_earlyMechanicalPreview\s*=\s*await _runMechanicalStallHealSweep\(\{ \.\.\._earlyMechanicalHealOptions, dryRun: true \}\)[\s\S]*?_earlyMechanicalHealing\s*=\s*await _runMechanicalStallHealSweep\(_earlyMechanicalHealOptions\)/);
  assert.match(server, /_earlyAu1Refresh\s*=\s*await app\._autonomyStallDetector\?\.cycle\(\)[\s\S]*?_earlyMechanicalPreview/);
  assert.ok(
    server.indexOf("const app = await runAttributedStartupPhase('create-app'") < server.indexOf('const _earlyAu1Refresh = await app._autonomyStallDetector?.cycle()'),
    'the startup AU1 refresh must run only after the app binding is initialized',
  );
  const pollBody = server.slice(server.indexOf('async function poll()'), server.indexOf('function startQueueRunner()'));
  assert.doesNotMatch(pollBody, /_runMechanicalStallHealSweep|_autonomyStallDetector\?\.cycle/);
  assert.match(server, /_runMechanicalStallOperatorAction\([\s\S]*?operatorAction: action/);
  assert.match(server, /app\.get\('\/api\/mechanical-stall-heals'[\s\S]*?FROM mechanical_stall_heals ORDER BY id DESC LIMIT 200/);
  assert.match(dashboard, /_sseRouter\.on\('mechanical-stall-healed'/);
  assert.match(dashboard, /fetch\('\/api\/mechanical-stall-heals'\)/);
  assert.match(dashboard, /category: 'mechanical-stall-healed'/);
});

function jsonObject(value) {
  const parsed = JSON.parse(value);
  return parsed && typeof parsed === 'object';
}
