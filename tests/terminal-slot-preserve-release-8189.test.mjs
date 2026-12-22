import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { defaultRunGit, dependencyTreeFingerprint, ensureRunLifecycleSchema,
  preserveDirtyRunWorktree, returnDependencyPoolSlot } from '../src/worktree-run-isolation.js';
import { reconcileSlotOwnershipInvariant } from '../src/slot-ownership-reconciler.js';
import { runMechanicalStallHealSweep, runMechanicalStallOperatorAction } from '../src/mechanical-stall-healer.js';
import { enforceExpiredSlotLease } from '../src/slot-state-leases.js';
import { PROCESS_IDENTITY_RESULTS as ID } from '../src/process-identity-authority.js';

function git(cwd, args, options) {
  const result = defaultRunGit(cwd, args, options);
  assert.equal(result.ok, true, result.stderr || result.stdout);
  return result.stdout;
}
const runGit = async (cwd, args, options) => defaultRunGit(cwd, args, options);
const clearProcesses = async () => ({ processes: [], diagnostics: [] });
const clearServices = async () => ({ services: [], diagnostics: [] });

function fixture({ dirty = true, archived = false, ownerless = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-preserve-release-8189-'));
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'test@orbit.invalid']);
  git(root, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(root, '.gitignore'), '.orbit/\n.worktrees/\nnode_modules/\n');
  writeFileSync(join(root, 'tracked.txt'), 'baseline\n');
  writeFileSync(join(root, 'deleted.txt'), 'restore deletion\n');
  writeFileSync(join(root, 'CLAUDE.md'), 'canonical scaffold\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'fixture baseline']);
  const baseline = git(root, ['rev-parse', 'HEAD']);
  const worktreePath = join(root, '.worktrees', 'dependency-pool', 'slot-1');
  git(root, ['worktree', 'add', '-b', 'run/q8189', worktreePath, baseline]);
  const ownership = { slug: 'orbit', queueRowId: 8189, slotId: 1,
    runBranch: 'run/q8189', runToken: 'token-8189', baselineCommit: baseline,
    worktreePath, canonicalRef: 'refs/heads/master', promptNumber: '8189' };
  writeFileSync(join(worktreePath, 'CLAUDE.md'), 'generated scaffold\n');
  writeFileSync(join(worktreePath, '.orbit-pool-owner.json'), JSON.stringify({ ...ownership, ownerPid: null }));
  mkdirSync(join(worktreePath, 'node_modules'), { recursive: true });
  writeFileSync(join(worktreePath, 'node_modules', 'fixture.txt'), 'dependencies\n');
  if (dirty) {
    writeFileSync(join(worktreePath, 'tracked.txt'), 'leftover edit\n');
    rmSync(join(worktreePath, 'deleted.txt'));
    writeFileSync(join(worktreePath, 'new file.bin'), Buffer.from([0, 1, 128, 255, 42]));
  }
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT,
    prompt_number TEXT, metadata TEXT, launch_attempt_id TEXT, error TEXT,
    stderr TEXT, terminal_reason TEXT, integrated_commit_hash TEXT);
    CREATE TABLE prompts_archive AS SELECT * FROM prompts WHERE 0;`);
  ensureRunLifecycleSchema(db);
  db.prepare(`INSERT INTO ${archived ? 'prompts_archive' : 'prompts'}
    (id, project, status, prompt_number, metadata) VALUES (8189, 'orbit', 'completed', '8189', '{}')`).run();
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token,
     owner_pid, owner_process_started_at, dependency_fingerprint, created_at, updated_at)
    VALUES ('orbit', 1, ?, 'cleanup-pending', ?, ?, NULL, NULL, ?, 'old', 'old')`)
    .run(worktreePath, ownerless ? null : 8189, ownerless ? null : ownership.runToken, dependencyTreeFingerprint(worktreePath));
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES (8189, 'orbit', 'cleanup-pending', ?, NULL, NULL, 'old', 'old')`).run(JSON.stringify(ownership));
  const options = { db, runGit, projectRootsBySlug: { orbit: root },
    canonicalRefsBySlug: { orbit: 'refs/heads/master' },
    verifyOwner: async () => ID.DEAD, detectWorktreeProcesses: clearProcesses,
    detectPersistentServices: clearServices };
  return { db, root, worktreePath, baseline, ownership, options,
    slot: () => db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = 1').get(),
    close() { db.close(); rmSync(root, { recursive: true, force: true }); } };
}

function recovery(f) {
  const refs = git(f.root, ['for-each-ref', '--format=%(refname)', 'refs/orbit/recovery/q8189/']).split('\n').filter(Boolean);
  assert.equal(refs.length, 1);
  const dir = join(f.root, '.orbit', 'recovery', 'q8189-token-8189');
  const manifestPath = join(dir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.recoveryRef, refs[0]);
  assert.ok(existsSync(manifest.patchPath));
  assert.ok(manifest.patchBytes > 0);
  assert.deepEqual(manifest.changedPaths, ['deleted.txt', 'new file.bin', 'tracked.txt']);
  assert.equal(git(f.root, ['rev-parse', refs[0]]), manifest.recoveryCommit);
  return manifest;
}

async function release(f, mode, overrides = {}) {
  if (mode === 'reconciler') return reconcileSlotOwnershipInvariant({ ...f.options, graceMs: 0, ...overrides });
  if (mode === 'return') return returnDependencyPoolSlot({ db: f.db, projectRoot: f.root,
    queueRowId: 8189, baselineCommit: f.baseline, runGit,
    verifyOwner: async () => ID.DEAD, detectPersistentServices: clearServices, detectWorktreeProcesses: clearProcesses, ...overrides });
  return runMechanicalStallOperatorAction({ ...f.options, ...overrides,
    operatorAction: { type: 'terminal-pool-slot', project: 'orbit', queueRowId: 8189, resourceId: 1,
      confirmedEntity: 'RELEASE orbit/slot-1 q8189' } });
}

for (const mode of ['operator', 'reconciler', 'return']) {
  test(`terminal dirty ${mode} release preserves a durable recovery then restores every file from baseline`, async () => {
    const f = fixture();
    try {
      const result = await release(f, mode);
      assert.equal(f.slot().state, mode === 'return' ? 'reclaimed' : 'available', JSON.stringify(result));
      assert.equal(f.slot().owner_queue_row_id, null);
      assert.equal(f.db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = 8189').get().state, 'cleaned');
      const saved = recovery(f);
      const lifecycle = f.db.prepare('SELECT ownership_json FROM worktree_run_lifecycle WHERE queue_row_id = 8189').get();
      assert.equal(JSON.parse(lifecycle.ownership_json).recovery.recoveryRef, saved.recoveryRef);
      assert.ok(f.db.prepare("SELECT detail FROM worktree_isolation_telemetry WHERE event_type = 'cleanup-success' AND detail LIKE '%refs/orbit/recovery/%'").get().detail.includes(saved.recoveryRef));
      assert.equal(existsSync(join(f.worktreePath, 'new file.bin')), false, 'only cleanup after preservation removes leftover bytes');
      if (mode === 'return') assert.equal(existsSync(f.worktreePath), false, 'release reclaims the copy after durable recovery');
      else assert.equal(readFileSync(join(f.worktreePath, 'tracked.txt'), 'utf8'), 'baseline\n');
      const restored = join(f.root, '.worktrees', 'restored');
      git(f.root, ['worktree', 'add', '--detach', restored, f.baseline]);
      git(restored, ['apply', '--check', saved.patchPath]);
      git(restored, ['apply', '--index', saved.patchPath]);
      assert.equal(readFileSync(join(restored, 'tracked.txt'), 'utf8'), 'leftover edit\n');
      assert.deepEqual(readFileSync(join(restored, 'new file.bin')), Buffer.from([0, 1, 128, 255, 42]));
      assert.equal(existsSync(join(restored, 'deleted.txt')), false);
      assert.equal(readFileSync(join(restored, 'CLAUDE.md'), 'utf8'), 'canonical scaffold\n');
    } finally { f.close(); }
  });

  test(`${mode} preservation failure keeps the exact dirty block and original files`, async () => {
    const f = fixture();
    try {
      const failure = async (cwd, args, options) => args[0] === 'update-ref'
        ? { ok: false, status: 1, stdout: '', stderr: 'injected ref failure' } : runGit(cwd, args, options);
      await release(f, mode, { runGit: failure });
      assert.equal(f.slot().state, 'blocked');
      assert.equal(f.slot().owner_queue_row_id, 8189);
      assert.match(f.slot().last_error, /^BLOCKED: Dependency pool slot 1 retained after terminal q8189 because 3 uncommitted agent paths would be destroyed by reuse:/);
      assert.equal(readFileSync(join(f.worktreePath, 'tracked.txt'), 'utf8'), 'leftover edit\n');
      assert.ok(existsSync(join(f.worktreePath, 'new file.bin')));
      assert.equal(git(f.root, ['for-each-ref', '--format=%(refname)', 'refs/orbit/recovery/']), '');
    } finally { f.close(); }
  });
}

for (const mode of ['operator', 'auto', 'reconciler']) {
  test(`archived terminal owner is eligible for ${mode} release`, async () => {
    const f = fixture({ archived: true });
    try {
      const result = mode === 'auto' ? await runMechanicalStallHealSweep(f.options) : await release(f, mode);
      assert.equal(f.slot().state, 'available', JSON.stringify(result));
      recovery(f);
      assert.equal(f.db.prepare('SELECT count(*) AS n FROM prompts').get().n, 0, 'release never restores an archived prompt to the hot table');
    } finally { f.close(); }
  });
}

test('zero-path preservation is a no-op with stale local master, integrated remote HEAD and a prior overlay ref', async () => {
  const f = fixture({ dirty: false });
  try {
    writeFileSync(join(f.worktreePath, 'finished.txt'), 'committed work\n');
    git(f.worktreePath, ['add', 'finished.txt']);
    git(f.worktreePath, ['commit', '-m', 'completed work']);
    const runTip = git(f.worktreePath, ['rev-parse', 'HEAD']);
    git(f.root, ['update-ref', 'refs/remotes/origin/master', runTip]);
    const priorRef = 'refs/orbit/recovery/q8189/token-8189';
    git(f.root, ['update-ref', priorRef, f.baseline]);
    const commands = [];
    const spy = async (cwd, args, options) => { commands.push(args); return runGit(cwd, args, options); };
    const saved = await preserveDirtyRunWorktree({ db: f.db, projectRoot: f.root,
      queueRowId: 8189, ownership: f.ownership, runGit: spy });
    assert.deepEqual(saved, { ok: true, preserved: false, clean: true, changedPaths: [] });
    const result = await release(f, 'operator', { runGit: spy });
    assert.equal(f.slot().state, 'available', JSON.stringify(result));
    assert.equal(commands.some(args => args[0] === 'update-ref'), false);
    assert.equal(git(f.root, ['rev-parse', priorRef]), f.baseline);
    assert.equal(git(f.root, ['rev-parse', 'run/q8189']), runTip);
  } finally { f.close(); }
});

for (const identity of [ID.LIVE_SAME_PROCESS, ID.UNKNOWN]) {
  test(`terminal ${identity} owner stays untouched`, async () => {
    const f = fixture();
    try {
      f.db.exec("UPDATE worktree_run_lifecycle SET owner_pid = 424242, owner_process_started_at = 'fixture-identity'");
      const before = f.slot();
      await release(f, 'operator', { verifyOwner: async () => identity });
      assert.deepEqual(f.slot(), before);
      await release(f, 'reconciler', { verifyOwner: async () => identity });
      assert.deepEqual(f.slot(), before);
      assert.ok(existsSync(join(f.worktreePath, 'new file.bin')));
      assert.equal(git(f.root, ['for-each-ref', '--format=%(refname)', 'refs/orbit/recovery/']), '');
    } finally { f.close(); }
  });
}

test('a manifest write failure after the ref and patch exist still blocks destructive reuse', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.root, '.orbit', 'recovery', 'q8189-token-8189', 'manifest.json'), { recursive: true });
    const result = await release(f, 'operator');
    assert.equal(f.slot().state, 'blocked', JSON.stringify(result));
    assert.equal(result.alarms[0].preservationReason, 'recovery-artifact-write-failed');
    assert.ok(existsSync(join(f.worktreePath, 'new file.bin')));
    assert.equal(readFileSync(join(f.worktreePath, 'tracked.txt'), 'utf8'), 'leftover edit\n');
    assert.ok(existsSync(join(f.root, '.orbit', 'recovery', 'q8189-token-8189', 'recovery.patch')));
  } finally { f.close(); }
});

test('clean unintegrated commits retain their durable branch and separate recovery ref without replacing an overlay', async () => {
  const f = fixture({ dirty: false });
  try {
    writeFileSync(join(f.worktreePath, 'finished.txt'), 'unintegrated committed work\n');
    git(f.worktreePath, ['add', 'finished.txt']);
    git(f.worktreePath, ['commit', '-m', 'unintegrated work']);
    const runTip = git(f.worktreePath, ['rev-parse', 'HEAD']);
    const overlayRef = 'refs/orbit/recovery/q8189/token-8189';
    git(f.root, ['update-ref', overlayRef, f.baseline]);
    const result = await release(f, 'operator');
    assert.equal(f.slot().state, 'available', JSON.stringify(result));
    assert.equal(git(f.root, ['rev-parse', overlayRef]), f.baseline);
    assert.equal(git(f.root, ['rev-parse', `${overlayRef}-committed`]), runTip);
    assert.equal(git(f.root, ['rev-parse', 'run/q8189']), runTip);
  } finally { f.close(); }
});

test('rooted service and unintegrated dirty run branches remain protected', async () => {
  const f = fixture();
  try {
    await release(f, 'operator', { detectPersistentServices: async () => ({ services: [{ pid: 42 }], diagnostics: [] }) });
    assert.equal(f.slot().state, 'cleanup-pending');
    writeFileSync(join(f.worktreePath, 'commit-only.txt'), 'unintegrated\n');
    git(f.worktreePath, ['add', 'commit-only.txt']);
    git(f.worktreePath, ['commit', '-m', 'unintegrated work']);
    await release(f, 'operator');
    await release(f, 'reconciler');
    assert.notEqual(f.slot().state, 'available');
    assert.ok(existsSync(join(f.worktreePath, 'new file.bin')));
    assert.equal(git(f.root, ['for-each-ref', '--format=%(refname)', 'refs/orbit/recovery/']), '');
  } finally { f.close(); }
});

test('a nonterminal queue owner retains the original dirty fence even after process death', async () => {
  const f = fixture();
  try {
    f.db.exec("UPDATE prompts SET status = 'running' WHERE id = 8189");
    await release(f, 'operator');
    assert.equal(f.slot().state, 'cleanup-pending');
    await release(f, 'return');
    assert.equal(f.slot().state, 'blocked');
    assert.ok(existsSync(join(f.worktreePath, 'new file.bin')));
    assert.equal(git(f.root, ['for-each-ref', '--format=%(refname)', 'refs/orbit/recovery/']), '');
  } finally { f.close(); }
});

for (const fail of [false, true]) {
  test(`ownerless integrated cleanup-pending slot ${fail ? 'retains files on preservation failure' : 'preserves then releases through the existing lease path'}`, async () => {
    const f = fixture({ ownerless: true, archived: true });
    try {
      const failure = async (cwd, args, options) => args[0] === 'update-ref'
        ? { ok: false, status: 1, stdout: '', stderr: 'injected ref failure' } : runGit(cwd, args, options);
      const result = await enforceExpiredSlotLease(f.db, f.slot(), { force: true,
        allowUnleasedOwnerless: true, projectRoot: f.root, runGit: fail ? failure : runGit,
        verifyOwner: async () => ID.DEAD, detectWorktreeProcesses: clearProcesses, detectPersistentServices: clearServices });
      assert.equal(result.released, !fail, JSON.stringify(result));
      assert.equal(f.slot().state, fail ? 'cleanup-pending' : 'available');
      if (fail) assert.ok(existsSync(join(f.worktreePath, 'new file.bin')));
      else {
        const refs = git(f.root, ['for-each-ref', '--format=%(refname)', 'refs/salvage/']).split('\n').filter(Boolean);
        assert.equal(refs.length, 1, 'ownerless release uses the shared salvage authority');
        assert.equal(git(f.root, ['show', `${refs[0]}:tracked.txt`]), 'leftover edit');
        assert.equal(git(f.root, ['cat-file', '-s', `${refs[0]}:new file.bin`]), '5');
      }
    } finally { f.close(); }
  });
}
