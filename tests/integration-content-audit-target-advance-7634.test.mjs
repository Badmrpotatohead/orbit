// #7634 — a target merely advancing (an ordinary push to master) used to mark
// EVERY finished row stale, because staleForKnownTarget compared target_hash
// alone. This suite is the failing-first regression: against the pre-fix
// predicate every one of these assertions about MERGED rows being skipped
// fails (they'd all be re-checked and re-spawn Git), and the revert backstop
// and updated_at-quiet assertions have no equivalent in the pre-fix code at
// all (queue.js's prompts_updated_at trigger was unconditional).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  INTEGRATION_CONTENT_STATES,
  runIntegrationContentAudit,
} from '../src/integration-content-audit.js';
import { git, spawnGit } from './helpers/git.mjs';

const scratch = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
const fixtureRoot = mkdtempSync(join(scratch, 'integration-content-7634-'));
after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

function write(name, value) {
  writeFileSync(join(fixtureRoot, name), value, 'utf8');
}
function commit(subject) {
  git(fixtureRoot, ['add', '.']);
  git(fixtureRoot, ['commit', '-m', subject]);
  return git(fixtureRoot, ['rev-parse', 'HEAD']);
}

git(fixtureRoot, ['init', '-b', 'master']);
git(fixtureRoot, ['config', 'user.name', 'Orbit Test']);
git(fixtureRoot, ['config', 'user.email', 'orbit-test@example.invalid']);
write('base.txt', 'base\n');
const base = commit('base');

// Row A's owned commit — cherry-picked onto master (rewritten hash), so
// content replay proves it MERGED at target H1.
git(fixtureRoot, ['switch', '-c', 'run/q-a']);
write('a.txt', 'a-content\n');
const ownedA = commit('[Orbit] Prompt #A — implementation');
git(fixtureRoot, ['switch', 'master']);
git(fixtureRoot, ['cherry-pick', ownedA]);
const targetH1 = git(fixtureRoot, ['rev-parse', 'master']);

// Row B's owned commit is never integrated anywhere — stays UNMERGED/target-
// dependent across the whole test.
git(fixtureRoot, ['switch', '-c', 'run/q-b', base]);
write('b.txt', 'b-content\n');
const ownedB = commit('[Orbit] Prompt #B — implementation');

// Advance master with unrelated work — a normal push, not a revert.
git(fixtureRoot, ['switch', 'master']);
write('unrelated.txt', 'unrelated-1\n');
commit('unrelated advance 1');
const targetH2 = git(fixtureRoot, ['rev-parse', 'master']);

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      status TEXT,
      verdict TEXT,
      completed_at TEXT,
      updated_at TEXT,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT,
      run_commit_hash TEXT,
      integrated_commit_hash TEXT,
      integration_method TEXT,
      integration_content_state TEXT,
      integration_content_checked_at TEXT,
      integration_content_target_ref TEXT,
      integration_content_target_hash TEXT,
      integration_content_input_hash TEXT,
      integration_content_evidence TEXT,
      integration_content_attempts INTEGER,
      integration_content_undetermined_attempts INTEGER,
      integration_content_next_retry_at TEXT,
      integration_content_parked_at TEXT
    );
  `);
  const insert = db.prepare(`
    INSERT INTO prompts (
      id, project, prompt_number, status, verdict, completed_at, updated_at, reported_commit_hash
    ) VALUES (?, 'orbit', ?, 'completed', 'shipped', '2026-09-18T00:00:00.000Z', '2026-09-18T00:00:00.000Z', ?)
  `);
  insert.run(1, 'A', ownedA);
  insert.run(2, 'B', ownedB);
  return db;
}

function testRunGit(counter) {
  return async (cwd, args, options = {}) => {
    counter.count += 1;
    const result = spawnGit(cwd, args, {
      extraEnv: options.env || {},
      spawnOpts: { input: options.input, timeout: options.timeout, maxBuffer: 16 * 1024 * 1024 },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error };
  };
}

test('a MERGED row is not re-checked when the target merely advances; unrelated unmerged content is skipped too', async () => {
  const db = createDb();
  try {
    const counter = { count: 0 };
    git(fixtureRoot, ['update-ref', 'refs/remotes/origin/master', targetH1]);
    const baseline = await runIntegrationContentAudit({
      db,
      projects: { orbit: { path: fixtureRoot, canonicalBranch: 'master' } },
      force: true,
      targetHeads: { orbit: targetH1 },
      runGit: testRunGit(counter),
      now: () => '2026-09-18T01:00:00.000Z',
    });
    assert.deepEqual(baseline.tally, { merged: 1, unmerged: 1, undetermined: 0 });
    const rowA = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
    const rowB = db.prepare('SELECT * FROM prompts WHERE id = 2').get();
    assert.equal(rowA.integration_content_state, INTEGRATION_CONTENT_STATES.MERGED);
    assert.equal(rowB.integration_content_state, INTEGRATION_CONTENT_STATES.UNMERGED);

    // Master now advances (targetH1 -> targetH2) with unrelated work — the
    // exact "target-advanced" event that used to mark every finished row
    // stale via target_hash comparison alone.
    git(fixtureRoot, ['update-ref', 'refs/remotes/origin/master', targetH2]);
    const afterAdvanceCount = counter.count;
    const advanced = await runIntegrationContentAudit({
      db,
      projects: { orbit: { path: fixtureRoot, canonicalBranch: 'master' } },
      checkTargets: true,
      runGit: testRunGit(counter),
      now: () => '2026-09-18T02:00:00.000Z',
    });
    const checkedIds = new Set(advanced.results.map(r => r.queueRowId));
    assert.equal(checkedIds.has(1), false, 'MERGED row A must not be re-checked on a plain target advance');
    assert.equal(checkedIds.has(2), false, 'unrelated advance must skip UNMERGED row B');
    assert.equal(advanced.skipped.paths, 1);
    assert.ok(counter.count - afterAdvanceCount < 10,
      `advance pass should spawn a small, bounded number of git calls, got ${counter.count - afterAdvanceCount}`);

    const rowAAfter = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
    assert.equal(rowAAfter.integration_content_target_hash, targetH1,
      'skipped row keeps its previously-proven target hash rather than being silently touched');
    assert.equal(rowAAfter.updated_at, rowA.updated_at, 'skipped row is not written at all');

    const rowBAfter = db.prepare('SELECT * FROM prompts WHERE id = 2').get();
    assert.equal(rowBAfter.integration_content_target_hash, targetH1,
      'path-skipped row retains its last evidence target');

    // A net tree diff would hide these intervening touches. The commit range
    // must keep this row eligible even though b.txt ends up absent again.
    write('b.txt', 'temporary unrelated content\n');
    commit('touch b temporarily');
    git(fixtureRoot, ['rm', 'b.txt']);
    const targetWithRevert = commit('remove temporary b');
    git(fixtureRoot, ['update-ref', 'refs/remotes/origin/master', targetWithRevert]);
    const touched = await runIntegrationContentAudit({
      db, projects: { orbit: { path: fixtureRoot, canonicalBranch: 'master' } },
      checkTargets: true, runGit: testRunGit(counter),
      now: () => '2026-09-18T03:00:00.000Z',
    });
    assert.equal(touched.results.some(row => row.queueRowId === 2), true,
      'intervening path touches must not be lost through net-diff cancellation');
  } finally {
    db.close();
  }
});

test('revertBackstopLimit force-rechecks the most recent MERGED rows and catches a revert', async () => {
  const db = createDb();
  try {
    const counter = { count: 0 };
    git(fixtureRoot, ['update-ref', 'refs/remotes/origin/master', targetH1]);
    await runIntegrationContentAudit({
      db,
      projects: { orbit: { path: fixtureRoot, canonicalBranch: 'master' } },
      force: true,
      targetHeads: { orbit: targetH1 },
      runGit: testRunGit(counter),
      now: () => '2026-09-18T01:00:00.000Z',
    });
    assert.equal(db.prepare('SELECT integration_content_state FROM prompts WHERE id = 1').get().integration_content_state,
      INTEGRATION_CONTENT_STATES.MERGED);

    // Simulate a revert: master is force-moved back to a tree that no longer
    // contains row A's content (targetH1 without the cherry-pick).
    git(fixtureRoot, ['switch', 'master']);
    git(fixtureRoot, ['reset', '--hard', base]);
    write('unrelated.txt', 'unrelated-after-revert\n');
    commit('unrelated advance after revert');
    const targetH3 = git(fixtureRoot, ['rev-parse', 'master']);
    assert.notEqual(targetH3, targetH1);
    git(fixtureRoot, ['update-ref', 'refs/remotes/origin/master', targetH3]);

    // Without the backstop, the (now content-absent) MERGED row stays trusted.
    const noBackstop = await runIntegrationContentAudit({
      db,
      projects: { orbit: { path: fixtureRoot, canonicalBranch: 'master' } },
      checkTargets: true,
      runGit: testRunGit(counter),
      now: () => '2026-09-18T02:00:00.000Z',
    });
    assert.equal(noBackstop.results.some(r => r.queueRowId === 1), false,
      'without revertBackstopLimit, a revert of a MERGED row is not caught');

    // The bounded backstop forces row A back into the check.
    const withBackstop = await runIntegrationContentAudit({
      db,
      projects: { orbit: { path: fixtureRoot, canonicalBranch: 'master' } },
      checkTargets: true,
      revertBackstopLimit: 10,
      runGit: testRunGit(counter),
      now: () => '2026-09-18T03:00:00.000Z',
    });
    const rowAResult = withBackstop.results.find(r => r.queueRowId === 1);
    assert.ok(rowAResult, 'revertBackstopLimit must force row A back into the check');
    assert.notEqual(rowAResult.state, INTEGRATION_CONTENT_STATES.MERGED,
      'the reverted row is no longer reported as merged');
    const rowAFinal = db.prepare('SELECT integration_content_state FROM prompts WHERE id = 1').get();
    assert.notEqual(rowAFinal.integration_content_state, INTEGRATION_CONTENT_STATES.MERGED);
  } finally {
    db.close();
  }
});

test('an idle pass (no input change, no target movement, no backstop) touches nothing', async () => {
  const db = createDb();
  try {
    const counter = { count: 0 };
    git(fixtureRoot, ['update-ref', 'refs/remotes/origin/master', targetH2]);
    await runIntegrationContentAudit({
      db,
      projects: { orbit: { path: fixtureRoot, canonicalBranch: 'master' } },
      force: true,
      targetHeads: { orbit: targetH2 },
      runGit: testRunGit(counter),
      now: () => '2026-09-18T01:00:00.000Z',
    });
    const before = db.prepare('SELECT id, updated_at, integration_content_checked_at FROM prompts ORDER BY id').all();
    const idleCount = counter.count;
    const idle = await runIntegrationContentAudit({
      db,
      projects: { orbit: { path: fixtureRoot, canonicalBranch: 'master' } },
      targetHeads: { orbit: targetH2 },
      runGit: testRunGit(counter),
      now: () => '2026-09-18T01:01:00.000Z',
    });
    assert.equal(idle.results.length, 0);
    assert.ok(counter.count - idleCount <= 2, 'an unchanged idle pass checks the live tip without replay');
    const after_ = db.prepare('SELECT id, updated_at, integration_content_checked_at FROM prompts ORDER BY id').all();
    assert.deepEqual(after_, before, 'idle pass leaves every row byte-identical');
  } finally {
    db.close();
  }
});
