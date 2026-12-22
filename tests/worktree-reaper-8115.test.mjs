import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import Database from 'better-sqlite3';
import { seedGit, spawnGit } from './helpers/git.mjs';
import { physicalPathKey, samePhysicalPath } from '../src/physical-path-identity.js';
import { inventoryWorktrees, reapProjectWorktrees, canonicalDependencyEntryCount } from '../src/worktree-reaper.js';

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
const roots = [];
function fixture() {
  const parent = realpathSync.native(mkdtempSync(join(scratch, 'reaper-8115-')));
  roots.push(parent);
  const root = join(parent, 'physical');
  const alias = join(parent, 'alias');
  mkdirSync(root);
  symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir');
  seedGit(root, ['init', '-b', 'master']);
  seedGit(root, ['config', 'user.name', 'Orbit Test']);
  seedGit(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(root, '.gitignore'), '.worktrees/\n.orbit/\nnode_modules/\n');
  writeFileSync(join(root, 'seed.txt'), 'seed\n');
  seedGit(root, ['add', '.']);
  seedGit(root, ['commit', '-m', 'seed']);
  seedGit(root, ['update-ref', 'refs/remotes/origin/master', 'HEAD']);
  mkdirSync(join(root, 'node_modules', 'sentinel'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'sentinel', 'index.js'), 'preserve');
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, status TEXT);
    CREATE TABLE worktree_run_lifecycle (queue_row_id INTEGER PRIMARY KEY, slug TEXT, state TEXT,
      owner_pid INTEGER, owner_process_started_at TEXT, ownership_json TEXT, cleanup_error TEXT,
      created_at TEXT, updated_at TEXT);`);
  return { root, alias, db };
}
function add(f, id, status = null, state = 'cleanup-pending', ownerPid = null) {
  const path = join(f.root, '.worktrees', `run-q${id}`);
  seedGit(f.root, ['worktree', 'add', '-b', `run/q${id}`, path, 'master']);
  if (status) {
    f.db.prepare('INSERT INTO prompts VALUES (?, ?)').run(id, status);
    f.db.prepare(`INSERT INTO worktree_run_lifecycle (queue_row_id, slug, state, owner_pid, cleanup_error)
      VALUES (?, 'orbit', ?, ?, 'owner-identity-unverifiable')`).run(id, state, ownerPid);
  }
  return path;
}
async function runGit(cwd, args, options = {}) {
  const result = spawnGit(cwd, args, { spawnOpts: { input: options.input } });
  return { ok: result.status === 0, status: result.status, stdout: result.stdout, stderr: result.stderr };
}
const entry = (inventory, path) => inventory.entries.find(item => samePhysicalPath(item.path, path));
const inventory = f => inventoryWorktrees({ projectRoot: f.alias, db: f.db, runGit });
test.after(() => {
  for (const root of roots) {
    assert.ok(root.startsWith(realpathSync.native(scratch) + sep));
    rmSync(root, { recursive: true, force: true });
  }
});

test('junction aliases identify canonical, run and pool trees and missing descendants', async () => {
  const f = fixture();
  const run = add(f, 1, 'completed');
  const pool = join(f.root, '.worktrees', 'dependency-pool', 'slot-1');
  seedGit(f.root, ['worktree', 'add', '--detach', pool, 'master']);
  const result = await inventory(f);
  assert.equal(entry(result, f.root).kind, 'canonical');
  assert.equal(entry(result, run).kind, 'run');
  assert.equal(entry(result, pool).kind, 'pool');
  assert.deepEqual(result.unregistered, []);
  assert.equal(physicalPathKey(join(f.alias, 'gone', 'child')), physicalPathKey(join(f.root, 'gone', 'child')));
  f.db.close();
});

test('every terminal queue status bypasses retention; absent terminal evidence retains young trees', async () => {
  const f = fixture();
  const terminal = ['completed', 'superseded', 'failed', 'cancelled'].map((status, i) => add(f, i + 10, status));
  const absent = add(f, 20);
  const pending = add(f, 21, 'pending');
  const queueOnly = add(f, 22, 'completed');
  f.db.prepare('DELETE FROM worktree_run_lifecycle WHERE queue_row_id = 22').run();
  const result = await inventory(f);
  for (const path of terminal) assert.equal(entry(result, path).reapable, true);
  assert.equal(entry(result, queueOnly).reapable, true);
  for (const path of [absent, pending]) assert.equal(entry(result, path).keptReason, 'within-retention');
  f.db.close();
});

test('active queue/lifecycle states and a live pid prevent terminal cleanup', async () => {
  const f = fixture();
  const paths = [];
  for (const [i, state] of ['running', 'launching', 'finalizing', 'finalizing_report'].entries()) {
    paths.push(add(f, i + 30, state));
    paths.push(add(f, i + 40, 'completed', state));
  }
  paths.push(add(f, 50, 'completed', 'cleanup-pending', process.pid));
  const result = await inventoryWorktrees({ projectRoot: f.alias, db: f.db, runGit, now: () => Date.now() + 30 * 86400000 });
  for (const path of paths) assert.equal(entry(result, path).keptReason, 'live-owner');
  const unreadable = await inventoryWorktrees({ projectRoot: f.alias, runGit,
    db: { prepare() { throw new Error('database unavailable'); } }, now: () => Date.now() + 30 * 86400000 });
  for (const path of paths) assert.equal(entry(unreadable, path).keptReason, 'live-owner');
  f.db.close();
});

test('only a salvage ref containing the actual tip permits unpublished terminal commits', async () => {
  const f = fixture();
  const path = add(f, 60, 'failed');
  writeFileSync(join(path, 'work.txt'), 'unpublished\n');
  seedGit(path, ['add', '.']);
  seedGit(path, ['commit', '-m', 'work']);
  assert.equal(entry(await inventory(f), path).keptReason, 'unmerged-commits');
  seedGit(f.root, ['update-ref', 'refs/salvage/unrelated', 'master']);
  assert.equal(entry(await inventory(f), path).reapable, false);
  seedGit(f.root, ['update-ref', 'refs/salvage/terminal', seedGit(path, ['rev-parse', 'HEAD'])]);
  assert.equal(entry(await inventory(f), path).reapable, true);
  const result = await reapProjectWorktrees({ projectRoot: f.alias, db: f.db, runGit });
  assert.equal(result.reaped.length, 1);
  assert.equal(existsSync(path), false);
  assert.equal(f.db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = 60').get().state, 'cleaned');
  f.db.close();
});

test('a local master fallback is not publication evidence for a terminal run', async () => {
  const f = fixture();
  const path = add(f, 65, 'completed');
  seedGit(f.root, ['update-ref', '-d', 'refs/remotes/origin/master']);
  assert.equal(entry(await inventory(f), path).reapable, false);
  seedGit(f.root, ['update-ref', 'refs/salvage/local-only', 'master']);
  assert.equal(entry(await inventory(f), path).reapable, true);
  f.db.close();
});

test('terminal reaping unlinks nested junctions before Git and reconciles cleanup-pending rows', async () => {
  const f = fixture();
  const path = add(f, 70, 'completed');
  const link = join(path, '.orbit', 'tmp', 'nested', 'dependencies');
  mkdirSync(join(link, '..'), { recursive: true });
  symlinkSync(join(f.root, 'node_modules'), link, process.platform === 'win32' ? 'junction' : 'dir');
  const before = canonicalDependencyEntryCount(f.root);
  const guardedGit = async (cwd, args, options) => {
    if (args[0] === 'worktree' && args[1] === 'remove') assert.equal(existsSync(link), false);
    return runGit(cwd, args, options);
  };
  const result = await reapProjectWorktrees({ projectRoot: f.alias, db: f.db, runGit: guardedGit });
  assert.equal(result.reaped.length, 1);
  assert.equal(result.refusals.length, 0);
  assert.equal(canonicalDependencyEntryCount(f.root), before);
  assert.equal(existsSync(join(f.root, 'node_modules', 'sentinel', 'index.js')), true);
  assert.deepEqual(f.db.prepare('SELECT state, cleanup_error FROM worktree_run_lifecycle WHERE queue_row_id = 70').get(),
    { state: 'cleaned', cleanup_error: null });
  f.db.close();
});

test('a run re-admitted after inventory is retained and its row is not cleaned', async () => {
  const f = fixture();
  const path = add(f, 80, 'completed');
  let statuses = 0;
  const racingGit = async (cwd, args, options) => {
    if (samePhysicalPath(cwd, path) && args[0] === 'status' && ++statuses === 2) {
      f.db.prepare("UPDATE prompts SET status = 'launching' WHERE id = 80").run();
    }
    return runGit(cwd, args, options);
  };
  const result = await reapProjectWorktrees({ projectRoot: f.alias, db: f.db, runGit: racingGit });
  assert.equal(result.reaped.length, 0);
  assert.match(result.refusals[0].error, /became active/);
  assert.equal(existsSync(path), true);
  assert.equal(f.db.prepare('SELECT state FROM worktree_run_lifecycle WHERE queue_row_id = 80').get().state, 'cleanup-pending');
  f.db.close();
});
