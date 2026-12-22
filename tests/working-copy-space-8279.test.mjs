import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { createPhysicalPathCache, physicalPathKey } from '../src/physical-path-identity.js';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { registerManagedWorktreeLocation } from '../src/managed-worktree-locations.js';
import { inspectWorkingCopies, reclaimWorkingCopies } from '../src/working-copy-space.js';
import { runScanTaskInWorker } from '../src/scan-executor.js';
import { _immediateTransaction, claimPoolSlotRepair, ensureRunLifecycleSchema, makeIsolationClaimHook,
  provisionDependencyPool, dependencyTreeFingerprint, returnDependencyPoolSlot } from '../src/worktree-run-isolation.js';
import { mountWorkingCopySpaceRoutes } from '../src/routes/working-copy-space.js';
import { reconcileSlotOwnershipInvariant } from '../src/slot-ownership-reconciler.js';
import { DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS } from '../src/instrumented-child-process.js';

function gitResult(cwd, args, options = {}) {
  const child = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS,
    env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
  });
  return { ok: child.status === 0, status: child.status,
    stdout: options.trimOutput === false ? String(child.stdout || '') : String(child.stdout || '').trim(),
    stderr: String(child.stderr || child.error?.message || '') };
}
function git(cwd, args) {
  const result = gitResult(cwd, args);
  assert.equal(result.ok, true, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-copy-space-8279-'));
  const projectRoot = join(directory, 'project');
  mkdirSync(projectRoot);
  git(projectRoot, ['init', '-b', 'master']);
  git(projectRoot, ['config', 'user.name', 'Orbit Test']);
  git(projectRoot, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(projectRoot, '.gitignore'), 'node_modules/\n.orbit/\nsaved/\n.worktrees/\n');
  writeFileSync(join(projectRoot, 'source.txt'), 'original\n');
  writeFileSync(join(projectRoot, 'package.json'), '{"type":"module"}\n');
  writeFileSync(join(projectRoot, 'package-lock.json'), '{"lockfileVersion":3}\n');
  writeFileSync(join(projectRoot, 'provision.mjs'), "import {mkdirSync,writeFileSync} from 'node:fs';mkdirSync('node_modules',{recursive:true});writeFileSync('node_modules/pkg','packages');");
  git(projectRoot, ['add', '.']);
  git(projectRoot, ['commit', '-m', 'baseline']);
  const baselineCommit = git(projectRoot, ['rev-parse', 'HEAD']);
  const registration = registerManagedWorktreeLocation(projectRoot, { projectId: 'copy-space-fixture', externalRoot: join(directory, 'copies') });
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
    launch_attempt_id TEXT, sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER, prompt_number TEXT)`);
  ensureRunLifecycleSchema(db);
  const worktreeConfig = { isolation: 'required', dependencyMode: 'pool', canarySlots: 2,
    nativeRuntime: 'node', nativeModules: [], provision: { command: process.execPath, args: ['provision.mjs'] } };
  const f = { db, projectRoot, directory, baselineCommit, registration, worktreeConfig, slug: 'fixture',
    runGit: async (...args) => gitResult(...args), detectProcesses: async () => ({ processes: [], diagnostics: [] }),
    measure: false };
  f.slot = (slotId = 1, legacy = false) => {
    const path = join(legacy ? join(projectRoot, '.worktrees') : registration.root, 'dependency-pool', `slot-${slotId}`);
    git(projectRoot, ['worktree', 'add', '--detach', path, baselineCommit]);
    mkdirSync(join(path, 'node_modules'));
    writeFileSync(join(path, 'node_modules', 'pkg'), 'package bytes');
    // Scaffold edits are authored by Orbit and not unfinished agent work.
    writeFileSync(join(path, 'AGENTS.md'), 'managed scaffold');
    writeFileSync(join(path, '.orbit-pool-owner.json'), JSON.stringify({ slotId }));
    db.prepare(`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state, created_at, updated_at)
      VALUES ('fixture', ?, ?, 'available', 'fixture', 'fixture')`).run(slotId, path);
    return path;
  };
  t.after(() => {
    db.close();
    // This UUID fixture owns the entire absolute directory. Never target the
    // machine's shared worktree base or a path taken from a production row.
    assert.equal(resolve(directory).startsWith(resolve(tmpdir())), true);
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
  });
  return f;
}

test('concurrent acquisition after inspection survives reclamation through the real admission hook', async t => {
  const f = fixture(t), path = f.slot();
  f.db.prepare("INSERT INTO prompts (id,project,status,metadata) VALUES (1,'fixture','running','{}')").run();
  let acquired;
  const detectProcesses = async () => {
    if (!acquired) acquired = _immediateTransaction(f.db, () => makeIsolationClaimHook({ ...f,
      canonicalRef: 'refs/heads/master', dependencyMode: 'pool' })(f.db, 1));
    return { processes: [], diagnostics: [] };
  };
  const result = await reclaimWorkingCopies({ ...f, paths: [path], detectProcesses });
  assert.equal(result.removed, 0, JSON.stringify(result));
  assert.equal(result.results[0].reason, 'in-use');
  assert.equal(existsSync(join(path, 'source.txt')), true);
  assert.equal(f.db.prepare('SELECT owner_run_token FROM worktree_dependency_pool').get().owner_run_token, acquired.runToken);
});

test('admission cannot acquire a copy after reclamation holds its existing mutation fence', async t => {
  const f = fixture(t), path = f.slot();
  f.db.prepare("INSERT INTO prompts (id,project,status,metadata) VALUES (1,'fixture','running','{}')").run();
  let attempted = false;
  const detectProcesses = async () => {
    if (f.db.prepare('SELECT repair_token FROM worktree_dependency_pool').get().repair_token) {
      attempted = true;
      assert.throws(() => _immediateTransaction(f.db, () => makeIsolationClaimHook({ ...f,
        canonicalRef: 'refs/heads/master', dependencyMode: 'pool' })(f.db, 1)), /capacity exhausted/);
    }
    return { processes: [], diagnostics: [] };
  };
  const result = await reclaimWorkingCopies({ ...f, paths: [path], detectProcesses });
  assert.equal(attempted, true);
  assert.equal(result.removed, 1, JSON.stringify(result));
  assert.equal(existsSync(path), false);
});

for (const scenario of ['dirty', 'unintegrated', 'ignored-artifact', 'active-repair', 'resumable', 'launch-claim']) {
  test(`${scenario} copy is kept with a visible reason`, async t => {
    const f = fixture(t), path = f.slot();
    const reasons = { dirty: 'unfinished', unintegrated: 'unfinished', 'ignored-artifact': 'ignored-artifacts',
      'active-repair': 'repair-active', resumable: 'resumable', 'launch-claim': 'resumable' };
    if (scenario === 'dirty') writeFileSync(join(path, 'source.txt'), 'unfinished');
    if (scenario === 'unintegrated') {
      writeFileSync(join(path, 'source.txt'), 'unpublished');
      git(path, ['add', 'source.txt']); git(path, ['commit', '-m', 'unfinished']);
    }
    if (scenario === 'ignored-artifact') {
      mkdirSync(join(path, 'saved')); writeFileSync(join(path, 'saved', 'valuable.txt'), 'saved work');
    }
    if (scenario === 'active-repair') assert.equal(claimPoolSlotRepair(f.db, {
      slug: f.slug, slotId: 1, expectedStates: ['available'], targetState: 'rebuilding', expectedOwner: null }).ok, true);
    if (scenario === 'resumable') f.db.prepare(`INSERT INTO worktree_run_lifecycle
      (queue_row_id,slug,state,ownership_json,created_at,updated_at) VALUES (1,'fixture','ready',?,'fixture','fixture')`)
      .run(JSON.stringify({ worktreePath: path }));
    if (scenario === 'launch-claim') {
      f.db.exec('CREATE TABLE runner_launch_claims (worktree_path TEXT)');
      f.db.prepare('INSERT INTO runner_launch_claims VALUES (?)').run(path);
    }
    const preview = await inspectWorkingCopies(f);
    assert.equal(preview.copies[0].reason, reasons[scenario]);
    assert.ok(preview.copies[0].message);
    const outcome = await reclaimWorkingCopies({ ...f, paths: [path] });
    assert.equal(outcome.removed, 0);
    assert.equal(outcome.results[0].reason, reasons[scenario]);
    assert.equal(existsSync(path), true);
  });
}

for (const busy of [false, true]) {
  test(`released copy is ${busy ? 'kept while in use' : 'reclaimed without a reaper pass'}`, async t => {
    const f = fixture(t), path = f.slot(), unrelated = f.slot(2), logs = [];
    const ownership = { worktreePath: path, slotId: 1, runToken: 'released-token',
      queueRowId: 7, baselineCommit: f.baselineCommit, canonicalRef: 'refs/heads/master' };
    writeFileSync(join(path, '.orbit-pool-owner.json'), JSON.stringify(ownership));
    f.db.prepare("INSERT INTO prompts (id,project,status,metadata) VALUES (7,'fixture','completed','{}')").run();
    f.db.prepare(`INSERT INTO worktree_run_lifecycle (queue_row_id,slug,state,ownership_json,created_at,updated_at)
      VALUES (7,'fixture','cleanup-pending',?,'fixture','fixture')`).run(JSON.stringify(ownership));
    f.db.prepare(`UPDATE worktree_dependency_pool SET state = 'owned', owner_queue_row_id = 7,
      owner_run_token = 'released-token', dependency_fingerprint = ? WHERE slot_id = 1`)
      .run(dependencyTreeFingerprint(path));
    let unrelatedInspections = 0;
    const result = await returnDependencyPoolSlot({ ...f, queueRowId: 7, baselineCommit: f.baselineCommit,
      ownerIsLive: () => false, detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
      detectWorktreeProcesses: async () => ({ processes: busy ? [{ pid: 123 }] : [], diagnostics: [] }),
      runGit: async (cwd, args, options) => {
        if (cwd === unrelated && args[0] === 'status') unrelatedInspections++;
        return gitResult(cwd, args, options);
      }, log: line => logs.push(line) });
    assert.equal(result.returned, true, JSON.stringify(result));
    assert.equal(existsSync(path), busy);
    assert.equal(existsSync(unrelated), true, 'release must select only its own copy');
    assert.equal(unrelatedInspections, 0);
    assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state,
      busy ? 'available' : 'reclaimed');
    assert.ok(logs.some(line => line.includes(`release reclaim project=fixture slot=1 removed=${busy ? 0 : 1} kept=${busy ? 1 : 0}`)), logs.join('\n'));
  });
}

test('the existing slot-release event replaces reclamation in the reaper pass', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(server, /reclaimIdleWorkingCopies|poolReclaim/);
});

test('eligibility is rechecked under the reservation before destructive steps', async t => {
  const f = fixture(t), path = f.slot();
  let inspections = 0;
  const runGit = async (cwd, args, options) => {
    if (args[0] === 'status' && ++inspections === 2) writeFileSync(join(path, 'new-work.txt'), 'arrived after selection');
    return gitResult(cwd, args, options);
  };
  const outcome = await reclaimWorkingCopies({ ...f, runGit, paths: [path] });
  assert.equal(outcome.removed, 0);
  assert.equal(outcome.results[0].reason, 'unfinished');
  assert.equal(readFileSync(join(path, 'new-work.txt'), 'utf8'), 'arrived after selection');
  assert.equal(f.db.prepare('SELECT repair_token FROM worktree_dependency_pool').get().repair_token, null);
});

test('junction destinations and canonical packages survive removal', async t => {
  const f = fixture(t), path = f.slot();
  const sentinel = join(f.directory, 'external-sentinel');
  mkdirSync(sentinel); writeFileSync(join(sentinel, 'keep.txt'), 'do not follow');
  mkdirSync(join(f.projectRoot, 'node_modules'));
  writeFileSync(join(f.projectRoot, 'node_modules', 'keep.txt'), 'canonical');
  symlinkSync(sentinel, join(path, 'node_modules', 'nested-link'), process.platform === 'win32' ? 'junction' : 'dir');
  const outcome = await reclaimWorkingCopies({ ...f, paths: [path] });
  assert.equal(outcome.removed, 1, JSON.stringify(outcome));
  assert.equal(readFileSync(join(sentinel, 'keep.txt'), 'utf8'), 'do not follow');
  assert.equal(readFileSync(join(f.projectRoot, 'node_modules', 'keep.txt'), 'utf8'), 'canonical');
});

test('unregistered lookalike directory and project root cannot be removed', async t => {
  const f = fixture(t);
  const path = join(f.registration.root, 'dependency-pool', 'slot-1');
  mkdirSync(path, { recursive: true }); writeFileSync(join(path, 'user-content'), 'mine');
  f.db.prepare(`INSERT INTO worktree_dependency_pool (slug,slot_id,worktree_path,state,created_at,updated_at)
    VALUES ('fixture',1,?,'available','fixture','fixture')`).run(path);
  const outcome = await reclaimWorkingCopies({ ...f, paths: [path, f.projectRoot] });
  assert.equal(outcome.removed, 0);
  assert.equal(outcome.results.every(item => item.reason === 'unregistered'), true);
  assert.equal(readFileSync(join(path, 'user-content'), 'utf8'), 'mine');
});

test('a root replaced by a junction during removal never stages or deletes its destination', async t => {
  const f = fixture(t), path = f.slot();
  const sentinel = join(f.directory, 'root-sentinel'), parked = join(f.directory, 'parked-copy');
  mkdirSync(sentinel); writeFileSync(join(sentinel, 'keep.txt'), 'untouched');
  let inventories = 0;
  const runGit = async (cwd, args, options) => {
    const result = gitResult(cwd, args, options);
    if (args[0] === 'worktree' && args[1] === 'list' && ++inventories === 3) {
      renameSync(path, parked);
      symlinkSync(sentinel, path, process.platform === 'win32' ? 'junction' : 'dir');
    }
    return result;
  };
  const outcome = await reclaimWorkingCopies({ ...f, runGit, paths: [path] });
  assert.equal(inventories >= 3, true);
  assert.equal(outcome.removed, 0);
  assert.equal(readFileSync(join(sentinel, 'keep.txt'), 'utf8'), 'untouched');
  assert.equal(existsSync(join(parked, 'source.txt')), true);
  assert.ok(outcome.results[0].message);
});

test('a junction at the legacy managed parent keeps its registered copy and destination intact', async t => {
  const f = fixture(t), path = f.slot(1, true);
  const parent = join(f.projectRoot, '.worktrees'), sentinel = join(f.directory, 'parent-sentinel');
  renameSync(parent, sentinel);
  symlinkSync(sentinel, parent, process.platform === 'win32' ? 'junction' : 'dir');
  const original = readFileSync(join(path, 'source.txt'), 'utf8');
  const outcome = await reclaimWorkingCopies({ ...f, paths: [path] });
  assert.equal(outcome.removed, 0);
  assert.equal(outcome.results[0].reason, 'link');
  assert.equal(readFileSync(join(path, 'source.txt'), 'utf8'), original);
});

test('off-thread allocation measurement excludes shared hardlinks and link destinations', async t => {
  const f = fixture(t);
  const first = join(f.directory, 'first-資料'), second = join(f.directory, 'second'), outside = join(f.directory, 'outside');
  for (const path of [first, second, outside]) mkdirSync(path);
  writeFileSync(join(first, 'private'), Buffer.alloc(65536));
  writeFileSync(join(outside, 'shared'), Buffer.alloc(1024 * 1024));
  linkSync(join(outside, 'shared'), join(first, 'shared'));
  linkSync(join(outside, 'shared'), join(second, 'shared'));
  symlinkSync(outside, join(first, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  const rows = await runScanTaskInWorker('working-copy-space', { paths: [first, second] });
  assert.equal(rows[0].error, null, JSON.stringify(rows));
  assert.equal(rows[1].error, null);
  assert.equal(rows[0].logicalBytes, 65536 + 1024 * 1024);
  assert.equal(rows[1].logicalBytes, 1024 * 1024);
  assert.equal(rows[0].reclaimableBytes, 65536);
  assert.equal(rows[1].reclaimableBytes, 0);
});

test('removed copies remain absent without demand and provision again for a concrete run', async t => {
  const f = fixture(t), path = f.slot();
  const removed = await reclaimWorkingCopies({ ...f, paths: [path] });
  assert.equal(removed.removed, 1, JSON.stringify(removed));
  // Idle reconciliation must not release an intentionally absent slot back to
  // available or open an ownerless/full-pool alarm that leads to auto-repair.
  for (let pass = 0; pass < 2; pass++) {
    const reconciled = await reconcileSlotOwnershipInvariant({ db: f.db, projectRootsBySlug: { fixture: f.projectRoot } });
    assert.equal(reconciled.repaired.length, 0);
    assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool').get().state, 'reclaimed');
    assert.equal(f.db.prepare("SELECT COUNT(*) AS count FROM worktree_slot_ownership_escalations WHERE status <> 'resolved'").get().count, 0);
  }
  const provision = { ...f, runGit: gitResult, verifyNative: () => ({ ok: true }) };
  assert.equal(provisionDependencyPool(provision).provisioned, 0);
  assert.equal(existsSync(path), false);
  f.db.prepare("INSERT INTO prompts (id,project,status,metadata) VALUES (2,'fixture','pending','{}')").run();
  assert.equal(provisionDependencyPool({ ...provision, queueRowId: 2 }).provisioned, 1);
  assert.equal(existsSync(join(path, 'node_modules', 'pkg')), true);
});

test('legacy in-project copies appear in inventory and can be reclaimed', async t => {
  const f = fixture(t), path = f.slot(1, true);
  const preview = await inspectWorkingCopies(f);
  assert.equal(preview.copies[0].legacy, true);
  assert.equal(preview.readyToRemove, 1);
  assert.equal((await reclaimWorkingCopies({ ...f, paths: [path] })).removed, 1);
  f.db.prepare("INSERT INTO prompts (id,project,status,metadata) VALUES (2,'fixture','pending','{}')").run();
  provisionDependencyPool({ ...f, runGit: gitResult, queueRowId: 2, verifyNative: () => ({ ok: true }) });
  const nextPath = f.db.prepare('SELECT worktree_path FROM worktree_dependency_pool').get().worktree_path;
  assert.notEqual(nextPath, path);
  assert.equal(existsSync(join(nextPath, 'node_modules', 'pkg')), true);
  assert.equal(existsSync(path), false);
});

test('Windows file lock leaves the copy visible with a reason', { skip: process.platform !== 'win32' }, async t => {
  const f = fixture(t), path = f.slot();
  const original = readFileSync(join(path, 'source.txt'), 'utf8');
  // FILE_SHARE_READ only: the lock specifically refuses rename/deletion.
  const script = "$f=[IO.File]::Open($env:ORBIT_LOCK_FILE,'Open','Read','Read');[Console]::WriteLine('locked');[Console]::In.ReadLine();$f.Dispose()";
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    env: { ...process.env, ORBIT_LOCK_FILE: join(path, 'source.txt') }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = new Promise(done => child.once('exit', done));
  let released = false;
  const unlock = async () => { if (!released) { released = true; child.stdin.end('\n'); } await exited; };
  t.after(unlock);
  await new Promise((done, reject) => {
    child.stdout.once('data', done); child.once('error', reject);
    child.once('exit', () => reject(new Error('lock helper exited before locking')));
  });
  const outcome = await reclaimWorkingCopies({ ...f, paths: [path] });
  assert.equal(outcome.removed, 0, JSON.stringify(outcome));
  assert.ok(outcome.results[0].message);
  const preview = await inspectWorkingCopies(f);
  assert.equal(preview.copies.length, 1);
  assert.ok(preview.copies[0].lastError);
  assert.equal(readFileSync(join(path, 'source.txt'), 'utf8'), original);
  await unlock();
});

test('space routes require confirmation and preserve per-copy outcomes', async () => {
  const routes = new Map();
  const app = { get: (path, ...handlers) => routes.set(`GET ${path}`, handlers.at(-1)),
    post: (path, ...handlers) => routes.set(`POST ${path}`, handlers.at(-1)) };
  let calls = 0;
  mountWorkingCopySpaceRoutes({ app, express: { json: () => () => {} }, requireLocalhost() {},
    config: { projects: { fixture: { path: '/fixture' } } }, getDb: () => null,
    reclaim: async () => { calls++; return { removed: 0, kept: 1, results: [{ message: 'Locked.' }] }; } });
  const response = () => ({ code: 200, status(code) { this.code = code; return this; }, json(data) { this.data = data; return this; } });
  const handler = routes.get('POST /api/working-copies/:slug/remove');
  let res = response();
  await handler({ params: { slug: 'fixture' }, body: { paths: ['/copy'] } }, res);
  assert.equal(res.code, 400); assert.equal(calls, 0);
  res = response();
  await handler({ params: { slug: 'fixture' }, body: { confirm: true, paths: ['/copy'] } }, res);
  assert.equal(res.data.results[0].message, 'Locked.'); assert.equal(calls, 1);
});

// Compare the replacement against the exact implementation this prompt replaces,
// rather than a second hand-maintained interpretation of its eligibility rules.
async function baselineInspection() {
  const result = spawnSync('git', ['show', 'c303bc1bc:src/working-copy-space.js'], {
    encoding: 'utf8', windowsHide: true, timeout: DEFAULT_SYNC_SUBPROCESS_TIMEOUT_MS,
  });
  assert.equal(result.status, 0, result.stderr);
  const source = result.stdout.replace(/from '(\.\/[^']+)'/g,
    (_, specifier) => `from '${new URL(`../src/${specifier.slice(2)}`, import.meta.url).href}'`);
  return (await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)).inspectWorkingCopies;
}

test('async inspection matches original verdicts for aliases, junctions, nested and missing paths', async t => {
  const f = fixture(t), first = f.slot(), busy = f.slot(2), linked = f.slot(3), missing = f.slot(4), nested = f.slot(5);
  const alias = join(f.directory, 'alias');
  symlinkSync(f.registration.root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  f.db.prepare('UPDATE worktree_dependency_pool SET worktree_path = ? WHERE slot_id = 1')
    .run(join(alias, 'dependency-pool', 'slot-1'));
  f.db.prepare("UPDATE worktree_dependency_pool SET state = 'owned', owner_queue_row_id = 7 WHERE slot_id = 2").run();
  renameSync(linked, `${linked}-parked`);
  symlinkSync(`${linked}-parked`, linked, process.platform === 'win32' ? 'junction' : 'dir');
  renameSync(missing, `${missing}-parked`);
  const trees = gitResult(f.projectRoot, ['worktree', 'list', '--porcelain']).stdout;
  const runGit = async (cwd, args, options) => args[0] === 'worktree' && args[1] === 'list'
    ? { ok: true, stdout: `${trees}\n\nworktree ${nested.replaceAll('\\', '/')}/nested\nHEAD ${f.baselineCommit}\ndetached\n` }
    : gitResult(cwd, args, options);
  const inspectBefore = await baselineInspection();
  const before = await inspectBefore({ ...f, runGit });
  let syncCalls = 0;
  const original = fs.realpathSync.native;
  fs.realpathSync.native = (...args) => { syncCalls++; return original(...args); };
  syncBuiltinESMExports();
  let after;
  try { after = await inspectWorkingCopies({ ...f, runGit }); }
  finally { fs.realpathSync.native = original; syncBuiltinESMExports(); }
  // #8362 deliberately changes one verdict: an idle slot whose folder is gone
  // is absent capacity, not an unreadable copy. Every other verdict must still
  // match the original implementation exactly.
  const withoutMissing = inventory => ({ ...inventory, copies: inventory.copies.filter(copy => copy.slotId !== 4) });
  assert.deepEqual(withoutMissing(after), withoutMissing(before));
  assert.equal(before.copies.find(copy => copy.slotId === 4)?.reason, 'unreadable');
  assert.equal(syncCalls, 0, 'all inspection dependencies must use async physical identity');
  assert.deepEqual(Object.fromEntries(after.copies.map(copy => [copy.slotId, copy.reason])),
    { 1: 'unregistered', 2: 'in-use', 3: 'link', 4: 'absent', 5: 'nested' });
  assert.equal(existsSync(busy), true);
});

test('pass cache resolves each distinct path once, including missing ancestors and errors', async t => {
  const f = fixture(t);
  const alias = join(f.directory, 'project-alias');
  symlinkSync(f.projectRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const calls = new Map();
  const identity = createPhysicalPathCache({ realpath: async path => {
    calls.set(path, (calls.get(path) || 0) + 1);
    return fs.promises.realpath(path);
  } });
  const paths = [f.projectRoot, alias, join(alias, 'missing', 'child'), join(alias, 'missing', 'other')];
  for (const path of paths) {
    const expected = physicalPathKey(path);
    assert.deepEqual(await Promise.all([identity.key(path), identity.key(path)]), [expected, expected]);
  }
  assert.equal(await identity.key(paths[0]), await identity.key(paths[1]));
  assert.equal([...calls.values()].every(count => count === 1), true);
  if (process.platform === 'win32') {
    const secondAlias = join(f.directory, 'second-alias');
    symlinkSync(f.projectRoot, secondAlias, 'junction');
    const driveAlias = createPhysicalPathCache();
    assert.equal(await driveAlias.key(secondAlias), physicalPathKey(f.projectRoot));
    assert.equal(await driveAlias.key(secondAlias), await driveAlias.key(alias));
  }
  const refused = createPhysicalPathCache({ realpath: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } });
  assert.equal(await refused.key(alias), null);
});

test('100-copy inspection resolves each path once per pass and keeps holds below 50 ms', async t => {
  const f = fixture(t), paths = [];
  for (let slotId = 1; slotId <= 100; slotId++) {
    const path = join(f.registration.root, 'dependency-pool', `slot-${slotId}`);
    mkdirSync(path, { recursive: true }); paths.push(path);
    f.db.prepare(`INSERT INTO worktree_dependency_pool (slug,slot_id,worktree_path,state,created_at,updated_at)
      VALUES ('fixture',?,?,'available','fixture','fixture')`).run(slotId, path);
  }
  const calls = new Map();
  const options = { ...f, configuredBranch: 'master', realpath: async path => {
    calls.set(path, (calls.get(path) || 0) + 1); return fs.promises.realpath(path);
  }, runGit: async (cwd, args) => ({ ok: true, stdout: args[0] === 'worktree'
    ? paths.map(path => `worktree ${path.replaceAll('\\', '/')}\nHEAD ${f.baselineCommit}\ndetached\n`).join('\n') : '' }) };
  let running = true, longest = 0, previous = performance.now();
  const tick = () => { const now = performance.now(); longest = Math.max(longest, now - previous); previous = now; if (running) setImmediate(tick); };
  setImmediate(tick);
  let snapshot;
  const started = performance.now();
  try { snapshot = await inspectWorkingCopies(options); await yieldToLoop(); }
  finally { running = false; }
  assert.equal(snapshot.copies.length, 100);
  assert.equal(snapshot.readyToRemove, 100);
  assert.equal([...calls.values()].every(count => count === 1), true);
  assert.ok(longest < 50, `longest main-thread hold: ${longest.toFixed(2)} ms`);
  t.diagnostic(`100 copies: ${calls.size} distinct realpaths; ${(performance.now() - started).toFixed(2)} ms total; ${longest.toFixed(2)} ms longest hold`);
  calls.clear();
  await inspectWorkingCopies(options);
  assert.ok(calls.size > 100, 'the next pass must resolve again, never reuse stale identity');
  assert.equal([...calls.values()].every(count => count === 1), true);
});
