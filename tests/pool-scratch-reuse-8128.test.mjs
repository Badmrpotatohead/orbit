import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import { EventEmitter } from 'node:events';
import { seedGit, spawnGit } from './helpers/git.mjs';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { POOL_OWNER_MARKER } from '../src/pool-owner-file-contract.js';
import { cleanupPoolScratchAsync, cleanupPoolScratchSync, scanPoolScratchSync } from '../src/pool-scratch-cleanup.js';
import { resetPoolSlotSourceAsync, ensureRunLifecycleSchema } from '../src/worktree-run-isolation.js';
import { runScanTaskInWorker, resetScanExecutorForTests, configureScanExecutorWorkerFactoryForTests } from '../src/scan-executor.js';
import { removeRunOrPoolTreeAsync, RUN_OR_POOL_TREE_REMOVE_RESULT_MARKER } from '../src/worktree-delete-containment.js';
import { ORBIT_SCRATCH_CONTRACT } from '../src/scratch-conventions.js';

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
function runGitSync(cwd, args, options = {}) {
  const result = spawnGit(cwd, args, { extraEnv: options.env || {}, spawnOpts: { input: options.input } });
  return { ok: result.status === 0, status: result.status, stdout: options.trimOutput === false ? result.stdout : result.stdout.trim(), stderr: result.stderr };
}
const runGit = async (...args) => runGitSync(...args);
function fixture(t) {
  const root = mkdtempSync(join(scratch, 'scratch-reuse-8128-'));
  seedGit(root, ['init', '-b', 'master']);
  seedGit(root, ['config', 'user.name', 'Orbit Test']);
  seedGit(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(root, '.gitignore'), '.orbit/\nnode_modules/\n.memdb/\n.memtrace/\n.worktrees/\n');
  writeFileSync(join(root, 'seed.txt'), 'seed\n');
  seedGit(root, ['add', '.']);
  seedGit(root, ['commit', '-m', 'seed']);
  const baseline = seedGit(root, ['rev-parse', 'HEAD']);
  const slot = join(root, '.worktrees', 'dependency-pool', 'slot-1');
  seedGit(root, ['worktree', 'add', '--detach', slot, baseline]);
  writeFileSync(join(slot, POOL_OWNER_MARKER), JSON.stringify({ queueRowId: 1, slotId: 1, ownerPid: process.pid }));
  const tmp = join(slot, '.orbit', 'tmp');
  mkdirSync(tmp, { recursive: true });
  writeFileSync(join(tmp, 'ignored.txt'), 'disposable\n');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, status TEXT, metadata TEXT, owner_pid INTEGER)');
  db.prepare('INSERT INTO prompts (id, status, metadata) VALUES (?, ?, ?)').run(1, 'completed', '{}');
  db.prepare('INSERT INTO prompts (id, status, metadata) VALUES (?, ?, ?)').run(2, 'running', '{}');
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  const logs = [];
  return { root, slot, tmp, db, baseline, logs,
    options: { db, projectRoot: root, worktreePath: slot, slotId: 1, runGit, log: line => logs.push(line) } };
}
function hashTree(root) {
  const hash = createHash('sha256');
  function walk(path) {
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name);
      hash.update(name);
      if (lstatSync(child).isDirectory()) walk(child);
      else hash.update(readFileSync(child));
    }
  }
  walk(root);
  return hash.digest('hex');
}
function link(target, path) { symlinkSync(target, path, process.platform === 'win32' ? 'junction' : 'dir'); }
const envelope = removed => ({ status: 0, stdout: `${RUN_OR_POOL_TREE_REMOVE_RESULT_MARKER}${JSON.stringify({ ok: true, removed })}\n` });

test('terminal reuse deletes ignored scratch and exactly its stale registrations, preserving other state', async t => {
  const f = fixture(t);
  const nested = join(f.tmp, 'nested');
  const unrelated = join(f.root, 'unrelated-worktree');
  seedGit(f.root, ['worktree', 'add', '--detach', nested, f.baseline]);
  seedGit(f.root, ['worktree', 'lock', '--reason', `pre-push scratch pid=99999999 host=${hostname()}`, nested]);
  seedGit(f.root, ['worktree', 'add', '--detach', unrelated, f.baseline]);
  for (const name of ['.orbit/artifacts', '.memdb', '.memtrace', 'node_modules']) {
    mkdirSync(join(f.slot, name), { recursive: true });
    writeFileSync(join(f.slot, name, 'keep.txt'), `keep ${name}`);
  }
  const park = await resetPoolSlotSourceAsync({ ...f.options, baselineCommit: f.baseline, queueRowId: 2 });
  assert.equal(park, null, 'ignored scratch never enters salvage');
  assert.equal(existsSync(f.tmp), false);
  const trees = seedGit(f.root, ['worktree', 'list', '--porcelain']);
  assert.ok(trees.includes(unrelated.replaceAll('\\', '/')));
  assert.ok(!trees.includes(nested.replaceAll('\\', '/')));
  for (const name of ['.orbit/artifacts', '.memdb', '.memtrace', 'node_modules']) {
    assert.equal(readFileSync(join(f.slot, name, 'keep.txt'), 'utf8'), `keep ${name}`);
  }
  assert.ok(f.logs.some(line => line.includes('registrations=1')));
  assert.ok(f.logs.some(line => /bytes=\d+->0 files=\d+->0 elapsedMs=\d+/.test(line)));
});

test('archived terminal previous owners permit the same preserving scratch cleanup', async t => {
  const f = fixture(t);
  f.db.exec('CREATE TABLE prompts_archive AS SELECT * FROM prompts WHERE id = 1; DELETE FROM prompts WHERE id = 1;');
  await resetPoolSlotSourceAsync({ ...f.options, baselineCommit: f.baseline, queueRowId: 1 });
  assert.equal(existsSync(f.tmp), false);
  assert.equal(f.db.prepare('SELECT status FROM prompts_archive WHERE id = 1').get().status, 'completed');
  assert.equal(f.db.prepare('SELECT status FROM prompts WHERE id = 1').get(), undefined);
});

test('reuse detaches deeply nested dependency and sentinel junctions without changing target fingerprints', async t => {
  const f = fixture(t);
  const deps = join(f.root, 'node_modules'), sentinel = join(f.root, 'sentinel');
  for (const path of [deps, sentinel]) {
    mkdirSync(join(path, 'deep'), { recursive: true });
    writeFileSync(join(path, 'deep', 'keep.bin'), Buffer.from([0, 1, 2, 255]));
  }
  const before = [hashTree(deps), hashTree(sentinel)];
  link(deps, join(f.slot, 'node_modules'));
  const runTip = seedGit(f.slot, ['rev-parse', 'HEAD']);
  mkdirSync(join(f.tmp, 'deep', 'deeper'), { recursive: true });
  link(deps, join(f.tmp, 'deep', 'deeper', 'node_modules'));
  link(sentinel, join(f.tmp, 'deep', 'sentinel'));
  await cleanupPoolScratchAsync(f.options);
  assert.equal(existsSync(f.tmp), false);
  assert.deepEqual([hashTree(deps), hashTree(sentinel)], before);
  assert.equal(lstatSync(join(f.slot, 'node_modules')).isSymbolicLink(), true);
  assert.equal(seedGit(f.slot, ['rev-parse', 'HEAD']), runTip);
});

test('a missing owner marker skips scratch deletion and lets slot reset succeed', async t => {
  const f = fixture(t);
  rmSync(join(f.slot, POOL_OWNER_MARKER));
  ensureRunLifecycleSchema(f.db);
  f.db.prepare(`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state, created_at, updated_at)
    VALUES ('test', 1, ?, 'available', 'fixture', 'fixture')`).run(f.slot);

  await resetPoolSlotSourceAsync({ ...f.options, baselineCommit: f.baseline });

  assert.equal(readFileSync(join(f.tmp, 'ignored.txt'), 'utf8'), 'disposable\n');
  assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 1').get().state, 'available');
  assert.equal(f.logs.filter(line => line.includes('[pool-scratch] skipped slot=1')).length, 1);
});

test('scratch reuse deletes untracked and ignored entries but preserves tracked paths', async t => {
  const f = fixture(t);
  const relative = '.orbit/tmp/alpha-ink-tokens-7184.mjs';
  const tracked = join(f.tmp, 'alpha-ink-tokens-7184.mjs');
  mkdirSync(join(f.root, '.orbit', 'tmp'), { recursive: true });
  writeFileSync(join(f.root, relative), 'checked-in scratch\n');
  seedGit(f.root, ['add', '-f', relative]);
  seedGit(f.root, ['commit', '-m', 'track scratch fixture']);
  seedGit(f.slot, ['reset', '--hard', seedGit(f.root, ['rev-parse', 'HEAD'])]);

  await cleanupPoolScratchAsync(f.options);

  assert.equal(readFileSync(tracked, 'utf8').replaceAll('\r\n', '\n'), 'checked-in scratch\n');
  assert.equal(existsSync(join(f.tmp, 'ignored.txt')), false);
  assert.ok(f.logs.some(line => line.includes('trackedPaths=1')));
});

for (const name of ['.orbit/tmp', '.orbit']) {
  test(`reuse detaches ${name} itself when linked, retaining every external target byte`, async t => {
    const f = fixture(t), target = join(f.root, 'external');
    mkdirSync(join(target, 'tmp'), { recursive: true });
    mkdirSync(join(target, 'artifacts'), { recursive: true });
    writeFileSync(join(target, 'tmp', 'keep.txt'), 'external scratch is not ours');
    writeFileSync(join(target, 'artifacts', 'keep.txt'), 'durable artifact');
    const before = hashTree(target), path = join(f.slot, name);
    rmSync(path, { recursive: true, force: true });
    link(target, path);
    await cleanupPoolScratchAsync(f.options);
    assert.equal(existsSync(path), false);
    assert.equal(hashTree(target), before);
  });
}

// #8482: a running or finalizing owner is refused earlier, by the running-row
// hold, before the scan; the refusal (not its wording) is what this pins.
test('a missing or nonterminal previous owner prevents scratch deletion before reset', async t => {
  const f = fixture(t);
  for (const status of ['running', 'finalizing', 'finalizing_blocked']) {
    f.db.prepare('UPDATE prompts SET status = ? WHERE id = 1').run(status);
    await assert.rejects(resetPoolSlotSourceAsync({ ...f.options, baselineCommit: f.baseline }), /no confirmed finished attempt|cannot be matched|still reads (running|finalizing)/);
    assert.equal(readFileSync(join(f.tmp, 'ignored.txt'), 'utf8'), 'disposable\n');
  }
  f.db.prepare('DELETE FROM prompts WHERE id = 1').run();
  await assert.rejects(cleanupPoolScratchAsync(f.options), /no confirmed finished attempt|cannot be matched|still reads (running|finalizing)/);
});

test('only a live registered session of this repository refuses cleanup', async t => {
  const f = fixture(t), nested = join(f.tmp, 'session');
  seedGit(f.root, ['worktree', 'add', '-b', 'session/live', nested, f.baseline]);
  const marker = join(nested, '.orbit-session-owner.json');
  writeFileSync(marker, JSON.stringify({ ownerPid: process.pid, kind: 'test', sessionId: 'live' }));
  await assert.rejects(cleanupPoolScratchAsync(f.options), /live session worktree/);
  writeFileSync(marker, JSON.stringify({ ownerPid: 99999999, kind: 'test', sessionId: 'live' }));
  await assert.rejects(cleanupPoolScratchAsync({ ...f.options, isSessionClaimed: () => true }), /live session worktree/);
  assert.equal(readFileSync(join(f.tmp, 'ignored.txt'), 'utf8'), 'disposable\n');
  seedGit(f.root, ['worktree', 'lock', '--reason', 'finished scratch helper', nested]);
  await cleanupPoolScratchAsync(f.options);
  assert.equal(existsSync(f.tmp), false);
  assert.ok(!seedGit(f.root, ['worktree', 'list', '--porcelain']).includes(nested.replaceAll('\\', '/')));
});

for (const kind of ['ownerless session', 'terminal nested owner', 'unknown marker', 'malformed marker']) {
  test(`scratch containing ${kind} is disposable`, async t => {
    const f = fixture(t), nested = join(f.tmp, 'nested');
    seedGit(f.root, ['worktree', 'add', '-b', kind === 'ownerless session' ? 'session/ownerless' : 'fixture', nested, f.baseline]);
    if (kind !== 'ownerless session') writeFileSync(join(nested, '.orbit-run-owner.json'),
      kind === 'malformed marker' ? '{' : JSON.stringify({ queueRowId: kind === 'terminal nested owner' ? 1 : 987654, ownerPid: 99999999 }));
    await cleanupPoolScratchAsync(f.options);
    assert.equal(existsSync(f.tmp), false);
    assert.ok(!seedGit(f.root, ['worktree', 'list', '--porcelain']).includes(nested.replaceAll('\\', '/')));
  });
}

test('terminal previous queue owner with a live pid cannot authorize disposal', async t => {
  const f = fixture(t);
  f.db.prepare('UPDATE prompts SET owner_pid = ? WHERE id = 1').run(process.pid);
  await assert.rejects(cleanupPoolScratchAsync(f.options), /agent is still running or its exit cannot be verified/);
  assert.equal(existsSync(f.tmp), true);
});

test('a foreign repository and its registered session are disposable scratch', async t => {
  const f = fixture(t), foreign = join(f.tmp, 'other-repo');
  mkdirSync(foreign);
  seedGit(foreign, ['init', '-b', 'master']);
  seedGit(foreign, ['config', 'user.name', 'Test']);
  seedGit(foreign, ['config', 'user.email', 'test@example.invalid']);
  writeFileSync(join(foreign, 'work.txt'), 'material foreign work');
  seedGit(foreign, ['add', '.']);
  seedGit(foreign, ['commit', '-m', 'seed']);
  const session = join(f.tmp, 'other-session');
  seedGit(foreign, ['worktree', 'add', '-b', 'session/live', session]);
  writeFileSync(join(session, '.orbit-session-owner.json'), JSON.stringify({ ownerPid: process.pid }));
  await cleanupPoolScratchAsync(f.options);
  assert.equal(existsSync(f.tmp), false);
});

test('dead nested Git locks are disposable and unrelated registrations remain intact', async t => {
  const f = fixture(t), nested = join(f.tmp, 'nested'), unrelated = join(f.root, 'unrelated');
  seedGit(f.root, ['worktree', 'add', '--detach', nested, f.baseline]);
  seedGit(f.root, ['worktree', 'add', '--detach', unrelated, f.baseline]);
  const gitDir = seedGit(nested, ['rev-parse', '--absolute-git-dir']);
  writeFileSync(join(gitDir, 'index.lock'), 'busy');
  let changed = false;
  await cleanupPoolScratchAsync({ ...f.options, runTask: async (name, payload) => {
    if (name === 'run-or-pool-tree-remove' && !changed) {
      changed = true;
      seedGit(f.root, ['worktree', 'lock', '--reason', 'unrelated session remains owned', unrelated]);
    }
    return runScanTaskInWorker(name, payload);
  } });
  assert.ok(seedGit(f.root, ['worktree', 'list', '--porcelain']).includes('locked unrelated session remains owned'));
  assert.equal(readFileSync(join(unrelated, 'seed.txt'), 'utf8').trim(), 'seed');
});

test('containment, locked-file helper failures, and partial deletion never advance reset or ready the slot', async t => {
  const f = fixture(t);
  await assert.rejects(removeRunOrPoolTreeAsync(f.root, f.root,
    { recursive: true, force: true, detachReparsePoints: true, allowedRoot: f.slot }, 'pool-slot-scratch-reuse'), /containment refused/);
  for (const helper of [
    () => ({ status: 1, stdout: '', stderr: 'EPERM locked file' }),
    () => envelope(true), // claims success without removing the bytes
  ]) {
    await assert.rejects(cleanupPoolScratchAsync({ ...f.options,
      runTask: (name, payload) => name === 'pool-scratch-inventory' ? runScanTaskInWorker(name, payload) : helper() }), /locked file|deletion incomplete/);
    assert.equal(existsSync(f.tmp), true);
  }
  ensureRunLifecycleSchema(f.db);
  f.db.prepare(`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state, created_at, updated_at)
    VALUES ('test', 1, ?, 'owned', 'fixture', 'fixture')`).run(f.slot);
  f.db.prepare('UPDATE prompts SET status = ? WHERE id = 1').run('running');
  await assert.rejects(resetPoolSlotSourceAsync({ ...f.options, baselineCommit: f.baseline }), /no confirmed finished attempt|cannot be matched|still reads (running|finalizing)/);
  const row = f.db.prepare('SELECT state, last_error FROM worktree_dependency_pool WHERE slot_id = 1').get();
  assert.equal(row.state, 'unavailable');
  assert.match(row.last_error, /no confirmed finished attempt|cannot be matched|still reads (running|finalizing)/);
});

test('async cleanup yields and waits for the deletion helper before accepting success', async t => {
  const f = fixture(t);
  let release, entered = false, settled = false;
  const barrier = new Promise(resolve => { release = resolve; });
  const cleanup = cleanupPoolScratchAsync({ ...f.options, runTask: async (name, payload) => {
    if (name !== 'run-or-pool-tree-remove') return runScanTaskInWorker(name, payload);
    entered = true;
    await barrier;
    return runScanTaskInWorker(name, payload);
  } }).then(() => { settled = true; });
  while (!entered) await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false);
  assert.equal(existsSync(f.tmp), true);
  release();
  await cleanup;
  assert.equal(existsSync(f.tmp), false);
});

test('a timed-out deletion helper is OS-proven absent before its failure returns', async t => {
  const f = fixture(t), helper = join(f.root, 'hanging-helper.cjs'), pidFile = join(f.root, 'helper-pid');
  writeFileSync(helper, `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
  const result = await runScanTaskInWorker('run-or-pool-tree-remove', {
    execPath: process.execPath, helperPath: helper, helperDirectory: f.root,
    targetPath: f.tmp, projectRoot: f.root, operation: 'timeout-test', timeoutMs: 1,
  }); // Uses the executor's existing minimum timeout; no production budget changes.
  assert.equal(result.error?.code, 'ETIMEDOUT');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
  assert.equal(existsSync(f.tmp), true);
});

test('the existing synchronous pool worker enforces the same scratch contract', t => {
  const f = fixture(t);
  cleanupPoolScratchSync({ ...f.options, runGit: runGitSync });
  assert.equal(existsSync(f.tmp), false);
  assert.match(ORBIT_SCRATCH_CONTRACT, /per-run disposable scratch/);
  assert.match(ORBIT_SCRATCH_CONTRACT, /previous owner row is terminal/);
});

test('synchronous scratch reuse inventories and deletes an Electron asar archive as a file', t => {
  const f = fixture(t);
  const archive = join(f.tmp, 'studio-browser-journey', 'pgsql', 'pgAdmin 4', 'runtime', 'resources', 'default_app.asar');
  mkdirSync(join(archive, '..'), { recursive: true });
  writeFileSync(archive, 'archive bytes');

  const previousNoAsar = process.noAsar;
  const commonDir = seedGit(f.root, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const inventory = scanPoolScratchSync({ worktreePath: f.slot, commonDir });
  assert.equal(inventory.files, 2);
  assert.equal(process.noAsar, previousNoAsar);
  cleanupPoolScratchSync({ ...f.options, runGit: runGitSync });

  assert.equal(existsSync(archive), false);
  assert.equal(existsSync(f.tmp), false);
  assert.equal(process.noAsar, previousNoAsar);
});

test('a busy scratch scan leaves the existing slot state available and is retried on reuse', async t => {
  const f = fixture(t);
  ensureRunLifecycleSchema(f.db);
  f.db.prepare(`INSERT INTO worktree_dependency_pool (slug, slot_id, worktree_path, state, created_at, updated_at)
    VALUES ('test', 1, ?, 'available', 'fixture', 'fixture')`).run(f.slot);
  await resetScanExecutorForTests();
  const worker = new EventEmitter();
  worker.ref = worker.unref = () => {};
  worker.terminate = async () => {};
  worker.postMessage = () => { throw new Error('scan executor is saturated (4 in flight)'); };
  configureScanExecutorWorkerFactoryForTests(() => worker);
  try {
    await assert.rejects(resetPoolSlotSourceAsync({ ...f.options, baselineCommit: f.baseline }), /saturated/);
    const row = f.db.prepare('SELECT state, last_error FROM worktree_dependency_pool WHERE slot_id = 1').get();
    assert.equal(row.state, 'available');
    assert.equal(row.last_error, null);
    assert.equal(existsSync(f.tmp), true);
  } finally {
    await resetScanExecutorForTests();
    configureScanExecutorWorkerFactoryForTests(null);
  }
  await resetPoolSlotSourceAsync({ ...f.options, baselineCommit: f.baseline });
  assert.equal(existsSync(f.tmp), false);
});
