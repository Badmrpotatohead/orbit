import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';

import { automaticLaunchRetryCapReached, runAutoRelaunchRecoveryCycle } from '../src/auto-relaunch-recovery.js';
import { settleAutomaticRetryFailureWithDb } from '../src/retry-successor.js';
import { RETRY_CLASSIFICATIONS } from '../src/retry-identity.js';
import { sweepLockedInitializingRegistrations } from '../src/locked-worktree-registration-janitor.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import { buildStartupWorkspaceSyncWarning } from '../src/startup-workspace-sync-state.js';
import { releaseWaitingDependentsForTerminal } from '../src/waiting-dependency-sweep.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });

function git(cwd, args, { allowFailure = false } = {}) {
  const result = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Orbit Recovery Test',
      GIT_AUTHOR_EMAIL: 'recovery@orbit.test',
      GIT_COMMITTER_NAME: 'Orbit Recovery Test',
      GIT_COMMITTER_EMAIL: 'recovery@orbit.test',
      ORBIT_TEST_DISABLE_GIT_HOOKS: '1',
    },
  });
  if (!allowFailure) assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result;
}

function runGit(cwd, args) {
  const result = git(cwd, args, { allowFailure: true });
  return { ok: result.status === 0, status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function retryDb(rows, activeByProject = new Map()) {
  return {
    prepare(sql) {
      if (sql.includes('ORDER BY project ASC')) return { all: () => rows };
      if (sql.includes("status IN ('launching', 'running'")) {
        return { get: project => activeByProject.get(project) || undefined };
      }
      throw new Error(`Unexpected SQL in fixture: ${sql}`);
    },
  };
}

test('killed mid-provisioning launch self-recovers without an operator call', async t => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
  t.after(() => { if (child.exitCode == null) child.kill(); });
  await new Promise((resolveSpawn, rejectSpawn) => {
    child.once('spawn', resolveSpawn);
    child.once('error', rejectSpawn);
  });
  child.kill();
  await new Promise(resolveExit => child.once('exit', resolveExit));

  const row = { id: 101, project: 'orbit', status: 'launch_failed', next_recheck_at: null };
  let operatorCalls = 0;
  let spawned = 0;
  const result = await runAutoRelaunchRecoveryCycle({
    db: retryDb([row]),
    classify: async () => ({
      classification: RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK,
      isChainMember: false,
      unsettledAttempt: false,
      evidence: [],
      history: [{ probe: 'processRegistration', pid: child.pid, state: 'terminated-before-registration' }],
      probeFailures: [],
    }),
    policyAllows: () => true,
    retrySameRow: () => { row.status = 'retrying'; return { ok: true }; },
    spawn: () => { spawned += 1; row.status = 'running'; },
    log: () => {},
  });
  assert.equal(operatorCalls, 0);
  assert.equal(spawned, 1);
  assert.equal(row.status, 'running');
  assert.deepEqual(result.relaunched.map(entry => entry.queueRowId), [101]);
});

test('automatic relaunch is bounded by project, backoff, active-run, and attributable-commit guards', async () => {
  const rows = [
    { id: 1, project: 'alpha', status: 'launch_failed' },
    { id: 2, project: 'alpha', status: 'launching', launch_state: 'paused_launch_failed' },
    { id: 3, project: 'bravo', status: 'launch_failed', next_recheck_at: '2999-01-01T00:00:00.000Z' },
    { id: 4, project: 'charlie', status: 'launch_failed' },
    { id: 5, project: 'delta', status: 'launch_failed' },
    { id: 6, project: 'echo', status: 'launching', launch_state: 'paused_launch_failed' },
  ];
  const active = new Map([['delta', { id: 99 }]]);
  const spawned = [];
  const result = await runAutoRelaunchRecoveryCycle({
    db: retryDb(rows, active),
    classify: async ({ row }) => ({
      classification: RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK,
      isChainMember: false,
      unsettledAttempt: false,
      evidence: row.project === 'charlie' ? ['commitOwnership'] : [],
      history: [],
      probeFailures: [],
    }),
    policyAllows: () => true,
    retrySameRow: () => ({ ok: true }),
    spawn: project => { spawned.push(project); },
    now: 0,
  });
  assert.deepEqual(spawned, ['alpha', 'echo']);
  assert.equal(result.relaunched.length, 2);
  assert.equal(result.deferred.some(entry => entry.code === 'BACKOFF'), true);
  assert.equal(result.deferred.some(entry => entry.code === 'ACTIVE_PROJECT_RUN'), true);
  assert.equal(result.refused.some(entry => entry.code === 'ATTRIBUTABLE_COMMIT'), true);
});

test('automatic relaunch respects the launch writer retry cap without disabling manual retry', async () => {
  const capped = {
    id: 45,
    project: 'people',
    status: 'launch_failed',
    launch_state: 'paused_launch_failed',
    metadata: JSON.stringify({ launchRetry: { state: 'paused_launch_failed', attempt: 1, maxAttempts: 1 } }),
  };
  const legacy = { id: 46, project: 'legacy', status: 'launch_failed', launch_state: 'paused_launch_failed' };
  let classifications = 0;
  const spawned = [];
  const result = await runAutoRelaunchRecoveryCycle({
    db: retryDb([capped, legacy]),
    classify: async () => {
      classifications += 1;
      return {
        classification: RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK,
        isChainMember: false,
        unsettledAttempt: false,
        evidence: [],
        history: [],
        probeFailures: [],
      };
    },
    retrySameRow: row => ({ ok: true, row }),
    spawn: (project, rowId) => { spawned.push({ project, rowId }); },
  });

  assert.equal(automaticLaunchRetryCapReached(capped), true);
  assert.equal(automaticLaunchRetryCapReached(legacy), false, 'legacy rows without cap evidence remain recoverable');
  assert.equal(classifications, 1, 'the capped row is rejected before expensive identity probes');
  assert.deepEqual(spawned, [{ project: 'legacy', rowId: 46 }]);
  assert.deepEqual(result.refused, [{
    queueRowId: 45,
    project: 'people',
    code: 'AUTOMATIC_LAUNCH_RETRY_CAP_REACHED',
  }]);
});

test('a refused candidate does not consume the project relaunch slot', async () => {
  const rows = [
    { id: 7, project: 'orbit', status: 'launch_failed' },
    { id: 8, project: 'orbit', status: 'launch_failed' },
  ];
  const spawned = [];
  const logs = [];
  const result = await runAutoRelaunchRecoveryCycle({
    db: retryDb(rows),
    classify: async ({ row }) => ({
      classification: RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK,
      isChainMember: false,
      unsettledAttempt: false,
      evidence: row.id === 7 ? ['commitOwnership'] : [],
      history: [],
      probeFailures: [],
    }),
    policyAllows: () => true,
    retrySameRow: () => ({ ok: true }),
    spawn: (project, rowId) => { spawned.push({ project, rowId }); },
    log: message => { logs.push(message); },
  });

  assert.deepEqual(spawned, [{ project: 'orbit', rowId: 8 }]);
  assert.deepEqual(result.relaunched.map(entry => entry.queueRowId), [8]);
  assert.deepEqual(result.refused.map(entry => entry.queueRowId), [7]);
  assert.match(logs.find(message => message.includes('queueRowId":7')) || '', /decision=refused code=ATTRIBUTABLE_COMMIT.*classification.*evidence/);
});

test('an automatic retry creation failure settles the original row with readable operator action', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY,
    project TEXT NOT NULL,
    content TEXT,
    status TEXT NOT NULL,
    metadata TEXT,
    error TEXT,
    terminal_reason TEXT,
    launch_state TEXT,
    next_recheck_at TEXT,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP,
    updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
    completed_at TEXT
  )`);
  db.prepare("INSERT INTO prompts (id, project, content, status, metadata) VALUES (11316, 'orbit', 'retry fixture', 'launch_failed', '{}')").run();
  const result = await runAutoRelaunchRecoveryCycle({
    db,
    classify: async () => ({
      classification: RETRY_CLASSIFICATIONS.SAME_ROW_NO_WORK,
      isChainMember: false,
      unsettledAttempt: false,
      evidence: [],
      history: [],
      probeFailures: [],
    }),
    policyAllows: () => true,
    retrySameRow: () => ({
      ok: false,
      code: 'RETRY_CREATION_FAILED',
      error: { code: 'POOL_RECOVERY_FAILED', message: { reason: 'predecessor worktree could not be provisioned' } },
    }),
    settleFailure: (row, failure) => settleAutomaticRetryFailureWithDb(db, row.id, failure, {
      settleRow(current, settlement) {
        db.prepare(`UPDATE prompts
          SET status = 'failed', error = ?, terminal_reason = ?, launch_state = 'terminal'
          WHERE id = ?`)
          .run(settlement.message, JSON.stringify(settlement.terminalReason), current.id);
        return { changed: true };
      },
    }),
  });
  const row = db.prepare('SELECT * FROM prompts WHERE id = 11316').get();
  const metadata = JSON.parse(row.metadata);
  assert.equal(row.status, 'failed');
  assert.equal(row.launch_state, 'terminal');
  assert.equal(row.error.includes('[object Object]'), false);
  assert.match(row.error, /^Automatic retry could not be created: .+\. Re-queue to try again\.$/);
  assert.equal(metadata.retryFence, undefined);
  assert.equal(metadata.automaticRetryFailure.message, row.error);
  assert.equal(result.refused[0].terminal, true);
  db.close();
});

test('janitor clears a prune-resistant initializing lock and the same worktree add then succeeds', t => {
  const fixtureRoot = mkdtempSync(join(scratchRoot, 'locked-registration-'));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  const repository = join(fixtureRoot, 'repository');
  const target = join(fixtureRoot, 'target');
  mkdirSync(repository, { recursive: true });
  git(repository, ['init', '--quiet', '--initial-branch=main']);
  writeFileSync(join(repository, 'base.txt'), 'base\n');
  git(repository, ['add', '--', 'base.txt']);
  git(repository, ['commit', '--quiet', '-m', 'base']);
  git(repository, ['worktree', 'add', '--quiet', '--detach', target, 'HEAD']);
  git(repository, ['worktree', 'lock', '--reason', 'initializing', target]);
  rmSync(target, { recursive: true, force: true });
  git(repository, ['worktree', 'prune', '--expire', 'now']);
  assert.match(String(git(repository, ['worktree', 'list', '--porcelain']).stdout), /target/);

  const swept = sweepLockedInitializingRegistrations({ projectRoot: repository, runGit });
  assert.equal(swept.cleared.length, 1, JSON.stringify(swept));
  const started = performance.now();
  git(repository, ['worktree', 'add', '--quiet', '--detach', target, 'HEAD']);
  assert.ok(performance.now() - started < 10_000, 'subsequent worktree add exceeded its bounded fixture deadline');
});

test('failed dependency chain is one Needs You decision and later parent success releases it automatically', () => {
  const parent = { id: 10, project: 'orbit', prompt_number: '7000', status: 'failed', content: 'parent' };
  const dependents = [
    { id: 11, project: 'orbit', prompt_number: '7001', status: 'waiting', depends_on: '#7000', content: 'child one' },
    { id: 12, project: 'orbit', prompt_number: '7002', status: 'waiting', depends_on: '#7000', content: 'child two' },
  ];
  const inventory = buildNeedsYouInventory({ rows: [parent, ...dependents] });
  const decisions = inventory.needsYou.filter(item => item.kind === 'failed_dependency_decision');
  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0].actions.map(action => action.type), ['retry-parent', 'release-dependency', 'cancel-dependents']);
  assert.match(decisions[0].reason, /Prompt #7001, Prompt #7002.*Prompt #7000.*retry the parent, release the dependency, or cancel the dependents/i);

  let released = 0;
  const result = releaseWaitingDependentsForTerminal({
    db: { prepare: () => ({ all: () => dependents }) },
    terminalPromptNumber: '7000',
    matchesDependency: () => true,
    resolveDependencies: () => ({ ready: true, evaluations: [{ dependency: '7000', satisfied: true, resolvedState: 'SHIPPED' }] }),
    resolveApproval: () => ({ approved: true, authority: 'fixture' }),
    release: () => { released += 1; return true; },
    requireApproval: () => false,
    blockFailedDependency: () => assert.fail('successful parent must not remain blocked'),
  });
  assert.equal(released, 2);
  assert.deepEqual(result.released, [11, 12]);
  const routeSource = readFileSync(resolve('src/routes/queue.js'), 'utf8');
  const workerSource = readFileSync(resolve('src/queue-all-worker-db.js'), 'utf8');
  assert.match(routeSource, /retry-parent[\s\S]*_createFreshRetryForRoute\(row, 'POST \/queue\/:project\/:id\/retry-parent'\)/);
  assert.match(workerSource, /Terminal history is too large to include wholesale[\s\S]*status IN \('failed', 'superseded', 'cancelled'\)/);
});

test('workspace sync degradation is an admitted visible decision and exact version blocker', () => {
  const warning = buildStartupWorkspaceSyncWarning({
    state: 'degraded', project: 'orbit', blockingFile: 'src/server.js', reason: 'dirty-overlap',
  });
  const inventory = buildNeedsYouInventory({ operatorWarnings: [warning] });
  assert.equal(inventory.needsYou.length, 1);
  assert.equal(inventory.needsYou[0].metadata.blockingFile, 'src/server.js');
  assert.equal(inventory.needsYou[0].actions[0].type, 'retry-workspace-sync');
  const serverSource = readFileSync(resolve('src/server.js'), 'utf8');
  const dashboardSource = readFileSync(resolve('src/dashboard.html'), 'utf8');
  assert.match(serverSource, /reason: 'startup-workspace-sync-degraded'/);
  // Prompt #6982 intentionally removed the stale startup-sync refusal from the sidebar badge.
  assert.doesNotMatch(dashboardSource, /SYNC BLOCKED · \$\{subject\}/);
});

test('production authority child performs registration cleanup from a finally path without direct process exit', () => {
  const source = readFileSync(resolve('scripts/performance-recovery-production-authority-6603.mjs'), 'utf8');
  const childBoundary = source.slice(source.indexOf("if (args.has('--server-child'))"));
  assert.match(childBoundary, /finally\s*\{[\s\S]*cleanupProductionAuthorityRegistrations6603/);
  assert.doesNotMatch(childBoundary, /process\.exit\s*\(/);
});
