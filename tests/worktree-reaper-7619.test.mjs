// Prompt #7619 — the worktree reaper.
//
// Every test here runs against a real Git repository and, on Windows, real
// junctions created with `mklink /J`. Nothing about junction safety can be
// proved with a mocked filesystem: the whole failure mode is that a recursive
// walk follows a reparse point into the canonical dependency tree.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  WORKTREE_KEEP_REASONS,
  canonicalDependencyEntryCount,
  classifyWorktree,
  classifyWorktreeKind,
  inventoryWorktrees,
  reapOneWorktree,
  reapProjectWorktrees,
  resolveRetentionDays,
  scanReparsePoints,
} from '../src/worktree-reaper.js';
import { mountWorktreeMaintenanceRoutes } from '../src/routes/worktree-maintenance.js';
import { resetScanExecutorForTests, runScanTaskInWorker, scanExecutorDiagnostics } from '../src/scan-executor.js';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const scratchRoot = join(repoRoot, '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const cleanups = [];

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function runGit(cwd, args, options = {}) {
  try {
    const stdout = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ORBIT_TEST_DISABLE_GIT_HOOKS: '1', ...(options.env || {}) },
      input: options.input,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true, status: 0, stdout, stderr: '', error: null };
  } catch (error) {
    return {
      ok: false,
      status: Number.isInteger(error?.status) ? error.status : 1,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || error?.message || error),
      error,
    };
  }
}

/** A project root with a seeded master and a small canonical node_modules. */
function fixture(dependencyNames = ['express', 'ws', 'chokidar']) {
  // Git reports the final path (`realpathSync.native`). This checkout is
  // reached through a directory junction, and the non-native realpath keeps
  // the junction spelling, so porcelain would not match the path we joined.
  const root = realpathSync.native(mkdtempSync(join(scratchRoot, 'reaper-')));
  cleanups.push(root);
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(root, ['config', 'core.hooksPath', join(root, '.no-hooks')]);
  writeFileSync(join(root, 'seed.txt'), 'seed\n');
  // Mirror the real repository: node_modules and .orbit scratch are ignored, so
  // a junction living under either is not itself "uncommitted work".
  writeFileSync(join(root, '.gitignore'), 'node_modules/\n.orbit/\n.worktrees/\n');
  git(root, ['add', '--', 'seed.txt', '.gitignore']);
  git(root, ['commit', '-m', 'seed']);
  const dependencies = join(root, 'node_modules');
  mkdirSync(dependencies, { recursive: true });
  for (const name of dependencyNames) {
    mkdirSync(join(dependencies, name), { recursive: true });
    writeFileSync(join(dependencies, name, 'index.js'), `module.exports = '${name}';\n`);
  }
  return root;
}

function addRunWorktree(root, queueRowId) {
  const path = join(root, '.worktrees', `run-q${queueRowId}`);
  mkdirSync(join(root, '.worktrees'), { recursive: true });
  git(root, ['worktree', 'add', '-b', `run/q${queueRowId}`, path, 'master']);
  return path;
}

function addSessionWorktree(root, leaf, { ownerPid = 1 } = {}) {
  const path = join(root, '.worktrees', 'sessions', leaf);
  mkdirSync(join(root, '.worktrees', 'sessions'), { recursive: true });
  git(root, ['worktree', 'add', '-b', `session/${leaf}`, path, 'master']);
  writeFileSync(join(path, '.orbit-session-owner.json'), JSON.stringify({
    schemaVersion: 1, kind: 'external-agent', sessionId: leaf, branch: `session/${leaf}`,
    projectRoot: root, worktreePath: path, createdAt: new Date(0).toISOString(), ownerPid,
  }, null, 2));
  return path;
}

/** A REAL junction on Windows; a directory symlink elsewhere. */
function makeDirectoryLink(linkPath, targetPath) {
  mkdirSync(join(linkPath, '..'), { recursive: true });
  if (process.platform === 'win32') {
    execFileSync('cmd', ['/c', 'mklink', '/J', linkPath, targetPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    symlinkSync(targetPath, linkPath, 'dir');
  }
}

const futureNow = () => Date.now() + THIRTY_DAYS_MS;

function lifecycleDb(rows) {
  return {
    prepare: () => ({ get: id => rows[Number(id)] || null }),
  };
}

function entryFor(inventory, path) {
  return inventory.entries.find(entry => entry.path.toLowerCase() === String(path).toLowerCase()) || null;
}

test.after(() => {
  for (const root of cleanups) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch { /* scratch */ }
  }
});

// ── reapability conditions ──────────────────────────────────────────────────

test('each reapability condition alone blocks removal', async () => {
  const root = fixture();
  const clean = addRunWorktree(root, 900);
  const young = addRunWorktree(root, 901);
  const dirty = addRunWorktree(root, 902);
  const unmerged = addRunWorktree(root, 903);
  const owned = addRunWorktree(root, 904);

  writeFileSync(join(dirty, 'scratch.txt'), 'uncommitted\n');
  writeFileSync(join(unmerged, 'landed.txt'), 'committed\n');
  git(unmerged, ['add', '--', 'landed.txt']);
  git(unmerged, ['commit', '-m', 'unmerged work']);

  const db = lifecycleDb({
    904: { queue_row_id: 904, slug: 'orbit', state: 'running', owner_pid: process.pid, queue_status: 'running' },
  });

  // Everything but `young` is measured against a clock 30 days ahead, so age is
  // the only condition `young` fails and the only condition it fails alone.
  const aged = await inventoryWorktrees({ projectRoot: root, runGit, db, now: futureNow });
  assert.equal(aged.ok, true);
  assert.equal(entryFor(aged, clean).reapable, true, 'a clean, merged, unowned, aged worktree is reapable');
  assert.equal(entryFor(aged, dirty).reapable, false);
  assert.equal(entryFor(aged, dirty).keptReason, 'uncommitted-changes');
  assert.equal(entryFor(aged, unmerged).reapable, false);
  assert.equal(entryFor(aged, unmerged).keptReason, 'unmerged-commits');
  assert.equal(entryFor(aged, owned).reapable, false);
  assert.equal(entryFor(aged, owned).keptReason, 'live-owner');

  const fresh = await inventoryWorktrees({ projectRoot: root, runGit, db });
  assert.equal(entryFor(fresh, young).reapable, false);
  assert.equal(entryFor(fresh, young).keptReason, 'within-retention');
  assert.equal(entryFor(fresh, clean).reapable, false, 'retention alone blocks the otherwise-reapable tree');
  assert.equal(entryFor(fresh, clean).keptReason, 'within-retention');

  // The canonical checkout, pool slots and the integration tree are structural
  // keeps that no measurement can override.
  assert.equal(classifyWorktreeKind(root, root), 'canonical');
  assert.equal(classifyWorktreeKind(root, join(root, '.worktrees', 'dependency-pool', 'slot-1')), 'pool');
  assert.equal(classifyWorktreeKind(root, join(root, '.worktrees', 'integration')), 'integration');
  assert.equal(classifyWorktreeKind(root, 'C:/somewhere/else'), 'external');
});

test('a live session worktree is never removed, even when clean, merged and old', async () => {
  const root = fixture();
  const live = addSessionWorktree(root, 'external-agent-live-0123456789', { ownerPid: process.pid });
  const dead = addSessionWorktree(root, 'external-agent-dead-9876543210', { ownerPid: 1 });

  const inventory = await inventoryWorktrees({ projectRoot: root, runGit, now: futureNow });
  const liveEntry = entryFor(inventory, live);
  assert.equal(liveEntry.live, true);
  assert.equal(liveEntry.reapable, false);
  assert.equal(liveEntry.keptReason, 'live-owner');

  // The dead one carries a session owner marker, which `git status` reports as
  // untracked; the predicate excludes it exactly as the session cleanup does.
  const deadEntry = entryFor(inventory, dead);
  assert.equal(deadEntry.live, false);
  assert.equal(deadEntry.reapable, true);

  const pass = await reapProjectWorktrees({
    projectRoot: root, slug: 'orbit', runGit, now: futureNow,
    isOwnerAlive: pid => pid === process.pid,
  });
  assert.equal(pass.ok, true);
  assert.equal(existsSync(live), true, 'the live session worktree survives the pass');
  assert.equal(existsSync(dead), false, 'the dead session worktree is reaped');
});

// ── salvage ─────────────────────────────────────────────────────────────────

test('work is parked under refs/salvage before any removal touches it, and the tree is kept', async () => {
  const root = fixture();
  const dirty = addRunWorktree(root, 910);
  const unmerged = addRunWorktree(root, 911);
  writeFileSync(join(dirty, 'scratch.txt'), 'uncommitted\n');
  writeFileSync(join(unmerged, 'landed.txt'), 'committed\n');
  git(unmerged, ['add', '--', 'landed.txt']);
  git(unmerged, ['commit', '-m', 'unmerged work']);

  const pass = await reapProjectWorktrees({ projectRoot: root, slug: 'orbit', runGit, now: futureNow });
  assert.equal(pass.ok, true);
  assert.deepEqual(pass.reaped, [], 'a tree holding work is never removed');
  assert.equal(existsSync(dirty), true);
  assert.equal(existsSync(unmerged), true);

  const refs = git(root, ['for-each-ref', '--format=%(refname)', 'refs/salvage']).split(/\r?\n/).filter(Boolean);
  assert.ok(refs.some(ref => ref.includes('run-q910')), `expected a salvage ref for the dirty tree, got ${refs.join(', ')}`);
  assert.ok(refs.some(ref => ref.includes('run-q911')), `expected a salvage ref for the unmerged tree, got ${refs.join(', ')}`);

  // The parked commit really carries the uncommitted file.
  const dirtyRef = refs.find(ref => ref.includes('run-q910'));
  const parkedTree = git(root, ['ls-tree', '-r', '--name-only', dirtyRef]).split(/\r?\n/);
  assert.ok(parkedTree.includes('scratch.txt'), 'the parked commit contains the uncommitted path');

  // The unmerged tip is recoverable from its own ref even if the branch is cut.
  const commitRef = refs.find(ref => ref.includes('run-q911') && ref.includes('-commits-'));
  assert.ok(commitRef, 'the unmerged tip is parked under its own ref');
  assert.equal(git(root, ['rev-parse', commitRef]), git(unmerged, ['rev-parse', 'HEAD']));
});

test('a worktree whose work cannot be parked is kept untouched and reported once', async () => {
  const root = fixture();
  const dirty = addRunWorktree(root, 920);
  writeFileSync(join(dirty, 'scratch.txt'), 'uncommitted\n');

  const unsalvageable = [];
  const failingGit = async (cwd, args, options) => {
    if (args[0] === 'commit-tree' || args[0] === 'write-tree') {
      return { ok: false, status: 128, stdout: '', stderr: 'simulated park failure', error: new Error('simulated') };
    }
    return runGit(cwd, args, options);
  };
  const pass = await reapProjectWorktrees({
    projectRoot: root, slug: 'orbit', runGit: failingGit, now: futureNow,
    onUnsalvageable: entry => unsalvageable.push(entry.path),
  });
  assert.equal(pass.ok, true);
  assert.equal(existsSync(dirty), true, 'a tree whose work could not be parked is never touched');
  assert.deepEqual(unsalvageable, [dirty]);
  assert.deepEqual(pass.reaped, []);
});

// ── junction safety ─────────────────────────────────────────────────────────

test('a root-level and a deeply nested junction are unlinked, not followed, and canonical is unchanged', async () => {
  const root = fixture(['express', 'ws', 'chokidar', 'extract-zip']);
  const tree = addRunWorktree(root, 930);
  const canonicalDependencies = join(root, 'node_modules');
  const before = canonicalDependencyEntryCount(root);
  assert.equal(before, 4);

  makeDirectoryLink(join(tree, 'node_modules'), canonicalDependencies);
  const nestedHost = join(tree, '.orbit', 'tmp', 'git-reconcile');
  mkdirSync(nestedHost, { recursive: true });
  makeDirectoryLink(join(nestedHost, 'node_modules'), canonicalDependencies);

  const scan = await scanReparsePoints(tree);
  assert.equal(scan.ok, true);
  const scannedPaths = scan.points.map(point => point.path.replace(/\\/g, '/'));
  assert.equal(scan.points.length, 2, `expected exactly two reparse points, got ${scannedPaths.join(', ')}`);
  assert.ok(scannedPaths.some(path => path.endsWith('run-q930/node_modules')), 'the root-level junction is found');
  assert.ok(scannedPaths.some(path => path.endsWith('git-reconcile/node_modules')), 'the nested junction is found');
  const nested = scan.points.find(point => point.path.includes('git-reconcile'));
  assert.ok(nested.depth >= 4, `the nested junction is several directories deep (depth ${nested.depth})`);
  // The scan never walked THROUGH either junction: canonical holds four
  // packages with a file each, so following even one would have counted more.
  assert.ok(scan.scanned < 20, `the scan must not enumerate canonical through a junction (scanned ${scan.scanned})`);

  const pass = await reapProjectWorktrees({ projectRoot: root, slug: 'orbit', runGit, now: futureNow });
  assert.equal(pass.ok, true);
  assert.deepEqual(pass.refusals, []);
  assert.deepEqual(pass.reaped.map(item => item.path), [tree]);
  assert.equal(existsSync(tree), false, 'the worktree is gone');

  assert.equal(canonicalDependencyEntryCount(root), before, 'the canonical entry count is identical');
  for (const name of ['express', 'ws', 'chokidar', 'extract-zip']) {
    assert.equal(
      readFileSync(join(canonicalDependencies, name, 'index.js'), 'utf8'),
      `module.exports = '${name}';\n`,
      `canonical ${name} is untouched`,
    );
  }
  assert.equal(readdirSync(canonicalDependencies).length, 4);
});

test('a changed canonical dependency count refuses the removal', async () => {
  const root = fixture();
  const tree = addRunWorktree(root, 940);
  makeDirectoryLink(join(tree, 'node_modules'), join(root, 'node_modules'));

  let calls = 0;
  const shrinkingCount = () => { calls += 1; return calls === 1 ? 3 : 2; };
  const result = await reapOneWorktree({
    projectRoot: root,
    entry: { path: tree, reapable: true },
    runGit,
    countCanonicalEntries: shrinkingCount,
  });
  assert.equal(result.ok, false);
  assert.equal(result.removed, false);
  assert.equal(result.refusal, 'canonical-dependency-count-changed');
  assert.equal(result.before, 3);
  assert.equal(result.after, 2);
  assert.equal(existsSync(tree), true, 'a refused removal leaves the worktree in place');
});

test('a worker failure leaves the worktree unreapable', async () => {
  const root = fixture();
  const tree = addRunWorktree(root, 942);
  const hangScript = join(root, 'hang-scan.cjs');
  writeFileSync(hangScript, 'setTimeout(() => {}, 1000);\n');
  const hangs = [];
  try {
    for (let i = 0; i < 4; i += 1) {
      hangs.push(runScanTaskInWorker('dependency-tree-fingerprint', {
        helperPath: hangScript, worktreePath: root,
        timeoutMs: 30_000,
      }).catch(() => {}));
    }
    const deadline = Date.now() + 10_000;
    while (scanExecutorDiagnostics().inFlight < 4 && Date.now() < deadline) {
      await new Promise(resolveWait => setTimeout(resolveWait, 20));
    }
    assert.equal(scanExecutorDiagnostics().inFlight, 4, 'the executor must be full before the scan is attempted');

    const failed = await scanReparsePoints(tree);
    assert.equal(failed.ok, false);
    assert.match(failed.error, /saturated/);

    const pass = await reapProjectWorktrees({
      projectRoot: root,
      slug: 'orbit',
      runGit,
      now: futureNow,
      reparseScan: async () => failed,
    });
    assert.equal(pass.ok, true);
    assert.equal(existsSync(tree), true, 'a failed reparse scan must not reap the worktree');
    assert.deepEqual(pass.reaped, []);
    const entry = entryFor(pass.inventory, tree);
    assert.equal(entry.reapable, false);
    assert.equal(entry.keptReason, 'reparse-scan-failed');
    assert.match(entry.junctionScanError, /saturated/);
    assert.equal(entry.keptBecause, WORKTREE_KEEP_REASONS['reparse-scan-failed']);
  } finally {
    await Promise.all(hangs);
    await resetScanExecutorForTests();
  }
});

test('an unreadable canonical dependency count refuses the removal', async () => {
  const root = fixture();
  const tree = addRunWorktree(root, 941);
  const result = await reapOneWorktree({
    projectRoot: root,
    entry: { path: tree, reapable: true },
    runGit,
    countCanonicalEntries: () => null,
  });
  assert.equal(result.ok, false);
  assert.equal(result.refusal, 'canonical-dependency-count-unreadable');
  assert.equal(existsSync(tree), true);
});

// ── idempotence ─────────────────────────────────────────────────────────────

test('reaping twice is a no-op', async () => {
  const root = fixture();
  const clean = addRunWorktree(root, 950);
  const dirty = addRunWorktree(root, 951);
  writeFileSync(join(dirty, 'scratch.txt'), 'uncommitted\n');

  const first = await reapProjectWorktrees({ projectRoot: root, slug: 'orbit', runGit, now: futureNow });
  assert.equal(first.ok, true);
  assert.deepEqual(first.reaped.map(item => item.path), [clean]);
  assert.equal(first.parked.length, 1);
  const refsAfterFirst = git(root, ['for-each-ref', '--format=%(refname)', 'refs/salvage']).split(/\r?\n/).filter(Boolean);

  const second = await reapProjectWorktrees({ projectRoot: root, slug: 'orbit', runGit, now: futureNow });
  assert.equal(second.ok, true);
  assert.deepEqual(second.reaped, [], 'nothing is left to reap');
  assert.deepEqual(second.refusals, [], 'and nothing is refused');
  assert.deepEqual(second.parked, [], 'an unchanged tree is not parked again');
  const refsAfterSecond = git(root, ['for-each-ref', '--format=%(refname)', 'refs/salvage']).split(/\r?\n/).filter(Boolean);
  assert.deepEqual(refsAfterSecond, refsAfterFirst, 'the salvage ref set is unchanged by the second pass');
});

test('unregistered leftovers are reported as a finding and never removed', async () => {
  const root = fixture();
  const leftover = join(root, '.worktrees', 'sessions', 'external-agent-leftover-000000');
  mkdirSync(leftover, { recursive: true });
  writeFileSync(join(leftover, 'stranded.txt'), 'left behind\n');

  const inventory = await inventoryWorktrees({ projectRoot: root, runGit, now: futureNow });
  assert.equal(inventory.ok, true);
  assert.equal(inventory.unregistered.length, 1);
  assert.equal(inventory.unregistered[0].path, leftover);
  assert.equal(inventory.unregistered[0].entryCount, 1);

  const pass = await reapProjectWorktrees({ projectRoot: root, slug: 'orbit', runGit, now: futureNow });
  assert.equal(pass.ok, true);
  assert.equal(existsSync(leftover), true, 'the reaper never deletes an unregistered directory');
});

// ── one source for the operator's "kept because" ────────────────────────────

test('every keep reason the predicate can produce has exactly one sentence, owned by the reaper', () => {
  const observations = [
    { kind: 'canonical' }, { kind: 'external' }, { kind: 'pool' }, { kind: 'integration' },
    { kind: 'run', registered: false },
    { kind: 'run', registered: true, stateError: 'boom' },
    { kind: 'run', registered: true, live: true },
    { kind: 'run', registered: true, uncommittedFiles: 2 },
    { kind: 'run', registered: true, unmergedCommits: 3 },
    { kind: 'run', registered: true, ageMs: 1 },
    { kind: 'run', registered: true, ageMs: 10, nestedWorktrees: 1 },
    { kind: 'run', registered: true, ageMs: 10, junctionScanError: 'scan executor is saturated (4 in flight)' },
  ];
  const produced = new Set();
  for (const observation of observations) {
    const classified = classifyWorktree({ registered: true, ...observation }, { retentionMs: 5 });
    assert.equal(classified.reapable, false);
    produced.add(classified.keptReason);
    assert.equal(classified.keptBecause, WORKTREE_KEEP_REASONS[classified.keptReason]);
  }
  assert.deepEqual([...produced].sort(), Object.keys(WORKTREE_KEEP_REASONS).sort());
});

test('the operator panel and its route carry the predicate’s sentence instead of composing one', () => {
  const route = readFileSync(join(repoRoot, 'src', 'routes', 'worktree-maintenance.js'), 'utf8');
  assert.match(route, /keptBecause: entry\.keptBecause/, 'the route passes the predicate string through unchanged');

  const dashboard = readFileSync(join(repoRoot, 'src', 'dashboard.html'), 'utf8');
  assert.match(dashboard, /entry\.keptBecause/, 'the panel renders the predicate string');
  for (const sentence of Object.values(WORKTREE_KEEP_REASONS)) {
    assert.equal(
      dashboard.includes(sentence),
      false,
      `the dashboard must not carry its own copy of a keep sentence: ${sentence}`,
    );
    assert.equal(
      route.includes(sentence),
      false,
      `the route must not carry its own copy of a keep sentence: ${sentence}`,
    );
  }
});

// ── the operator route ──────────────────────────────────────────────────────

function fakeApp() {
  const routes = new Map();
  return {
    routes,
    get: (path, ...handlers) => routes.set(`GET ${path}`, handlers.at(-1)),
    post: (path, ...handlers) => routes.set(`POST ${path}`, handlers.at(-1)),
    async call(key, req) {
      const handler = routes.get(key);
      assert.ok(handler, `no handler registered for ${key}`);
      let payload = null;
      let statusCode = 200;
      const res = {
        status(code) { statusCode = code; return res; },
        json(body) { payload = body; return res; },
      };
      await handler({ params: {}, body: {}, ...req }, res);
      return { statusCode, payload };
    },
  };
}

test('the maintenance route serves the predicate’s inventory and refuses an unconfirmed reap', async () => {
  const root = fixture();
  const clean = addRunWorktree(root, 960);
  const dirty = addRunWorktree(root, 961);
  writeFileSync(join(dirty, 'scratch.txt'), 'uncommitted\n');

  const app = fakeApp();
  const reapCalls = [];
  const emptyRemovalCalls = [];
  const emptyCandidate = join(root, 'empty-root-fixture');
  mountWorktreeMaintenanceRoutes({
    app,
    requireLocalhost: (_req, _res, next) => next?.(),
    express: { json: () => (_req, _res, next) => next?.() },
    getProjects: () => ({ orbit: { path: root, settings: { worktreeReapRetentionDays: 1 } } }),
    runGit,
    inspectPoolSpace: async () => ({ slots: 3, logicalBytes: 900, reclaimableBytes: 450, roots: [] }),
    inspectEmptyRoots: () => ({ candidates: [{ path: emptyCandidate, ageDays: 2, emptySubfolders: [join(emptyCandidate, 'hash')] }], errors: [] }),
    removeEmptyRoots: options => {
      emptyRemovalCalls.push(options);
      return { results: [{ path: emptyCandidate, removed: true }], removed: 1, kept: 0 };
    },
    runReapSweep: async (label, options) => {
      reapCalls.push({ label, options });
      return [{ slug: 'orbit', reap: { ok: true, reaped: [{ path: clean }], refusals: [], parked: [], summary: 'stub' } }];
    },
  });

  const listed = await app.call('GET /api/worktree-maintenance/:slug', { params: { slug: 'orbit' } });
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.payload.ok, true);
  assert.equal(listed.payload.retention.days, 1);
  assert.equal(listed.payload.poolSpace.slots, 3);
  assert.equal(listed.payload.emptyLeftoverRoots[0].path, emptyCandidate);
  const dirtyRow = listed.payload.entries.find(entry => entry.path === dirty);
  assert.equal(dirtyRow.reapable, false);
  assert.equal(dirtyRow.keptReason, 'state-unreadable');
  assert.match(dirtyRow.stateError, /Git state deferred by fast inventory/);
  assert.equal(dirtyRow.keptBecause, WORKTREE_KEEP_REASONS['state-unreadable'], 'the route serves the predicate’s sentence');

  const unknownProject = await app.call('GET /api/worktree-maintenance/:slug', { params: { slug: 'nope' } });
  assert.equal(unknownProject.statusCode, 404);

  // Cancelling the confirmation means no request is sent at all; a request that
  // arrives without the confirmation still changes nothing.
  const unconfirmed = await app.call('POST /api/worktree-maintenance/:slug/reap', { params: { slug: 'orbit' }, body: { paths: [clean] } });
  assert.equal(unconfirmed.statusCode, 400);
  assert.match(unconfirmed.payload.error, /irreversible/);
  assert.deepEqual(reapCalls, []);
  assert.equal(existsSync(clean), true);

  const noPaths = await app.call('POST /api/worktree-maintenance/:slug/reap', { params: { slug: 'orbit' }, body: { confirm: true, paths: [] } });
  assert.equal(noPaths.statusCode, 400);
  assert.deepEqual(reapCalls, []);

  const confirmed = await app.call('POST /api/worktree-maintenance/:slug/reap', { params: { slug: 'orbit' }, body: { confirm: true, paths: [clean] } });
  assert.equal(confirmed.statusCode, 200);
  assert.deepEqual(confirmed.payload.removed, [clean]);
  assert.equal(reapCalls.length, 1);
  assert.deepEqual(reapCalls[0].options.onlyPaths, [clean], 'only the confirmed paths are passed to the reaper');

  const emptyUnconfirmed = await app.call('POST /api/worktree-maintenance/:slug/reap-empty-roots', {
    params: { slug: 'orbit' }, body: { paths: [emptyCandidate] },
  });
  assert.equal(emptyUnconfirmed.statusCode, 400);
  assert.deepEqual(emptyRemovalCalls, []);
  const emptyConfirmed = await app.call('POST /api/worktree-maintenance/:slug/reap-empty-roots', {
    params: { slug: 'orbit' }, body: { confirm: true, paths: [emptyCandidate] },
  });
  assert.equal(emptyConfirmed.statusCode, 200);
  assert.equal(emptyConfirmed.payload.removed, 1);
  assert.deepEqual(emptyRemovalCalls[0].paths, [emptyCandidate]);
});

test('the retention window defaults to seven days and is operator-settable per project', () => {
  assert.equal(resolveRetentionDays({}), 7);
  assert.equal(resolveRetentionDays({ settings: { worktreeReapRetentionDays: 21 } }), 21);
  assert.equal(resolveRetentionDays({ settings: { worktreeReapRetentionDays: 0 } }), 1, 'clamped to at least one day');
  assert.equal(resolveRetentionDays({ settings: { worktreeReapRetentionDays: 10_000 } }), 365, 'clamped to a year');
  assert.equal(resolveRetentionDays({ settings: { worktreeReapRetentionDays: 'nonsense' } }), 7);
});

test('an omitted retention override falls back to the project default, not to zero', async () => {
  const root = fixture();
  addRunWorktree(root, 970);
  const defaulted = await inventoryWorktrees({ projectRoot: root, runGit, retentionDays: null });
  assert.equal(defaulted.retentionDays, 7, 'Number(null) is finite; the null case must not collapse the window');
  const configured = await inventoryWorktrees({
    projectRoot: root, runGit, projectEntry: { settings: { worktreeReapRetentionDays: 14 } },
  });
  assert.equal(configured.retentionDays, 14);
  const overridden = await inventoryWorktrees({ projectRoot: root, runGit, retentionDays: 2 });
  assert.equal(overridden.retentionDays, 2);
});
