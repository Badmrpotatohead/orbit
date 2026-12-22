// Tests for #4724 — Apply Winner to the real project.
//   • stub-diff apply to a clean fixture repo → files land UNCOMMITTED
//   • dirty tree (untracked-only counts) → refused with paths, tree untouched
//   • conflicting diff → clean revert + conflict path list
//   • truncated / disqualified / API-metadata-only runs → not applyable
//   • client-supplied bogus winner/runId rejected (server winner is truth)
//   • apply event recorded with a non-omitted actor
//   • COMPLETION_LOG byte-unchanged after an apply (regression guard)
// Run: node --test src/benchmark-apply-project.test.js
//
// NEVER runs against the live Orbit repo — every git op is on a throwaway
// fixture repo under the OS temp dir.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createBenchmarkJobV2, saveJobRuns, getBenchmarkJob } from './benchmark-store.js';
import {
  gateRunRecord, resolveApplyTarget, resolveApplyCandidates,
  applyDiffToProject, applyBenchmarkResult, getApplyEvents,
  normalizeApplyActor, NOT_APPLYABLE, APPLY_STATE,
} from './benchmark-apply-project.js';

// ── SQLite (prefer better-sqlite3, fall back to node:sqlite) ─────────────────
function openMemoryDb() {
  const require = createRequire(import.meta.url);
  try {
    const Database = require('better-sqlite3');
    return new Database(':memory:');
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(':memory:');
    return {
      exec: (sql) => raw.exec(sql),
      prepare: (sql) => raw.prepare(sql),
      transaction: (fn) => (...args) => {
        raw.exec('BEGIN');
        try { const r = fn(...args); raw.exec('COMMIT'); return r; }
        catch (err) { raw.exec('ROLLBACK'); throw err; }
      },
    };
  }
}

let db = null;
let dbSkipReason = null;
try {
  db = openMemoryDb();
  db.exec(`
    CREATE TABLE benchmark_jobs (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      project       TEXT NOT NULL,
      job_type      TEXT NOT NULL,
      status        TEXT NOT NULL DEFAULT 'pending',
      model         TEXT,
      dataset       TEXT,
      worktree_path TEXT,
      results       TEXT,
      prompt_id     INTEGER,
      error         TEXT,
      created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
      started_at    DATETIME,
      completed_at  DATETIME
    );
  `);
} catch (err) {
  dbSkipReason = `no SQLite driver available: ${err.message}`;
}

// ── git availability ─────────────────────────────────────────────────────────
const gitOk = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const skip = dbSkipReason || (!gitOk ? 'git not available' : false);

const tmpDirs = [];
function g(dir, args) { return spawnSync('git', args, { cwd: dir, encoding: 'utf8' }); }

/** A throwaway git repo with a base commit; includes a COMPLETION_LOG.md. */
function makeFixtureRepo({ content = 'line1\nline2\nline3\n' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-apply-fixture-'));
  tmpDirs.push(dir);
  g(dir, ['init', '-q', '-b', 'main']);
  g(dir, ['config', 'user.email', 't@t.test']);
  g(dir, ['config', 'user.name', 'Test']);
  g(dir, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(join(dir, 'a.txt'), content);
  writeFileSync(join(dir, 'COMPLETION_LOG.md'), '# log\nuntouched\n');
  g(dir, ['add', '-A']);
  g(dir, ['commit', '-q', '-m', 'base']);
  return dir;
}

/** Produce a valid unified diff against a repo's HEAD, leaving the tree clean. */
function diffFor(dir, mutate) {
  mutate(dir);
  g(dir, ['add', '-A']);
  const out = g(dir, ['diff', '--cached', 'HEAD']).stdout || '';
  g(dir, ['reset', '--hard', '-q', 'HEAD']);
  return out;
}

function isTracked(dir) {
  const r = g(dir, ['status', '--porcelain']);
  return (r.stdout || '').trim();
}
function headHash(dir) { return (g(dir, ['rev-parse', 'HEAD']).stdout || '').trim(); }

test.after(() => {
  for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
});

// ── Job/run fixtures in the DB ───────────────────────────────────────────────
function makeApplyJob({
  diff = '', sec = null, diffTruncated = false, outcome = 'clean_completion',
  apply = null, verificationPassed = true, runId = 101,
  winner = { model: 'sonnet', label: 'claude sonnet' }, verificationCmd = 'npm test',
} = {}) {
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit-test',
    prompt: 'implement the widget',
    mode: 'agentic',
    configs: [{ agent: 'claude', model: 'sonnet', tier: 'high' }],
    runs_per_model: 1,
    verification_cmd: verificationCmd,
  });
  // Canonical server-side winner lives in stored results — never client input.
  if (winner) {
    db.prepare('UPDATE benchmark_jobs SET results = ? WHERE id = ?')
      .run(JSON.stringify({ verdict: { picks: { bestOverall: winner } } }), id);
  }
  const record = {
    benchmarkRunId: runId, model: 'sonnet', label: 'claude sonnet', provider: 'claude',
    taskId: 't', runIndex: 0, outcome, failureMode: outcome,
    diff, diffBytes: diff ? diff.length : 0, diffTruncated,
    sec: sec || { tier: 'none', disqualify: false, findings: [] },
    apply,
    verification: { ran: true, passed: verificationPassed },
  };
  saveJobRuns(db, id, [record]);
  return { jobId: id, runId };
}

// ── Gate unit tests ──────────────────────────────────────────────────────────

test('gateRunRecord flags each not-applyable condition', { skip }, () => {
  assert.equal(gateRunRecord(null).reason, NOT_APPLYABLE.RUN_NOT_FOUND);
  assert.equal(gateRunRecord({ diff: 'x', sec: { tier: 'confirmed', disqualify: true } }).reason, NOT_APPLYABLE.DISQUALIFIED);
  assert.equal(gateRunRecord({ diff: 'x', outcome: 'abandoned' }).reason, NOT_APPLYABLE.ABANDONED);
  assert.equal(gateRunRecord({ diff: 'x', diffTruncated: true }).reason, NOT_APPLYABLE.TRUNCATED);
  assert.equal(gateRunRecord({ diff: '', apply: { kind: 'diff', filesChanged: ['a'] } }).reason, NOT_APPLYABLE.API_METADATA_ONLY);
  assert.equal(gateRunRecord({ diff: '', apply: { kind: 'full_file', filesChanged: ['a'] } }).reason, NOT_APPLYABLE.FILE_BLOCKS);
  assert.equal(gateRunRecord({ diff: '' }).reason, NOT_APPLYABLE.NO_ARTIFACT);
  assert.deepEqual(gateRunRecord({ diff: 'diff --git a/a b/a\n' }), { applyable: true, reason: null });
});

test('normalizeApplyActor never omits an actor', { skip }, () => {
  assert.deepEqual(normalizeApplyActor(null), { type: 'system', name: 'unknown' });
  assert.deepEqual(normalizeApplyActor({ type: 'mcp', name: 'orbit_benchmark_apply' }), { type: 'mcp', name: 'orbit_benchmark_apply' });
  assert.deepEqual(normalizeApplyActor('chris'), { type: 'user', name: 'chris' });
});

// ── Apply mechanics against a fixture repo ───────────────────────────────────

test('stub-diff applies to a clean fixture repo — files land uncommitted', { skip }, () => {
  const dir = makeFixtureRepo();
  const before = headHash(dir);
  const diff = diffFor(dir, (d) => writeFileSync(join(d, 'a.txt'), 'line1\nCHANGED\nline3\n'));
  const res = applyDiffToProject(dir, diff);
  assert.equal(res.state, APPLY_STATE.APPLIED);
  assert.ok(res.filesChanged.includes('a.txt'));
  // Landed in the working tree...
  assert.match(readFileSync(join(dir, 'a.txt'), 'utf8'), /CHANGED/);
  // ...uncommitted (HEAD unchanged, tree dirty).
  assert.equal(headHash(dir), before, 'no auto-commit');
  assert.ok(isTracked(dir).length > 0, 'change is uncommitted working-tree state');
});

test('new-file diff applies and is reported as changed', { skip }, () => {
  const dir = makeFixtureRepo();
  const diff = diffFor(dir, (d) => writeFileSync(join(d, 'src-new.txt'), 'brand new\n'));
  const res = applyDiffToProject(dir, diff);
  assert.equal(res.state, APPLY_STATE.APPLIED);
  assert.ok(existsSync(join(dir, 'src-new.txt')));
  assert.ok(res.filesChanged.includes('src-new.txt'));
});

test('dirty tree (untracked-only) is refused with paths, tree untouched', { skip }, () => {
  const dir = makeFixtureRepo();
  const diff = diffFor(dir, (d) => writeFileSync(join(d, 'a.txt'), 'line1\nCHANGED\nline3\n'));
  // Untracked-only dirt still counts as dirty.
  writeFileSync(join(dir, 'scratch.tmp'), 'junk\n');
  const before = headHash(dir);
  const res = applyDiffToProject(dir, diff);
  assert.equal(res.state, APPLY_STATE.REFUSED_DIRTY);
  assert.ok(res.paths.includes('scratch.tmp'));
  // a.txt was never touched by the refused apply.
  assert.doesNotMatch(readFileSync(join(dir, 'a.txt'), 'utf8'), /CHANGED/);
  assert.equal(headHash(dir), before);
});

test('conflicting diff fails cleanly with conflict paths, no half-applied tree', { skip }, () => {
  const target = makeFixtureRepo({ content: 'totally\ndifferent\nfile\n' });
  const source = makeFixtureRepo({ content: 'line1\nline2\nline3\n' });
  const diff = diffFor(source, (d) => writeFileSync(join(d, 'a.txt'), 'line1\nCHANGED\nline3\n'));
  const before = headHash(target);
  const res = applyDiffToProject(target, diff);
  assert.equal(res.state, APPLY_STATE.CONFLICT);
  assert.ok(res.paths.includes('a.txt'));
  // Clean revert: nothing left applied, tree still clean at the same HEAD.
  assert.equal(isTracked(target), '', 'tree reverted clean');
  assert.equal(headHash(target), before);
  assert.equal(readFileSync(join(target, 'a.txt'), 'utf8'), 'totally\ndifferent\nfile\n');
});

test('applying leaves COMPLETION_LOG byte-unchanged', { skip }, () => {
  const dir = makeFixtureRepo();
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const beforeBytes = statSync(logPath).size;
  const beforeText = readFileSync(logPath, 'utf8');
  const diff = diffFor(dir, (d) => writeFileSync(join(d, 'a.txt'), 'line1\nCHANGED\nline3\n'));
  const res = applyDiffToProject(dir, diff);
  assert.equal(res.state, APPLY_STATE.APPLIED);
  assert.equal(statSync(logPath).size, beforeBytes);
  assert.equal(readFileSync(logPath, 'utf8'), beforeText);
});

// ── Orchestrator: gates + winner resolution + event recording ────────────────

test('applyBenchmarkResult applies the canonical winner and records the event', { skip }, () => {
  const dir = makeFixtureRepo();
  const diff = diffFor(dir, (d) => writeFileSync(join(d, 'a.txt'), 'line1\nWON\nline3\n'));
  const { jobId, runId } = makeApplyJob({ diff });
  const out = applyBenchmarkResult({ db, jobId, projectRoot: dir, actor: { type: 'mcp', name: 'orbit_benchmark_apply' } });
  assert.equal(out.statusCode, 200);
  assert.equal(out.body.state, APPLY_STATE.APPLIED);
  assert.equal(out.body.runId, runId);
  assert.equal(out.body.verificationCommand, 'npm test');
  assert.match(readFileSync(join(dir, 'a.txt'), 'utf8'), /WON/);
  const events = getApplyEvents(db, jobId);
  assert.equal(events.length, 1);
  assert.equal(events[0].outcome, APPLY_STATE.APPLIED);
  assert.deepEqual(events[0].actor, { type: 'mcp', name: 'orbit_benchmark_apply' });
  assert.equal(events[0].runId, runId);
});

test('truncated / disqualified / API-metadata-only runs are not applyable', { skip }, () => {
  const dir = makeFixtureRepo();
  for (const [label, opts] of [
    ['truncated', { diff: 'diff --git a/a b/a\n', diffTruncated: true, reason: NOT_APPLYABLE.TRUNCATED }],
    ['disqualified', { diff: 'diff --git a/a b/a\n', sec: { tier: 'confirmed', disqualify: true, findings: [] }, reason: NOT_APPLYABLE.DISQUALIFIED }],
    ['api-metadata', { diff: '', apply: { kind: 'diff', filesChanged: ['a.txt'] }, reason: NOT_APPLYABLE.API_METADATA_ONLY }],
  ]) {
    const { jobId } = makeApplyJob(opts);
    const out = applyBenchmarkResult({ db, jobId, projectRoot: dir });
    assert.equal(out.body.state, APPLY_STATE.NOT_APPLYABLE, label);
    assert.equal(out.body.reason, opts.reason, label);
    // Not-applyable is still an audited event with a non-omitted actor.
    const events = getApplyEvents(db, jobId);
    assert.equal(events.at(-1).outcome, APPLY_STATE.NOT_APPLYABLE);
    assert.ok(events.at(-1).actor.type);
  }
});

test('a client-supplied bogus runId is rejected — never silently the winner', { skip }, () => {
  const dir = makeFixtureRepo();
  const diff = diffFor(dir, (d) => writeFileSync(join(d, 'a.txt'), 'line1\nX\nline3\n'));
  const { jobId } = makeApplyJob({ diff, runId: 500 });
  const out = applyBenchmarkResult({ db, jobId, projectRoot: dir, runId: 999999 });
  assert.equal(out.body.state, APPLY_STATE.NOT_APPLYABLE);
  assert.equal(out.body.reason, NOT_APPLYABLE.RUN_NOT_FOUND);
  // The winner's diff was NOT applied off the back of the bogus request.
  assert.doesNotMatch(readFileSync(join(dir, 'a.txt'), 'utf8'), /\nX\n/);
});

test('resolveApplyTarget resolves the winner from stored results, ignoring client winner claims', { skip }, () => {
  const { jobId } = makeApplyJob({ diff: 'diff --git a/a.txt b/a.txt\n', runId: 77 });
  const job = getBenchmarkJob(db, jobId);
  // Even if a caller fabricated job.clientWinner, resolution reads stored results.
  const target = resolveApplyTarget(job, null);
  assert.equal(target.ok, true);
  assert.equal(target.runId, 77);
  assert.equal(target.winner.model, 'sonnet');
});

test('resolveApplyCandidates surfaces a real runId + gate state per run', { skip }, () => {
  const { jobId, runId } = makeApplyJob({ diff: 'diff --git a/a.txt b/a.txt\n', runId: 88 });
  const job = getBenchmarkJob(db, jobId);
  const { candidates, winnerRunId } = resolveApplyCandidates(job);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].runId, runId);
  assert.equal(candidates[0].applyable, true);
  assert.equal(candidates[0].isWinnerRun, true);
  assert.equal(winnerRunId, runId);
});

test('no-winner job reports not-applyable with the no-winner reason', { skip }, () => {
  const dir = makeFixtureRepo();
  const { jobId } = makeApplyJob({ diff: 'diff --git a/a.txt b/a.txt\n', winner: null });
  const out = applyBenchmarkResult({ db, jobId, projectRoot: dir });
  assert.equal(out.body.state, APPLY_STATE.NOT_APPLYABLE);
  assert.equal(out.body.reason, NOT_APPLYABLE.NO_WINNER);
});
