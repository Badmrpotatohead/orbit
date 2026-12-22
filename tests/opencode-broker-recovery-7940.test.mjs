import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';
import {
  brokerRecoveryDecision, inspectBrokerWorktree,
  readBrokerWorktreeEvidence, requeueBrokerDisconnectedRun, brokerConnectionTerminalReason,
  recoveryMetadata, brokerResumeOwnership,
} from '../src/opencode-broker-recovery.js';
import {
  ensureRunLifecycleSchema, makeIsolationClaimHook, provisionRunWorktreeAsync,
  prepareRunClaimContextAsync,
  retireUnregisteredRunOwnership, sweepRunWorktrees,
} from '../src/worktree-run-isolation.js';
import { buildRetrySuccessorMetadata } from '../src/retry-successor.js';
import { classifyProcessTermination } from '../src/run-process-exit-diagnostic.js';
import { completionVerdictFromFacts } from '../src/queue.js';
import { evaluateClaimDispatchApproval } from '../src/dispatch-approval-authority.js';
import { createRetryModelFixtureDb, seedRetryPredecessor } from './helpers/retry-successor-model-fixture.mjs';

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'broker-7940-'));
const databases = [];
after(() => { for (const db of databases) db.close(); });

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) if (/^GIT_(?:INDEX_FILE|DIR|WORK_TREE|CONFIG_)/.test(key)) delete env[key];
  return execFileSync('git', ['-c', 'core.hooksPath=', ...args], { cwd, env, encoding: 'utf8', windowsHide: true }).trim();
}
async function runGit(cwd, args) { return { ok: true, stdout: git(cwd, args), stderr: '' }; }

function fixture(label) {
  const repo = join(root, label);
  mkdirSync(repo);
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit test']);
  writeFileSync(join(repo, 'code.txt'), 'baseline\n');
  writeFileSync(join(repo, '.gitignore'), '.orbit*\n');
  git(repo, ['add', 'code.txt', '.gitignore']);
  git(repo, ['commit', '-m', 'baseline']);
  const baseline = git(repo, ['rev-parse', 'HEAD']);
  const db = createRetryModelFixtureDb();
  databases.push(db);
  db.exec('ALTER TABLE prompts ADD COLUMN completed_at TEXT; ALTER TABLE prompts ADD COLUMN initial_head TEXT; ALTER TABLE prompts ADD COLUMN initial_snapshot_id TEXT; ALTER TABLE prompts ADD COLUMN cancelled_by_user INTEGER DEFAULT 0');
  ensureRunLifecycleSchema(db);
  return { repo, baseline, db };
}

async function registeredRun(f, label, { pool = false } = {}) {
  const id = seedRetryPredecessor(f.db, { project: 'orbit',
    content: `[Orbit] Prompt #7940${label} — fixture\ncomplexity: high\naudit: false`,
    promptNumber: `7940${label}`, model: 'opencode-go/deepseek-v4.1-flash', terminalStatus: 'running' });
  f.db.prepare('UPDATE prompts SET launch_attempt_id = ?, initial_head = ?, initial_snapshot_id = ? WHERE id = ?')
    .run(`attempt-${id}`, f.baseline, `root-snapshot-${id}`, id);
  const worktreePath = join(f.repo, `run-${id}`);
  git(f.repo, ['worktree', 'add', '-b', `run/q${id}`, worktreePath, f.baseline]);
  const hook = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo,
    canonicalRef: 'refs/heads/master', baselineCommit: f.baseline });
  const ownership = hook(f.db, id);
  const actualOwnership = { ...ownership, worktreePath, ...(pool ? { slotId: id } : {}) };
  const launch = await readBrokerWorktreeEvidence(worktreePath);
  f.db.prepare('UPDATE worktree_run_lifecycle SET ownership_json = ?, state = ? WHERE queue_row_id = ?')
    .run(JSON.stringify(actualOwnership), 'running', id);
  if (pool) f.db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token, created_at, updated_at)
    VALUES ('orbit', ?, ?, 'owned', ?, ?, 'fixture', 'fixture')`).run(id, worktreePath, id, ownership.runToken);
  const metadata = { ...recoveryMetadata(f.db.prepare('SELECT * FROM prompts WHERE id = ?').get(id)),
    worktreeRunOwnership: actualOwnership, worktreeRunIsolation: actualOwnership,
    brokerLaunchWorktreeEvidence: launch, resolvedRunner: 'opencode',
    resolvedModel: 'opencode-go/deepseek-v4.1-flash', resolvedProvider: 'opencode-go' };
  f.db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), id);
  return { id, worktreePath, ownership: actualOwnership, row: f.db.prepare('SELECT * FROM prompts WHERE id = ?').get(id) };
}

class Worker extends EventEmitter {
  constructor(generation) { super(); this.pid = 7000 + generation; this.connected = true; this.stderr = new EventEmitter(); this.spawns = 0; }
  send(message, callback) {
    if (message.type === 'spawn') {
      const pid = this.pid + 100 + ++this.spawns;
      queueMicrotask(() => this.emit('message', { type: 'spawned', sessionId: message.sessionId, pid }));
    }
    callback?.(null);
  }
  disconnect() { this.connected = false; this.emit('disconnect'); }
}


test('written, staged, and committed work is preserved; changed bytes never authorize an automatic retry', async () => {
  const f = fixture('work');
  const run = await registeredRun(f, 'c');
  const baseline = recoveryMetadata(run.row).brokerLaunchWorktreeEvidence;
  const inspect = () => inspectBrokerWorktree({ worktreePath: run.worktreePath, baseline });
  writeFileSync(join(run.worktreePath, 'owned.txt'), 'work product');
  assert.equal((await inspect()).hasWork, true);
  git(run.worktreePath, ['add', 'owned.txt']);
  assert.equal((await inspect()).hasWork, true);
  git(run.worktreePath, ['commit', '-m', '[Orbit] Prompt #7940c — work product']);
  const work = await inspect();
  assert.equal(work.commitExists, true);
  assert.equal(brokerRecoveryDecision({ row: run.row, runner: 'opencode', dead: true, work }), 'preserve');
  assert.equal(requeueBrokerDisconnectedRun(f.db, run.row, { state: 'preserve', processDead: true, hasWork: true }).ok, false);
  assert.equal(readFileSync(join(run.worktreePath, 'owned.txt'), 'utf8'), 'work product');
  assert.equal(git(run.worktreePath, ['rev-parse', 'HEAD']), work.head);
});

test('already-dirty launch files are baseline; changing an untracked file after launch is work', async () => {
  const f = fixture('dirty-baseline');
  writeFileSync(join(f.repo, 'generated.txt'), 'launch rule');
  const baseline = await readBrokerWorktreeEvidence(f.repo);
  assert.equal((await inspectBrokerWorktree({ worktreePath: f.repo, baseline })).hasWork, false);
  writeFileSync(join(f.repo, 'generated.txt'), 'agent edits');
  assert.equal((await inspectBrokerWorktree({ worktreePath: f.repo, baseline })).hasWork, true);
});

test('ordinary exit code 1, provider/authentication failure, and cancellation retain their own authority', () => {
  assert.equal(classifyProcessTermination({ code: 1 }).source, 'agent-exit');
  assert.equal(classifyProcessTermination({ code: 1, signal: 'broker-error' }).source, 'orbit-runner-infrastructure');
  assert.equal(classifyProcessTermination({ code: 1, signal: 'broker-error', cancelledByUser: true }).source, 'orbit-operator-cancellation');
  for (const field of ['providerFailure', 'cancelled']) {
    assert.equal(brokerRecoveryDecision({ row: {}, runner: 'opencode', dead: true, work: { hasWork: false }, [field]: true }), 'settle');
  }
});

test('normal agent failure through the broker has no infrastructure envelope', async () => {
  const worker = new Worker(1);
  const broker = createAgentPtyBroker({ spawnWorker: () => worker });
  const proxy = await broker.spawn({ command: 'fake-opencode' });
  const exited = new Promise(resolve => proxy.onExit(resolve));
  worker.emit('message', { type: 'exit', sessionId: proxy._brokerSessionId, exitCode: 1, signal: null });
  assert.deepEqual(await exited, { exitCode: 1, signal: null });
  broker.shutdown();
});


test('work arriving between retry decision and resume is preserved and refuses provisioning', async () => {
  const f = fixture('resume-race');
  const run = await registeredRun(f, 'f', { pool: true });
  assert.equal(requeueBrokerDisconnectedRun(f.db, run.row, { state: 'retry', processDead: true,
    hasWork: false, launchAttemptId: run.row.launch_attempt_id }).ok, true);
  f.db.prepare('UPDATE prompts SET launch_attempt_id = ? WHERE id = ?').run('resume-attempt', run.id);
  const ownership = makeIsolationClaimHook({ slug: 'orbit', projectRoot: f.repo,
    baselineCommit: f.baseline, canonicalRef: 'refs/heads/master', dependencyMode: 'pool' })(f.db, run.id);
  writeFileSync(join(run.worktreePath, 'code.txt'), 'late work to preserve\n');
  await assert.rejects(provisionRunWorktreeAsync({ db: f.db, projectRoot: f.repo,
    ownership, runGit }), /preserving it without reprovisioning/);
  assert.equal(readFileSync(join(run.worktreePath, 'code.txt'), 'utf8'), 'late work to preserve\n');
  assert.equal(f.db.prepare('SELECT worktree_path FROM worktree_dependency_pool WHERE slot_id = ?').get(run.id).worktree_path, run.worktreePath);
});

test('exhausted transport loss settles once through canonical queue finalization with the infrastructure reason', async () => {
  const configDir = join(root, 'terminal-config');
  mkdirSync(configDir);
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const helperUrl = new URL('../src/opencode-broker-recovery.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    const { brokerConnectionTerminalReason } = await import(${JSON.stringify(helperUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const id = Number(db.prepare("INSERT INTO prompts (project,content,status,prompt_number,owner_pid,owner_session_id,launch_attempt_id) VALUES ('orbit','fixture','running','7940',43210,'orbit--q1','attempt-1')").run().lastInsertRowid);
    const terminalReason = brokerConnectionTerminalReason({ state: 'exhausted', processDead: true, hasWork: false, brokerGeneration: 4 });
    const options = { processEnded: true, observedVerdict: 'failed', terminalReason,
      error: terminalReason.headline, expectedOwnerPid: 43210, expectedOwnerSessionId: 'orbit--q1', expectedLaunchAttemptId: 'attempt-1' };
    const first = queue.beginCompletionFinalization(id, options);
    const duplicate = queue.beginCompletionFinalization(id, options);
    const row = db.prepare('SELECT status, verdict, terminal_reason, owner_pid FROM prompts WHERE id = ?').get(id);
    console.log(JSON.stringify({ row, first: { changed: first.changed, rejected: first.rejected, reason: first.reason }, duplicate: { changed: duplicate.changed, rejected: duplicate.rejected } }));
    process.exit(0);
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(), windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  assert.equal(result.row.status, 'failed');
  assert.equal(result.row.verdict, 'failed');
  const reason = JSON.parse(result.row.terminal_reason);
  assert.equal(reason.headline, 'Orbit runner connection failed');
  assert.equal(reason.failureClass, 'runner_infrastructure');
  assert.equal(reason.retryable, true);
  assert.ok(!result.duplicate.changed);
  const successor = buildRetrySuccessorMetadata({ metadata: { runnerConnectionRecovery: reason.evidence.runnerConnectionRecovery,
    brokerLaunchWorktreeEvidence: { head: 'old' } }, id: 1 });
  assert.equal(successor.runnerConnectionRecovery, undefined);
  assert.equal(successor.brokerLaunchWorktreeEvidence, undefined);
});


test('missing Git evidence preserves the worktree and a changed attempt/cancellation cannot requeue', async () => {
  assert.equal((await inspectBrokerWorktree({ worktreePath: root, baseline: null })).hasWork, null);
  assert.equal(brokerRecoveryDecision({ row: {}, runner: 'opencode', dead: true, work: { hasWork: null } }), 'preserve');
  const f = fixture('fences');
  const run = await registeredRun(f, 'd');
  const recovery = { state: 'retry', processDead: true, hasWork: false, launchAttemptId: 'different-attempt' };
  assert.equal(requeueBrokerDisconnectedRun(f.db, run.row, recovery).ok, false);
  f.db.prepare('UPDATE prompts SET cancelled_by_user = 1 WHERE id = ?').run(run.id);
  recovery.launchAttemptId = run.row.launch_attempt_id;
  assert.equal(requeueBrokerDisconnectedRun(f.db, run.row, recovery).ok, false);
  assert.equal(brokerResumeOwnership(f.db.prepare('SELECT * FROM prompts WHERE id = ?').get(run.id)), null);
});

test('static production wiring adopts broker sessions and preserves legacy retry receipts', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const spawn = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /_recoverBrokerDisconnect|onBrokerDisconnect|retireAgentPtyBrokerGeneration/);
  assert.match(server, /await adoptAgentPtyBrokers\(\)/);
  assert.match(server, /preserveRegistrationOwner:/);
  assert.match(server, /source: 'adopted-broker-exit'/);
  assert.match(server, /!exitCtx\.child\?\._runnerConnectionRecovery\s*&& isAgentStartupFailure/);
  assert.match(spawn, /_closeProcessTreeJob = _closeProcessTreeJob/);
  assert.match(spawn, /state: 'recovered', latestLaunchAttemptId/);
  assert.match(spawn, /state === 'resuming'\) \{\s*throw _throwPreRegistration\('broker-worktree-resume'/);
  assert.match(pipeline, /OpenCode runner disconnected — Orbit is recovering/);
  assert.match(pipeline, /Orbit runner connection failed/);
  const route = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  assert.match(route, /classifyRetryIdentity/);
  assert.match(route, /evaluateSameRowRetrySafety/);
});
