// Capacity gates derive occupancy from live state; stored reservation rows are
// evidence about the PAST and are never trusted.
//
// Reproduces the 2026-08-17 outage exactly: three antigravity parallel slots
// for `blc` held by four claim rows whose queue rows were terminal and whose
// owning pids (28120 = a server that died hours earlier, 43304) no longer
// existed. An Orbit restart did not clear them. Nine approved prompts could not
// dispatch while one row ran.
//
// The fix must make those rows INERT, not require deleting them, so every test
// here leaves the stale rows physically present and asserts they survive.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';

import { ensureAntigravityIsolationSchema, reserveAntigravityRunClaim } from '../src/antigravity-isolation.js';
import {
  NATIVE_VERIFICATION_POOL_STATES,
  RUN_LIFECYCLE_STATES,
  SWEEP_CANDIDATE_STATES,
} from '../src/worktree-isolation-contracts.js';

const PROJECT_ROOT = resolve('.');
const TEST_ROOT = join(PROJECT_ROOT, '.orbit-tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args) {
  const env = { ...process.env };
  delete env.GIT_INDEX_FILE;
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function fixture() {
  const root = mkdtempSync(join(TEST_ROOT, 'derived-cap-'));
  const repo = join(root, 'repo');
  const sandboxes = join(root, 'sandboxes');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-m', 'base']);
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT)");
  const close = () => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, sandboxes, db, close };
}

/** The only pid this machine can prove alive is our own. */
const onlyThisProcessIsAlive = pid => Number(pid) === process.pid;

function addPrompt(db, id, status) {
  db.prepare("INSERT INTO prompts (id, project, status, metadata) VALUES (?, 'blc', ?, '{}')").run(id, status);
}

function addClaim(db, { id, queueRowId, slot, state, ownerPid }) {
  db.prepare(`
    INSERT INTO runner_launch_claims (
      id, queue_row_id, session_id, slug, runner, parallel_slot, sandbox_id,
      canonical_head_at_claim, execution_branch, worktree_path, run_token,
      state, owner_pid, owner_process_started_at, created_at, updated_at
    ) VALUES (?, ?, ?, 'blc', 'antigravity', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, queueRowId, `s${queueRowId}`, slot, `q${queueRowId}-tok`,
    '0'.repeat(40), `orbit/agy/q${queueRowId}-tok`, `C:/sandbox/q${queueRowId}`, `token-${queueRowId}`,
    state, ownerPid, '2026-08-17T22:00:00.000Z', '2026-08-17T22:00:00.000Z', '2026-08-18T02:39:45.482Z',
  );
}

/** The exact four rows measured in ~/.orbit/queue.db on 2026-08-17. */
function seedStaleBlcClaims(db) {
  addPrompt(db, 10734, 'failed');
  addPrompt(db, 10733, 'failed');
  addPrompt(db, 10719, 'cancelled');
  addPrompt(db, 10739, 'failed');
  addClaim(db, { id: 8, queueRowId: 10734, slot: 1, state: 'failed', ownerPid: 28120 });
  addClaim(db, { id: 10, queueRowId: 10733, slot: 2, state: 'cleanup_pending', ownerPid: 28120 });
  addClaim(db, { id: 6, queueRowId: 10719, slot: 2, state: 'failed', ownerPid: 43304 });
  addClaim(db, { id: 12, queueRowId: 10739, slot: 3, state: 'failed', ownerPid: 28120 });
}

function snapshotClaims(db) {
  return db.prepare('SELECT * FROM runner_launch_claims WHERE id IN (6, 8, 10, 12) ORDER BY id').all();
}

test('the four stale blc claims are inert WITHOUT being touched: a new run reserves a slot', () => {
  const f = fixture();
  try {
    ensureAntigravityIsolationSchema(f.db);
    seedStaleBlcClaims(f.db);
    const before = snapshotClaims(f.db);
    assert.equal(before.length, 4, 'the acceptance fixture must be four physically present rows');

    // Every stale claim state ('failed', 'cleanup_pending') is one the old gate
    // read as occupying, and between them they name slots 1, 2 and 3.
    assert.deepEqual([...new Set(before.map(row => row.parallel_slot))].sort(), [1, 2, 3]);

    addPrompt(f.db, 10801, 'launching');
    const reservation = reserveAntigravityRunClaim({
      db: f.db, queueRowId: 10801, sessionId: 's10801', slug: 'blc', maxParallel: 3,
      canonicalRoot: f.repo, sandboxRoot: f.sandboxes, isAlive: onlyThisProcessIsAlive,
    });
    assert.equal(reservation.ok, true, `reservation was refused: ${reservation.reason}`);
    assert.equal(reservation.reason, 'reserved');
    assert.ok([1, 2, 3].includes(Number(reservation.claim.parallel_slot)));

    assert.deepEqual(snapshotClaims(f.db), before, 'the stale rows must be inert, not deleted or rewritten');
  } finally { f.close(); }
});

test('a live claim still occupies its slot — the cap stays real for live work', () => {
  const f = fixture();
  try {
    for (const id of [201, 202, 203]) addPrompt(f.db, id, 'running');
    const slots = [];
    for (const id of [201, 202, 203]) {
      const reservation = reserveAntigravityRunClaim({
        db: f.db, queueRowId: id, sessionId: `s${id}`, slug: 'blc', maxParallel: 3,
        canonicalRoot: f.repo, sandboxRoot: f.sandboxes, isAlive: onlyThisProcessIsAlive,
      });
      assert.equal(reservation.ok, true);
      slots.push(Number(reservation.claim.parallel_slot));
    }
    assert.deepEqual([...slots].sort(), [1, 2, 3], 'three live runs must hold three distinct slots');

    // Reserved by THIS process (owner_pid = process.pid, alive) with running
    // queue rows: genuinely live work. The fourth must be refused — and by the
    // SLOT gate, so `awaiting_input` keeps the separate active-prompt count out
    // of it.
    addPrompt(f.db, 204, 'awaiting_input');
    const fourth = reserveAntigravityRunClaim({
      db: f.db, queueRowId: 204, sessionId: 's204', slug: 'blc', maxParallel: 3,
      canonicalRoot: f.repo, sandboxRoot: f.sandboxes, isAlive: onlyThisProcessIsAlive,
    });
    assert.equal(fourth.ok, false);
    assert.equal(fourth.reason, 'max-parallel-reached');
  } finally { f.close(); }
});

test('a non-terminal row whose owner process is dead does NOT occupy', () => {
  const f = fixture();
  try {
    addPrompt(f.db, 301, 'launching');
    const seed = reserveAntigravityRunClaim({
      db: f.db, queueRowId: 301, sessionId: 's301', slug: 'blc', maxParallel: 1,
      canonicalRoot: f.repo, sandboxRoot: f.sandboxes, isAlive: onlyThisProcessIsAlive,
    });
    assert.equal(seed.ok, true);
    // The row stays NON-terminal; only the owning process dies. This is the
    // crashed-server case: pid 43304 was gone while the row still read live.
    f.db.prepare("UPDATE prompts SET status = 'awaiting_input' WHERE id = 301").run();
    f.db.prepare('UPDATE runner_launch_claims SET owner_pid = 43304 WHERE queue_row_id = 301').run();

    addPrompt(f.db, 302, 'launching');
    const next = reserveAntigravityRunClaim({
      db: f.db, queueRowId: 302, sessionId: 's302', slug: 'blc', maxParallel: 1,
      canonicalRoot: f.repo, sandboxRoot: f.sandboxes, isAlive: onlyThisProcessIsAlive,
    });
    assert.equal(next.ok, true, 'a dead owner must not pin the only slot');
    assert.equal(Number(next.claim.parallel_slot), 1);

    // Same fixture, live owner: the slot IS held.
    f.db.prepare('UPDATE runner_launch_claims SET owner_pid = ? WHERE queue_row_id = 301').run(process.pid);
    f.db.prepare('DELETE FROM runner_launch_claims WHERE queue_row_id = 302').run();
    f.db.prepare("UPDATE prompts SET status = 'failed' WHERE id = 302").run();
    addPrompt(f.db, 303, 'launching');
    const denied = reserveAntigravityRunClaim({
      db: f.db, queueRowId: 303, sessionId: 's303', slug: 'blc', maxParallel: 1,
      canonicalRoot: f.repo, sandboxRoot: f.sandboxes, isAlive: onlyThisProcessIsAlive,
    });
    assert.equal(denied.ok, false);
    assert.equal(denied.reason, 'max-parallel-reached');
  } finally { f.close(); }
});

// ── vocabulary drift ────────────────────────────────────────────────────────
//
// The cap gates no longer read a state column, so drift can no longer silently
// zero a gate. It can still silently break every OTHER reader of these tables
// (sweeps, reconcilers, repair reachability), which is how the pool ended up
// writing states nothing declared. This scan fails the moment the states the
// code writes and the states the contracts declare disagree.

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.worktrees', '.orbit']);

function sourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      sourceFiles(join(dir, entry.name), out);
    } else if (/\.(js|mjs|cjs)$/.test(entry.name)) out.push(join(dir, entry.name));
  }
  return out;
}

/**
 * State literals assigned to `<table>.state` anywhere in src/.
 *
 * Scoped to the enclosing SQL string literal, not a fixed character window: a
 * window that spills past the closing quote credits this table with the NEXT
 * statement's writes, and every table here is written a few lines from another.
 */
function writtenStateLiterals(table, root = join(PROJECT_ROOT, 'src')) {
  const statementStart = new RegExp(String.raw`(?:UPDATE|INSERT\s+INTO)\s+${table}\b`, 'gi');
  const assignment = /\bstate\s*=\s*'([A-Za-z0-9_-]+)'/g;
  const found = new Map();
  for (const file of sourceFiles(root)) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(statementStart)) {
      const opener = Math.max(
        source.lastIndexOf('`', match.index),
        source.lastIndexOf('"', match.index),
        source.lastIndexOf("'", match.index),
      );
      if (opener < 0) continue;
      const closer = source.indexOf(source[opener], match.index);
      const statement = source.slice(match.index, closer < 0 ? match.index + 900 : closer);
      for (const literal of statement.matchAll(assignment)) {
        if (!found.has(literal[1])) found.set(literal[1], `${file}:${literal[1]}`);
      }
    }
  }
  return found;
}

test('worktree_dependency_pool writes only states NATIVE_VERIFICATION_POOL_STATES declares', () => {
  const written = writtenStateLiterals('worktree_dependency_pool');
  // Guard against a vacuous pass: this scan MUST see the pool's real writers.
  assert.ok(written.has('available'), 'scan found no pool writer — the harness is broken, not the code');
  assert.ok(written.has('owned'));
  const undeclared = [...written.keys()].filter(state => !NATIVE_VERIFICATION_POOL_STATES.includes(state));
  assert.deepEqual(undeclared, [], `pool writes states no vocabulary declares: ${undeclared.join(', ')}`);
});

test('worktree_run_lifecycle writes only states RUN_LIFECYCLE_STATES declares', () => {
  const declared = Object.values(RUN_LIFECYCLE_STATES);
  const written = writtenStateLiterals('worktree_run_lifecycle');
  const undeclared = [...written.keys()].filter(state => !declared.includes(state));
  assert.deepEqual(undeclared, [], `lifecycle writes states no vocabulary declares: ${undeclared.join(', ')}`);
});

test('the drift scan DETECTS a writer the vocabulary does not declare', () => {
  // A green vocabulary test is worthless unless it can go red. Drift is
  // simulated on a fixture rather than the repo so the guard cannot rot into
  // "passes because it never found anything".
  const dir = mkdtempSync(join(TEST_ROOT, 'drift-'));
  try {
    writeFileSync(join(dir, 'drifted.js'), [
      "db.prepare(`UPDATE worktree_dependency_pool SET state = 'quarantined', updated_at = ? WHERE slug = ?`);",
      "db.prepare(\"UPDATE worktree_dependency_pool SET state = 'available' WHERE slug = ?\");",
    ].join('\n'));
    const written = writtenStateLiterals('worktree_dependency_pool', dir);
    assert.deepEqual([...written.keys()].sort(), ['available', 'quarantined']);
    assert.deepEqual(
      [...written.keys()].filter(state => !NATIVE_VERIFICATION_POOL_STATES.includes(state)),
      ['quarantined'],
      'an undeclared pool state must be reported',
    );

    // And the scan must not credit a table with the NEXT statement's writes:
    // that spill is what made the first draft of this guard report two false
    // drifts in supersede-disposition.js and terminal-verdict-slot-release.js.
    writeFileSync(join(dir, 'adjacent.js'), [
      "db.prepare(`UPDATE worktree_dependency_pool SET state = 'owned' WHERE slug = ?`);",
      "db.prepare(`UPDATE worktree_run_lifecycle SET state = 'cleaned' WHERE queue_row_id = ?`);",
    ].join('\n'));
    assert.deepEqual([...writtenStateLiterals('worktree_run_lifecycle', dir).keys()], ['cleaned']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('every state list applied to a table is drawn from that table\'s own vocabulary', () => {
  const declared = Object.values(RUN_LIFECYCLE_STATES);
  const strayed = SWEEP_CANDIDATE_STATES.filter(state => !declared.includes(state));
  assert.deepEqual(strayed, [], 'SWEEP_CANDIDATE_STATES drifted off RUN_LIFECYCLE_STATES');
  // The two vocabularies must stay disjoint enough that a pool state can never
  // be mistaken for a lifecycle state and quietly match nothing.
  const poolOnly = NATIVE_VERIFICATION_POOL_STATES.filter(state => !declared.includes(state));
  assert.ok(poolOnly.length > 0, 'the pool vocabulary is not the lifecycle vocabulary');
  assert.deepEqual(
    SWEEP_CANDIDATE_STATES.filter(state => poolOnly.includes(state)),
    [],
    'a lifecycle state list must never contain a pool-only state',
  );
});
