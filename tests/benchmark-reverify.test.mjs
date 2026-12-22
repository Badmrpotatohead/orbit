import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import express from 'express';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from './helpers/git.mjs';

const directory = await mkdtemp(join(tmpdir(), 'orbit-reverify-'));
process.env.ORBIT_CONFIG_DIR = directory;
const { reverifyBenchmarkJob } = await import('../src/benchmark-reverify.js');
const { createBenchmarkJobV2 } = await import('../src/benchmark-store.js');
const { createRunRows, listJobRuns, markRunFinished, markRunStarted } = await import('../src/benchmark-run-store.js');
const { archiveBenchmarkRunDiff, getBenchmarkRunDiff } = await import('../src/benchmark-response-store.js');
const { buildSingleRunReviewPayload } = await import('../src/benchmark-review.js');
const { importSavedReplays } = await import('../src/benchmark-replay.js');
const { defaultRunGitAsync } = await import('../src/worktree-run-isolation.js');
const { mountBenchmarkRoutes } = await import('../src/routes/benchmark.js');

test.after(() => rm(directory, { recursive: true, force: true }));

test('re-checks saved changes against the current replay, preserving earlier verdicts and run evidence', async t => {
  const root = join(directory, 'project');
  const dependencyTarget = join(directory, 'dependencies');
  await mkdir(root);
  await mkdir(dependencyTarget);
  await writeFile(join(dependencyTarget, 'sentinel'), 'shared');
  const repo = (...args) => git(root, args);
  repo('init');
  repo('config', 'user.email', 'reverify@test.local');
  repo('config', 'user.name', 'Reverify Test');
  repo('config', 'core.autocrlf', 'false');
  await writeFile(join(root, 'answer.txt'), 'base\n');
  repo('add', '.');
  repo('commit', '-m', 'base');
  const base = repo('rev-parse', 'HEAD').trim();
  await writeFile(join(root, 'answer.txt'), 'saved\n');
  const patch = repo('diff', '--unified=0', '--', 'answer.txt').trimEnd() + '\n';
  await writeFile(join(root, 'answer.txt'), 'different reference implementation\n');
  await mkdir(join(root, 'tests'));
  const oracle = [
    "import assert from 'node:assert/strict';",
    "import { readFileSync } from 'node:fs';",
    "assert.equal(readFileSync('answer.txt', 'utf8'), 'saved\\n');",
    "assert.equal(process.env.FIXTURE, 'current');",
    "console.log('corrected tests');",
  ].join('\n');
  await writeFile(join(root, 'tests', 'hidden.test.mjs'), oracle);
  repo('add', '.');
  repo('commit', '-m', 'reference');
  const fix = repo('rev-parse', 'HEAD').trim();
  const storage = join(directory, 'benchmark-replays', 'coding');
  await importSavedReplays();
  const replay = { id: 'replay', project: 'fixture', base_commit: base, fix_commit: fix,
    hidden_tests: ['tests/hidden.test.mjs'], verify_command: 'corrected-verifier', verify_env: { FIXTURE: 'current' } };
  await writeFile(join(storage, 'tasks.json'), JSON.stringify([replay]));

  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE benchmark_jobs (id INTEGER PRIMARY KEY, project TEXT, job_type TEXT, status TEXT,
    model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER, error TEXT,
    created_at TEXT, started_at TEXT, completed_at TEXT)`);
  const configs = ['a-flip-to-pass', 'b-flip-to-fail', 'c-never-started', 'd-timeout', 'e-apply-failed',
    'f-no-diff', 'g-truncated', 'h-new-timeout'].map(label => ({ label, model: 'fixture', agent: 'codex', tier: 'low' }));
  const job = createBenchmarkJobV2(db, {
    ...replay, mode: 'agentic', replay_id: replay.id, fix_commit: base,
    verify_command: 'old-verifier', prompt: 'Change the answer', configs,
  });
  const ids = createRunRows(db, job.id, configs, 1);
  const [flipToPass, flipToFail, neverStarted, timeout, applyFailed, noDiff, truncated, newTimeout] = ids;
  const artifacts = [{ kind: 'agent-transcript', transcript: 'original transcript' },
    { kind: 'verification-output', lines: ['original output'] }];
  for (const id of ids) {
    const passed = id === flipToFail;
    if (id !== neverStarted) markRunStarted(db, id);
    markRunFinished(db, id, {
      status: id === neverStarted ? 'abandoned' : passed ? 'done' : 'failed',
      failureMode: id === timeout ? 'stalled_timeout' : passed ? 'clean_completion' : 'verification_failed',
      det: { timeS: 123, tokIn: 456, tokOut: 789, imputedUSD: 1,
        verify: { ran: true, passed, timedOut: id === timeout, exitCode: passed ? 0 : 1 } },
      artifacts,
    });
    if (id !== noDiff) archiveBenchmarkRunDiff(db, id, id === applyFailed ? patch.replaceAll('answer.txt', 'missing.txt') : patch,
      { baseCommit: base, capturedTruncated: id === truncated });
  }
  db.prepare("UPDATE benchmark_jobs SET status = 'completed' WHERE id = ?").run(job.id);
  const originals = new Map(listJobRuns(db, job.id).map(run => [run.id, run]));
  const checked = [];
  const runGit = async (cwd, args, options) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      await assert.rejects(readFile(join(checked.at(-1)?.path || root, 'node_modules', 'sentinel')), { code: 'ENOENT' });
    }
    return defaultRunGitAsync(cwd, args, options);
  };
  const options = { db, jobId: job.id, reason: 'Corrected harness', projectRoot: root, runGit };
  const runVerificationFn = async (path, command, opts) => {
    checked.push({ path, id: opts.runId });
    assert.equal(command, 'corrected-verifier');
    assert.equal(opts.env.FIXTURE, 'current');
    assert.equal(await readFile(join(path, 'answer.txt'), 'utf8'), 'saved\n');
    assert.equal(await readFile(join(path, 'tests', 'hidden.test.mjs'), 'utf8'), oracle);
    await symlink(dependencyTarget, join(path, 'node_modules'), 'junction');
    const passed = opts.runId === flipToPass;
    return { ran: true, passed, timedOut: opts.runId === newTimeout, exitCode: passed ? 0 : 1,
      outputTail: 'latest output\n/Users/reverify-private/log.txt\n' };
  };
  const first = reverifyBenchmarkJob({ ...options, runVerificationFn });
  await assert.rejects(reverifyBenchmarkJob(options), { statusCode: 409 });
  const { rows } = await first;
  assert.deepEqual(checked.map(entry => entry.id), [flipToPass, flipToFail, newTimeout]);
  assert.deepEqual(rows.map(row => row.runId), ids);
  assert.equal(rows[0].after.passed, true);
  assert.equal(rows[1].after.passed, false);
  assert.match(rows[2].skipped, /never started/);
  assert.match(rows[3].skipped, /timed out/);
  assert.match(rows[4].apply_failed, /missing\.txt/);
  assert.equal(rows[4].after, undefined);
  assert.equal(rows[4].skipped, undefined);
  assert.match(rows[5].skipped, /No stored diff/);
  assert.match(rows[6].skipped, /truncated/);
  assert.equal(rows[7].after.timedOut, true);
  assert.equal(rows[7].after.passed, false);
  const runs = new Map(listJobRuns(db, job.id).map(run => [run.id, run]));
  for (const [id, passed, status, failureMode] of [
    [flipToPass, true, 'done', 'clean_completion'], [flipToFail, false, 'failed', 'verification_failed'],
    [newTimeout, false, 'failed', 'stalled_timeout'],
  ]) {
    const run = runs.get(id);
    assert.equal(run.det.verify.passed, passed);
    assert.equal(run.det.verify.fixCommit, fix);
    assert.equal(run.det.verify.reason, 'Corrected harness');
    assert.equal(run.det.verify.outputTail[0], 'latest output');
    assert.match(run.det.verify.outputTail[1], /\[REDACTED:user-home\]/);
    assert.equal(run.status, status);
    assert.equal(run.failureMode, failureMode);
    assert.equal(run.finishedAt, originals.get(id).finishedAt);
    assert.deepEqual(run.artifacts, artifacts);
    assert.equal(run.det.tokOut, 789);
    assert.equal(run.det.imputedUSD, 1);
    assert.equal(run.det.timeS, 123);
    assert.equal(getBenchmarkRunDiff(db, id).content, patch);
    assert.equal(run.det.verifyHistory.length, 1);
    assert.equal(run.det.verifyHistory[0].passed, originals.get(id).det.verify.passed);
    assert.deepEqual(run.det.verifyHistory[0].outputTail, ['original output']);
    assert.equal(run.det.verifyHistory[0].fixCommit, base);
  }
  for (const id of [neverStarted, timeout, applyFailed, noDiff, truncated]) assert.deepEqual(runs.get(id), originals.get(id));

  const again = await reverifyBenchmarkJob({ ...options, runVerificationFn, runIds: [flipToPass, newTimeout] });
  assert.equal(again.rows[0].after.passed, true);
  assert.match(again.rows[1].skipped, /timed out/);
  const run = listJobRuns(db, job.id).find(item => item.id === flipToPass);
  assert.deepEqual(run.det.verifyHistory.map(entry => entry.passed), [false, true]);
  const { messages } = buildSingleRunReviewPayload({ job, run });
  assert.ok(messages[0].content.includes(`## Verification outcome\nran=true passed=true timedOut=false exitCode=0\nRe-checked against corrected hidden tests at ${fix}; original outcome: passed=false.`));

  await writeFile(join(storage, 'tasks.json'), JSON.stringify([{ ...replay, verify_command: 'node tests/hidden.test.mjs' }]));
  const app = express();
  mountBenchmarkRoutes(app, {
    getDb: () => db,
    resolveProject: () => ({ project: { path: root } }),
    requireLocalhost: (req, res, next) => req.get('x-remote-fixture') ? res.sendStatus(403) : next(),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/benchmark/jobs/${job.id}/reverify`;
  const body = JSON.stringify({ runIds: [flipToFail], reason: 'Corrected tests through REST' });
  const headers = { 'content-type': 'application/json' };
  const denied = await fetch(url, { method: 'POST', headers: { ...headers, 'x-remote-fixture': '1' }, body });
  assert.equal(denied.status, 403);
  const response = await fetch(url, { method: 'POST', headers, body });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.equal(payload.rows.length, 1);
  assert.equal(payload.rows[0].before.passed, false);
  assert.equal(payload.rows[0].after?.passed, true, JSON.stringify(payload));

  assert.equal(await readFile(join(dependencyTarget, 'sentinel'), 'utf8'), 'shared');
  assert.equal(repo('worktree', 'list', '--porcelain').match(/^worktree /gm).length, 1);
});
