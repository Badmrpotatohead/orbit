import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import express from 'express';
import { EventEmitter } from 'node:events';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'orbit-suite-'));
process.env.ORBIT_CONFIG_DIR = directory;
const { createSuiteController } = await import('../src/benchmark-suites.js');
const { createBenchmarkJobV2, getBenchmarkJob, normalizeAgenticPreflightConfigs } = await import('../src/benchmark-store.js');
const { createRunRows, markRunStarted, markRunFinished, listJobRuns, recordBenchmarkRunReverification } = await import('../src/benchmark-run-store.js');
const { createBenchmarkLifecycle, mountBenchmarkSuiteRoutes } = await import('../src/routes/benchmark.js');
const db = new Database(':memory:');
db.exec(`CREATE TABLE benchmark_jobs(id INTEGER PRIMARY KEY, project TEXT, job_type TEXT, status TEXT,
  model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER, error TEXT,
  created_at TEXT, started_at TEXT, completed_at TEXT)`);
test.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });

const judges = {
  provider: 'openai', model: 'gpt-4o', secondProvider: 'anthropic', secondModel: 'claude-sonnet-4-5',
  consolidatorProvider: 'openai', consolidatorModel: 'gpt-4o-mini'
};
let sequence = 0;
function request(taskCount = 2, modelCount = 4) {
  return {
    idempotencyKey: 'test-' + ++sequence, tasks: ['orbit-6508', 'orbit-8052'].slice(0, taskCount).map(replay_id => ({ project: 'orbit', replay_id })),
    configs: ['a', 'b', 'c', 'd'].slice(0, modelCount).map(label => ({ agent: 'codex', model: label, label })), review: judges
  };
}
async function settled(suites, id) {
  for (let i = 0; i < 200; i++) {
    if (suites.status(id).status !== 'running') break;
    await tick();
  }
  assert.equal(suites.status(id).status, 'completed', JSON.stringify(suites.status(id)));
  return suites.results(id);
}

function harness({ blocked, scenario, reviewFails = false, pause } = {}) {
  const calls = [], checks = [], reviews = [];
  let live = 0, peak = 0;
  const deps = {
    db, normalizeConfigs: normalizeAgenticPreflightConfigs,
    preflight: async (_, configs) => { checks.push(configs.map(c => c.label)); return configs.map(c => c.label === blocked ? 'CLI unavailable' : null); },
    prepareJob: async (_, task, configs) => () => createBenchmarkJobV2(db, { project: task.project, mode: 'agentic', prompt: task.replay_id, configs }).id,
    async launch(id) {
      const job = getBenchmarkJob(db, id);
      calls.push(job.config.configs.map(c => c.label));
      peak = Math.max(peak, ++live);
      await (pause?.() || tick());
      const ids = createRunRows(db, id, job.config.configs, 1);
      for (const [i, runId] of ids.entries()) {
        const what = scenario?.(job.config.configs[i].label, calls.length) || 'pass';
        markRunStarted(db, runId);
        markRunFinished(db, runId, {
          status: what === 'pass' ? 'done' : 'failed', error: what === 'pass' ? null : what,
          failureMode: ({ spawn: 'hard_crash', timeout: 'stalled_timeout', check: 'verification_failed', crash: 'hard_crash', worked: 'hard_crash', delayed: 'hard_crash' })[what] || 'clean_completion',
          det: { timeS: what === 'delayed' ? 120 : 2, diffBytes: 0, agentOutput: what === 'worked', tokIn: 3, tokOut: 4, costUSD: null }, artifacts: what === 'spawn' ? [{ kind: 'agent-transcript', spawnFailure: 'spawn failed' }] : []
        });
      }
      db.prepare("UPDATE benchmark_jobs SET status='completed' WHERE id=?").run(id);
      live--;
    },
    async review(id, spec) {
      assert.deepEqual(spec.review, judges);
      reviews.push(id);
      return reviewFails ? { ok: false, error: 'judge unavailable' } : {
        ok: true, outcomes: listJobRuns(db, id).map(r => ({
          runId: r.id, scorecard: { quality: 85 }, secondScorecard: { quality: 45 }, qualityDisputed: true
        }))
      };
    },
  };
  return { suites: createSuiteController(deps), deps, calls, checks, reviews, peak: () => peak };
}

test('groups, model preflight, idempotency and per-model rollups', async () => {
  const h = harness(), body = request(), { id } = h.suites.create(body);
  assert.equal(h.suites.create(body).id, id);
  assert.throws(() => h.suites.create({ ...body, groupSize: 1 }), /Idempotency/);
  const table = await settled(h.suites, id);
  assert.deepEqual(h.calls, [['a', 'b', 'c'], ['d'], ['a', 'b', 'c'], ['d']]);
  assert.equal(h.peak(), 1);
  assert.equal(h.checks.length, 1);
  assert.equal(table.rows.length, 8);
  assert.equal(table.rollups.length, 4);
  assert.deepEqual(table.rollups[0], { configLabel: 'a', model: 'a', passCount: 2, meanPrimaryQuality: 85, meanSecondQuality: 45, totalTimeS: 4, totalCost: null, cost_status: 'unavailable' });
  const b = harness({ blocked: 'a' }), result = await settled(b.suites, b.suites.create(request()).id);
  assert.deepEqual(b.calls, [['b', 'c', 'd'], ['b', 'c', 'd']]);
  assert.ok(result.rows.filter(r => r.configLabel === 'a').every(r => r.status === 'not_started' && r.reason === 'CLI unavailable'));
});

test('suite results show a corrected verdict on the same attempt without launching or judging again', async () => {
  const h = harness({ scenario: () => 'check' });
  const { id } = h.suites.create(request(1, 1));
  const original = await settled(h.suites, id);
  const [row] = original.rows;
  assert.equal(row.status, 'fail');
  recordBenchmarkRunReverification(db, row.runId, {
    ran: true, passed: true, timedOut: false, exitCode: 0, reverifiedAt: new Date().toISOString(),
    reason: 'Corrected tests',
  });
  const result = h.suites.results(id);
  const [current] = result.rows;
  assert.equal(current.status, 'pass');
  assert.equal(current.attempts[0].note, 're-verified');
  assert.equal(current.attemptCount, 1);
  assert.equal(current.primaryQuality, row.primaryQuality);
  assert.equal(result.rollups[0].passCount, 1);
  assert.equal(h.calls.length, 1);
  assert.equal(h.reviews.length, 1);
});

test('retry budgets, failed checks, operator rerun, history and review failure', async () => {
  for (const [policy, expected] of [[{}, [2, 1, 1]], [{ neverStarted: 0 }, [1, 1, 1]], [{ timeouts: true }, [2, 2, 1]], [{ neverStarted: 3 }, [4, 1, 1]]]) {
    const h = harness({ scenario: label => ({ a: 'spawn', b: 'timeout', c: 'check' })[label] });
    const table = await settled(h.suites, h.suites.create({ ...request(1, 3), retryPolicy: policy }).id);
    assert.deepEqual(table.rows.map(r => r.attemptCount), expected);
    assert.deepEqual(h.checks.slice(1), h.calls.slice(1));
  }
  const h = harness({ scenario: (_, n) => n === 1 ? 'timeout' : 'pass' }), { id } = h.suites.create(request(1, 1));
  assert.equal((await settled(h.suites, id)).rollups[0].passCount, 0);
  h.suites.rerun(id, { replay_id: 'orbit-6508', configLabel: 'a', reason: 'operator requested another run' });
  assert.equal(h.suites.status(id).status, 'running');
  const table = await settled(h.suites, id);
  assert.deepEqual(table.rows[0].attempts.map(a => a.status), ['timeout', 'pass']);
  assert.equal(table.rows[0].requestedReason, 'operator requested another run');
  assert.equal(table.rollups[0].passCount, 1);
  const f = harness({ reviewFails: true });
  assert.equal((await settled(f.suites, f.suites.create(request(1, 1)).id)).rows[0].status, 'review_failed');
  assert.equal(f.reviews.length, 2);
});

test('only short empty crashes retry; a setup failure retries after the first pass', async () => {
  const h = harness({ scenario: label => ({ a: 'crash', b: 'worked', c: 'delayed' })[label] });
  const table = await settled(h.suites, h.suites.create(request(1, 3)).id);
  assert.deepEqual(table.rows.map(row => [row.status, row.attemptCount]), [['not_started', 2], ['fail', 1], ['fail', 1]]);
  const setup = harness();
  const launch = setup.deps.launch;
  let count = 0;
  setup.deps.launch = async (...args) => ++count === 1 ? { error: 'job setup failed' } : launch(...args);
  const suites = createSuiteController(setup.deps);
  const retried = await settled(suites, suites.create(request(2, 1)).id);
  assert.deepEqual(retried.rows[0].attempts.map(a => a.status), ['not_started', 'pass']);
  assert.equal(retried.rows[0].attempts[0].reason, 'job setup failed');
  assert.equal(retried.rows[1].attemptCount, 1);
});

test('parallel launch capacity and requested rerun order', async () => {
  const parallel = harness();
  await settled(parallel.suites, parallel.suites.create({ ...request(), maxParallelJobs: 2 }).id);
  assert.equal(parallel.peak(), 2);
  const h = harness();
  const { id } = h.suites.create(request());
  await tick();
  h.suites.rerun(id, { replay_id: 'orbit-6508', configLabel: 'a', reason: 'repeat now' });
  const table = await settled(h.suites, id);
  assert.deepEqual(h.calls.slice(0, 2), [['a', 'b', 'c'], ['a']]);
  assert.equal(table.rows[0].attemptCount, 2);
});

test('cancel stops launches and startup adopts unfinished groups', async () => {
  let release;
  const h = harness({ pause: () => new Promise(resolve => { release = resolve; }) });
  const { id } = h.suites.create(request());
  await tick();
  assert.equal(h.calls.length, 1);
  h.suites.cancel(id);
  assert.equal(getBenchmarkJob(db, h.suites.status(id).jobIds[0]).cancelRequested, true);
  release(); await tick();
  assert.equal(h.calls.length, 1);
  const live = harness();
  const table = await settled(live.suites, live.suites.create(request()).id);
  const saved = JSON.parse(db.prepare('SELECT state FROM benchmark_suites WHERE id=?').get(table.id).state);
  saved.groups.at(-1).jobId = null; saved.groups.at(-1).results = null;
  db.prepare("UPDATE benchmark_suites SET status='running',state=? WHERE id=?").run(JSON.stringify(saved), table.id);
  const resumed = createSuiteController(live.deps);
  resumed.resume();
  assert.equal((await settled(resumed, table.id)).rows.length, 8);
  assert.equal(live.calls.length, 5);
});

test('REST dryRun executes two saved replays on two models and uses only the suite judges', async t => {
  const lifecycle = createBenchmarkLifecycle({ getDb: () => db, resolveProject: () => ({ project: { path: process.cwd() } }) });
  const app = express(), local = (_req, _res, next) => next();
  mountBenchmarkSuiteRoutes(app, lifecycle.suites(), local, local);
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/api/benchmark/suites';
  const body = request(2, 2);
  body.configs[0].model = 'gpt-4o'; body.configs[1].model = 'gpt-4o-mini';
  const created = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, dryRun: true }) });
  assert.equal(created.status, 201);
  const { id } = await created.json();
  let table;
  for (let i = 0; i < 200; i++) {
    table = await (await fetch(url + '/' + id + '/results')).json();
    if (table.status !== 'running') break;
    await delay(25);
  }
  assert.equal(table.status, 'completed', JSON.stringify(lifecycle.suites().status(id)));
  console.table(table.rows.map(({ replay_id, model, status, primaryQuality, secondQuality, inputTokens, outputTokens, timeS, cost, cost_status }) => ({
    replay_id, model, status, primaryQuality, secondQuality, inputTokens, outputTokens, timeS, cost, cost_status
  })));
  assert.equal(table.rows.length, 4);
  for (const r of table.rows) {
    assert.equal(r.status, 'pass', JSON.stringify(r));
    assert.ok(Number.isFinite(r.primaryQuality) && Number.isFinite(r.secondQuality));
  }
  const grades = db.prepare('SELECT evaluator_model,second_evaluator_model FROM benchmark_reviews WHERE job_id IN (SELECT id FROM benchmark_jobs WHERE suite_id=?)').all(id);
  assert.equal(grades.length, 4);
  assert.ok(grades.every(g => g.evaluator_model === judges.model && g.second_evaluator_model === judges.secondModel));
  const passes = db.prepare('SELECT consolidator_model FROM benchmark_review_evaluations WHERE job_id IN (SELECT id FROM benchmark_jobs WHERE suite_id=?)').all(id);
  assert.equal(passes.length, 2);
  assert.ok(passes.every(p => p.consolidator_model === judges.consolidatorModel));
});


test('passing agentic verification saves a bounded redacted tail and BENCH_SCORE in det; spawn errors retain diagnostics', async () => {
  const { executeAgenticUnit, normalizeAgenticOptions } = await import('../src/benchmark-agentic-executor.js');
  const { buildRunDet } = await import('../src/benchmark-runresult.js');
  const { runVerification } = await import('../src/benchmark-verify.js');
  const root = mkdtempSync(join(directory, 'executor-'));
  const marker = { name: 'mutants_killed', value: 7, max: 9 };
  writeFileSync(join(root, 'verify.cjs'), [
    'console.log(' + JSON.stringify('BENCH_SCORE ' + JSON.stringify(marker)) + ');',
    'for (let i = 0; i < 90; i++) console.log(i);',
    'console.log("/Users/private-fixture/work/log");',
  ].join('\n'));
  const config = { label: 'codex', model: 'sample', runner: 'codex', authMode: 'sub' };
  const unit = { jobId: 1, modelIndex: 0, runIndex: 0, config, task: { id: 'test', prompt: 'test', verification: 'node verify.cjs' } };
  const ptyHost = {
    resolveCommand: async () => '/Users/private-fixture/bin/codex',
    async spawnPty({ cwd }) {
      const child = new EventEmitter();
      child._ptyScrollback = () => '';
      child._ptyChild = { write() { } };
      writeFileSync(join(cwd, '.orbit', 'tmp', 'benchmark-answer.json'), JSON.stringify({ done: true, summary: 'finished' }));
      return child;
    },
    killPty: child => child.emit('exit', 0),
  };
  const deps = {
    __internalAgenticTestPath: true, projectRoot: root, contextMode: 'clean', ptyHost, ptyPollMs: 1,
    norm: {}, agentic: normalizeAgenticOptions({}), runVerification,
    createWorktree: async () => ({ ok: true, path: root }), cleanupWorktree: async () => ({ ok: true }),
    runGit: async () => ({ ok: true, stdout: '', stderr: '' })
  };
  const record = await executeAgenticUnit(unit, deps);
  assert.equal(record.verification?.passed, true, record.error);
  assert.deepEqual(buildRunDet(record, { hasVerification: true }).benchScore, marker);
  const { lines } = record.artifacts.find(a => a.kind === 'verification-output');
  assert.equal(lines.length, 60);
  assert.match(lines.at(-1), /REDACTED:user-home/);
  ptyHost.spawnPty = async () => { throw Object.assign(new Error('fixture'), { code: 'EACCES', errno: -13, syscall: 'spawn' }); };
  const failed = await executeAgenticUnit(unit, deps);
  const details = failed.artifacts.find(a => a.spawnFailure)?.spawnFailureDetails;
  assert.equal(details.code, 'EACCES');
  assert.equal(details.errno, -13);
  assert.equal(details.syscall, 'spawn');
  assert.match(details.commandPath, /REDACTED:user-home.*codex/);
  assert.ok(details.cwd);
});
