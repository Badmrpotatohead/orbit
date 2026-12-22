import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { hostname } from 'node:os';
import {
  createBenchmarkJob, createBenchmarkJobV2, getBenchmarkJob, claimBenchmarkJob,
  requestJobCancel, markJobFailed, completeJob, saveJobRuns, prepareBenchmarkRequest,
} from '../src/benchmark-store.js';
import {
  createRunRows, listJobRuns, markRunStarted, markRunVerifying, markRunFinished,
} from '../src/benchmark-run-store.js';
import { runBenchmarkJob } from '../src/benchmark-executor.js';
import { runAgenticBenchmarkJobInternal } from '../src/benchmark-agentic-executor.js';
import { launchBenchmarkJob, settleEndedBenchmarkOwners } from '../src/benchmark-runner.js';
import { createBenchmarkLifecycle } from '../src/routes/benchmark.js';
import { getBenchmarkRunResponse } from '../src/benchmark-response-store.js';
import sharp from 'sharp';
import { EventEmitter } from 'node:events';

const Database = createRequire(import.meta.url)('better-sqlite3');
const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
function fixture(t) {
  const root = mkdtempSync(join(scratch, 'benchmark-7982-'));
  const path = join(root, 'fixture.sqlite');
  const db = new Database(path);
  db.exec(`CREATE TABLE benchmark_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT,
    job_type TEXT, status TEXT, model TEXT, dataset TEXT, worktree_path TEXT, results TEXT,
    prompt_id INTEGER, error TEXT, created_at TEXT, started_at TEXT, completed_at TEXT)`);
  const peer = new Database(path);
  const handles = [peer, db];
  t.after(() => { for (const handle of handles) handle.close(); rmSync(root, { recursive: true, force: true }); });
  return { root, path, db, peer, reopen: () => { const handle = new Database(path); handles.unshift(handle); return handle; } };
}
const input = { project: 'fixture', prompt: 'Return a response.', responseFormat: 'raw',
  configs: [{ provider: 'openai', model: 'test-model' }], goals: ['respond', 'format response', 'retain output'], runs_per_model: 1 };
function barrier() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}
function failingOptions(db, root, extra = {}) {
  return { db, projectRoot: root, dryRun: true, dryRunResponder: () => { throw new Error('fixture failure'); },
    onCorpusRunCompleted: () => {}, ...extra };
}
function successfulOptions(db, root, extra = {}) {
  const worktree = join(root, 'fake-worktree');
  mkdirSync(worktree, { recursive: true });
  const createTemporaryDirectory = async () => {
    const created = await (extra.createWorktree || (() => ({ ok: true, path: worktree })))();
    if (!created?.ok) throw new Error(created?.error || 'fixture temporary directory creation failed');
    mkdirSync(created.path, { recursive: true });
    return created.path;
  };
  return { ...failingOptions(db, root), keepWorktrees: true,
    dryRunResponder: () => ({ text: 'accepted response', usage: { input: 2, output: 3 } }),
    createWorktree: () => ({ ok: true, path: worktree }),
    createTemporaryDirectory,
    cleanupWorktree: () => assert.fail('kept fixture must not be deleted'),
    durableRawResponsesDir: join(root, 'raw'), ...extra };
}

test('concurrent launcher and direct starts across SQLite handles execute and publish once', async t => {
  const { db, peer, root } = fixture(t);
  const id = createBenchmarkJobV2(db, input).id;
  const entered = barrier(); const finish = barrier();
  let calls = 0; let publications = 0;
  const opts = successfulOptions(db, root, {
    dryRunResponder: () => { calls++; return { text: 'one', usage: { input: 2, output: 3 } }; },
    createWorktree: async () => { entered.release(); await finish.promise; return { ok: true, path: join(root, 'fake-worktree') }; },
    onCorpusRunCompleted: () => { publications++; },
  });
  const first = runBenchmarkJob(id, opts);
  await entered.promise;
  const losers = await Promise.all([
    runBenchmarkJob(id, { ...opts, db: peer }),
    launchBenchmarkJob({ ...opts, db: peer, jobId: id }),
  ]);
  assert.ok(losers.every(r => r.started === false));
  assert.equal(calls, 1);
  assert.equal(listJobRuns(peer, id).length, 1);
  finish.release();
  assert.equal((await first).accepted, true);
  assert.equal(publications, 1);
  assert.equal(listJobRuns(db, id)[0].status, 'done');
  assert.equal(getBenchmarkRunResponse(db, listJobRuns(db, id)[0].id, { includeContent: true }).content, 'one');
  assert.equal((await runBenchmarkJob(id, opts)).started, false);
  assert.equal(calls, 1);
});

test('project-scoped keyed creates replay across lifecycle instances and SQLite reopen; conflicts and omitted keys differ', async t => {
  const { db, peer, root, path } = fixture(t);
  let launches = 0;
  const lifecycle = handle => createBenchmarkLifecycle({ getDb: () => handle,
    resolveProject: () => ({ project: { path: root } }), launchBenchmarkJobFn: () => { launches++; return {}; } });
  const a = lifecycle(db); const b = lifecycle(peer);
  const body = { ...input, idempotencyKey: 'same', reviewMode: 'manual' };
  const responses = await Promise.all([a.create(body), b.create(body), a.create(body)]);
  assert.equal(new Set(responses.map(r => r.body.id)).size, 1);
  assert.equal(launches, 1);
  assert.equal(responses.filter(r => r.statusCode === 201).length, 1);
  assert.equal((await b.create({ ...body, prompt: 'changed' })).statusCode, 409);
  assert.equal((await b.create({ ...body, type: 'invalid' })).statusCode, 409);
  assert.notEqual((await b.create({ ...body, idempotencyKey: 'other' })).body.id, responses[0].body.id);
  assert.notEqual((await b.create({ ...body, project: 'another' })).body.id, responses[0].body.id);
  const { idempotencyKey: _key, ...unkeyed } = body;
  assert.notEqual((await a.create(unkeyed)).body.id, (await b.create(unkeyed)).body.id);
  const reopened = new Database(path);
  try { assert.equal((await lifecycle(reopened).create(body)).body.id, responses[0].body.id); }
  finally { reopened.close(); }
  const legacy = { project: 'fixture', idempotencyKey: 'legacy', config: { prompt: 'legacy', provider: 'openai', model: 'test' } };
  assert.equal((await a.create(legacy)).body.id, (await b.create(legacy)).body.id);
  assert.equal((await a.create({ ...body, idempotencyKey: '' })).statusCode, 400);
});

test('persisted pre-start cancellation applies to every executor entry without fan-out or paid work', async t => {
  const { db, root } = fixture(t);
  for (const entry of [runBenchmarkJob, runAgenticBenchmarkJobInternal]) {
    const id = createBenchmarkJobV2(db, input).id;
    requestJobCancel(db, id);
    const result = await entry(id, failingOptions(db, root, { __internalAgenticTestPath: true,
      dryRunResponder: () => assert.fail('cancel bypass'), spawnImpl: () => assert.fail('agent bypass') }));
    assert.equal(result.started, false);
    assert.equal(getBenchmarkJob(db, id).status, 'cancelled');
    assert.equal(listJobRuns(db, id).length, 0);
  }
});

test('cancel during a unit keeps its legitimate completion and skips the next unit', async t => {
  const { db, peer, root } = fixture(t);
  const id = createBenchmarkJobV2(db, { ...input, runs_per_model: 2 }).id;
  db.prepare('UPDATE benchmark_jobs SET config = json_set(config, \'$.max_parallel_runs\', 1) WHERE id = ?').run(id);
  const entered = barrier(); const finish = barrier(); let calls = 0;
  const running = runBenchmarkJob(id, successfulOptions(db, root, {
    dryRunResponder: () => { calls++; return { text: 'completed after cancel', usage: { input: 1, output: 1 } }; },
    createWorktree: async () => { entered.release(); await finish.promise; return { ok: true, path: join(root, 'fake-worktree') }; },
  }));
  await entered.promise;
  requestJobCancel(peer, id);
  finish.release();
  assert.equal((await running).cancelled, true);
  assert.equal(calls, 1);
  assert.deepEqual(listJobRuns(db, id).map(r => r.status), ['done', 'abandoned']);
  assert.equal(getBenchmarkJob(db, id).status, 'cancelled');
});

test('terminal states reject late finishes and starts regardless of artifact shape', t => {
  const { db } = fixture(t);
  const id = createBenchmarkJobV2(db, input).id;
  for (const terminal of ['done', 'failed', 'abandoned']) for (const artifacts of [null, [], [{ path: 'accepted.png' }]]) {
    const [run] = createRunRows(db, id, input.configs, 1);
    if (terminal !== 'abandoned') markRunStarted(db, run);
    assert.equal(markRunFinished(db, run, { status: terminal, failureMode: terminal, error: 'original', artifacts }), true);
    const before = db.prepare('SELECT * FROM benchmark_runs WHERE id = ?').get(run);
    for (const status of ['done', 'failed', 'abandoned']) {
      assert.equal(markRunFinished(db, run, { status, error: 'stale', artifacts }), false);
      assert.equal(markRunStarted(db, run), false);
      assert.equal(markRunVerifying(db, run), false);
      assert.deepEqual(db.prepare('SELECT * FROM benchmark_runs WHERE id = ?').get(run), before);
    }
  }
  const [queued] = createRunRows(db, id, input.configs, 1);
  assert.equal(markRunFinished(db, queued, { status: 'done' }), false);
  assert.throws(() => markRunFinished(db, queued, { status: 'running' }), /invalid terminal/);
});

test('reopened SQLite settles only proven ended owners and preserves results, artifacts and terminal rows', t => {
  const { db, reopen } = fixture(t);
  const id = createBenchmarkJobV2(db, input).id;
  const owner = claimBenchmarkJob(db, id);
  const rows = createRunRows(db, id, input.configs, 4);
  markRunStarted(db, rows[0]);
  markRunFinished(db, rows[0], { status: 'done', artifacts: [{ path: 'kept' }] });
  markRunStarted(db, rows[1]); markRunStarted(db, rows[2]); markRunVerifying(db, rows[2]);
  requestJobCancel(db, id);
  const ended = JSON.stringify({ token: 'ended-owner', pid: 123, host: hostname() });
  db.prepare('UPDATE benchmark_jobs SET execution_owner = ? WHERE id = ?').run(ended, id);
  const peer = reopen();
  assert.deepEqual(settleEndedBenchmarkOwners(peer, { ownerEnded: o => o?.token === 'ended-owner' }).settled, [id]);
  assert.equal(getBenchmarkJob(peer, id).status, 'cancelled');
  assert.deepEqual(listJobRuns(peer, id).map(r => r.status), ['done', 'abandoned', 'abandoned', 'abandoned']);
  assert.deepEqual(listJobRuns(peer, id)[0].artifacts, [{ path: 'kept' }]);
  assert.equal(saveJobRuns(peer, id, [{ stale: true }], owner), false);
  assert.equal(completeJob(peer, id, { stale: true }, { owner }), false);
  assert.equal(markJobFailed(peer, id, 'stale', owner), false);
  assert.equal(markRunFinished(peer, rows[1], { status: 'done', artifacts: null }), false);
  assert.deepEqual(settleEndedBenchmarkOwners(peer, { ownerEnded: () => true }).settled, []);
  const live = createBenchmarkJobV2(db, input).id;
  claimBenchmarkJob(db, live);
  assert.deepEqual(settleEndedBenchmarkOwners(peer).settled, []);
  assert.equal(getBenchmarkJob(peer, live).status, 'running');
  const unknown = createBenchmarkJobV2(db, input).id;
  db.prepare("UPDATE benchmark_jobs SET status = 'running' WHERE id = ?").run(unknown);
  assert.deepEqual(settleEndedBenchmarkOwners(peer).settled, []);
  const preparing = createBenchmarkJobV2(db, input).id;
  prepareBenchmarkRequest(db, preparing);
  assert.equal(claimBenchmarkJob(db, preparing), null);
  db.prepare('UPDATE benchmark_jobs SET execution_owner = ? WHERE id = ?').run(ended, preparing);
  assert.deepEqual(settleEndedBenchmarkOwners(peer, { ownerEnded: o => o?.token === 'ended-owner' }).settled, [preparing]);
  assert.equal(getBenchmarkJob(peer, preparing).status, 'failed');
});

test('legacy multi-task entry creates one distinct row per execution unit', async t => {
  const { db, root } = fixture(t);
  const id = createBenchmarkJob(db, { project: 'fixture', config: { configs: input.configs,
    tasks: [{ id: 'a', prompt: 'one' }, { id: 'b', prompt: 'two' }], runs_per_model: 2 } }).id;
  let calls = 0;
  await runBenchmarkJob(id, failingOptions(db, root, { dryRunResponder: () => { calls++; throw new Error('fixture'); } }));
  assert.equal(calls, 4);
  assert.deepEqual(listJobRuns(db, id).map(r => [r.taskId, r.sampleIndex, r.status]).sort(),
    [['a', 0, 'failed'], ['a', 1, 'failed'], ['b', 0, 'failed'], ['b', 1, 'failed']]);
});

test('a terminal write rejected at a deterministic responder barrier cannot archive, publish or emit completion', async t => {
  const { db, peer, root } = fixture(t);
  const id = createBenchmarkJobV2(db, input).id;
  const entered = barrier(); const finish = barrier(); const events = []; let publications = 0;
  const running = runBenchmarkJob(id, successfulOptions(db, root, {
    dryRunResponder: () => ({ text: 'late', usage: { input: 1, output: 1 } }),
    createWorktree: async () => { entered.release(); await finish.promise; return { ok: true, path: join(root, 'fake-worktree') }; },
    broadcast: e => events.push(e), onCorpusRunCompleted: () => { publications++; },
  }));
  await entered.promise;
  const [row] = listJobRuns(peer, id);
  assert.equal(markRunFinished(peer, row.id, { status: 'abandoned', error: 'authority ended unit' }), true);
  finish.release(); await running;
  assert.equal(listJobRuns(db, id)[0].status, 'abandoned');
  assert.equal(getBenchmarkRunResponse(db, row.id), null);
  assert.equal(existsSync(join(root, 'raw', `run-${row.id}.raw`)), false);
  assert.equal(publications, 0);
  assert.deepEqual(getBenchmarkJob(db, id).runs, []);
  assert.equal(events.filter(e => e.type === 'benchmark:run-update' && ['done', 'failed'].includes(e.status)).length, 0);
});

test('legacy run lifecycle uses the common claim for wait, background, duplicates and persisted cancellation', async t => {
  const { db, peer, root } = fixture(t);
  const entered = barrier(); const finish = barrier(); let calls = 0;
  let running;
  const lifecycle = createBenchmarkLifecycle({ getDb: () => db,
    resolveProject: () => ({ project: { path: root } }),
    launchBenchmarkJobFn: opts => {
      const fake = successfulOptions(db, root, {
        dryRunResponder: () => { calls++; return { text: 'route output', usage: { input: 1, output: 1 } }; },
        createWorktree: async () => { entered.release(); await finish.promise; return { ok: true, path: join(root, 'fake-worktree') }; },
      });
      return running = launchBenchmarkJob({ ...opts, dryRun: true, dryRunResponder: fake.dryRunResponder, executorDeps: fake });
    } });
  const id = createBenchmarkJobV2(db, input).id;
  assert.equal((await lifecycle.run({ jobId: id })).statusCode, 202);
  const acceptedExecution = running;
  await entered.promise;
  assert.equal((await lifecycle.run({ jobId: id, body: { wait: true } })).statusCode, 409);
  requestJobCancel(peer, id);
  finish.release();
  // Await the captured accepted execution, rather than launching another job.
  // The duplicate above replaced the variable, so capture the owning promise first.
  await acceptedExecution;
  assert.equal(calls, 1);
  assert.equal(getBenchmarkJob(db, id).status, 'cancelled');
  const cancelled = createBenchmarkJobV2(db, input).id;
  requestJobCancel(peer, cancelled);
  assert.equal((await lifecycle.run({ jobId: cancelled, body: { wait: true } })).statusCode, 409);
  assert.equal(calls, 1);
  assert.equal((await lifecycle.run({ jobId: 99999 })).statusCode, 404);
  const routes = readFileSync(new URL('../src/routes/benchmark.js', import.meta.url), 'utf8');
  assert.match(routes, /app\.post\('\/api\/benchmark\/jobs\/:id\/run', requireLocalhostForDesktopMutation, express\.json\(\)/);
  assert.match(routes, /helpers\.run\(\{ jobId: req\.params\.id, body: req\.body \}\)/);
});

test('submitted media charges and accepted artifact publication happen once, rejected late writes charge nothing', async t => {
  for (const rejectLateWrite of [false, true]) {
    const { db, peer, root } = fixture(t);
    const id = createBenchmarkJobV2(db, { project: 'fixture', prompt: 'Shapes', type: 'media',
      media: { mediaKind: 'image', prompt: 'Shapes', aspectRatio: '1:1', resolution: '32x32' },
      configs: [{ provider: 'flux-schnell', model: 'flux-schnell' }], runs_per_model: 1 }).id;
    const entered = barrier(); const finish = barrier(); const events = []; let calls = 0; const charges = [];
    const opts = { db, projectRoot: root, artifactBaseDir: root,
      mediaPricingOpts: { priceTable: { 'flux-schnell': { usdPerUnit: 0.01 } } },
      recordMediaUsage: usage => charges.push(usage), broadcast: e => events.push(e),
      reviewOptions: { evaluatorConfig: { dryRun: true, dryRunResponder: () => ({ text: '{}' }) } },
      callGenerator: async ({ outputDir }) => {
        calls++; entered.release(); await finish.promise;
        const filePath = join(outputDir, 'fixture.png');
        await sharp({ create: { width: 32, height: 32, channels: 3, background: '#f09040' } }).png().toFile(filePath);
        return { ok: true, filePath };
      },
    };
    const running = runBenchmarkJob(id, opts);
    await entered.promise;
    assert.equal((await runBenchmarkJob(id, { ...opts, db: peer })).started, false);
    const [row] = listJobRuns(peer, id);
    if (rejectLateWrite) markRunFinished(peer, row.id, { status: 'abandoned', error: 'authority ended unit' });
    finish.release(); await running;
    assert.equal(calls, 1);
    assert.equal(charges.length, rejectLateWrite ? 0 : 1);
    assert.equal(events.filter(e => e.type === 'benchmark:run-update' && ['done', 'failed'].includes(e.status)).length, rejectLateWrite ? 0 : 1);
    assert.equal(listJobRuns(db, id)[0].status, rejectLateWrite ? 'abandoned' : 'done');
    assert.equal(listJobRuns(db, id)[0].artifacts?.length || 0, rejectLateWrite ? 0 : 1);
  }
});

test('an archive failure settles the job and outstanding rows without deleting any worktree', async t => {
  const { db, root } = fixture(t);
  const id = createBenchmarkJobV2(db, input).id;
  const archivePath = join(root, 'not-a-directory');
  writeFileSync(archivePath, 'preserved');
  let publications = 0;
  const result = await runBenchmarkJob(id, successfulOptions(db, root, {
    durableRawResponsesDir: archivePath, onCorpusRunCompleted: () => { publications++; },
  }));
  assert.equal(result.ok, false);
  assert.equal(getBenchmarkJob(db, id).status, 'failed');
  assert.equal(listJobRuns(db, id)[0].status, 'abandoned');
  assert.equal(publications, 0);
  assert.equal(readFileSync(archivePath, 'utf8'), 'preserved');
});

test('concurrent agentic jobs use the same claim and archive one accepted final answer without a CLI', async t => {
  const { db, peer, root } = fixture(t);
  const id = createBenchmarkJobV2(db, { project: 'fixture', type: 'prose', prompt: 'Answer once.',
    mode: 'agentic', contextMode: 'clean', configs: [{ agent: 'claude', model: 'claude-sonnet-5', tier: 'high' }],
    runs_per_model: 1 }).id;
  const entered = barrier(); const finish = barrier(); let calls = 0;
  // #8632: a subscription Claude run is a terminal turn; the answer comes from its answer file.
  const ptyHost = {
    async spawnPty({ cwd }) {
      calls++;
      const child = new EventEmitter();
      child._ptyScrollback = () => '';
      entered.release();
      void finish.promise.then(() => writeFileSync(join(cwd, '.orbit', 'tmp', 'benchmark-answer.json'),
        JSON.stringify({ answer: 'one agent answer' })));
      return child;
    },
    killPty(child) { child.emit('exit', 0); },
  };
  const opts = { db, projectRoot: root, __internalAgenticTestPath: true, ptyHost, ptyPollMs: 10,
    spawnImpl: () => assert.fail('a subscription run must not spawn headless'),
    artifactBaseDir: root, durableRawResponsesDir: join(root, 'raw'), killImpl: () => assert.fail('unexpected kill') };
  const running = runAgenticBenchmarkJobInternal(id, opts);
  await entered.promise;
  assert.equal((await runAgenticBenchmarkJobInternal(id, { ...opts, db: peer })).started, false);
  assert.equal((await runBenchmarkJob(id, { ...opts, db: peer })).started, false);
  assert.equal(listJobRuns(db, id).length, 1);
  finish.release();
  assert.equal((await running).accepted, true);
  const [row] = listJobRuns(db, id);
  assert.equal(row.status, 'done');
  assert.equal(getBenchmarkRunResponse(db, row.id, { includeContent: true }).content, 'one agent answer');
  assert.equal(calls, 1);
});

test('cancellation while a keyed request prepares cannot launch through create or /run', async t => {
  const { db, root } = fixture(t);
  let calls = 0;
  const lifecycle = createBenchmarkLifecycle({ getDb: () => db,
    resolveProject: () => ({ project: { path: root } }),
    launchBenchmarkJobFn: opts => launchBenchmarkJob({ ...opts, dryRun: true,
      dryRunResponder: () => { calls++; throw new Error('must not launch'); } }),
  });
  const pending = lifecycle.create({ ...input, idempotencyKey: 'preparing', reviewMode: 'manual' });
  const { id } = db.prepare("SELECT id FROM benchmark_jobs WHERE request_key = 'preparing'").get();
  const denied = lifecycle.run({ jobId: id, body: { wait: true } });
  lifecycle.cancel({ jobId: id });
  assert.equal((await denied).statusCode, 409);
  const result = await pending;
  assert.equal(result.body.started, false);
  assert.equal(result.body.status, 'cancelled');
  assert.equal(calls, 0);
  assert.equal(listJobRuns(db, id).length, 0);
});

test('a failed durable unit claim never reaches a responder', async t => {
  const { db, root } = fixture(t);
  const id = createBenchmarkJobV2(db, input).id;
  createRunRows(db, id, input.configs, 0);
  db.exec(`CREATE TRIGGER refuse_unit_start BEFORE UPDATE OF status ON benchmark_runs
    WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, 'fixture claim refused'); END`);
  let calls = 0;
  const result = await runBenchmarkJob(id, failingOptions(db, root, { dryRunResponder: () => { calls++; } }));
  assert.equal(result.ok, false);
  assert.equal(calls, 0);
  assert.equal(getBenchmarkJob(db, id).status, 'failed');
  assert.deepEqual(listJobRuns(db, id).map(row => row.status), ['abandoned']);
});
