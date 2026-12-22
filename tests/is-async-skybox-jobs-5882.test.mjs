import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';
import { IsAsyncJobStore } from '../src/is-async-job-store.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');

function fixtureDb() {
  return new Database(':memory:');
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(predicate, message, timeoutMs = 3000) {
  const started = performance.now();
  while (performance.now() - started < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await wait(5);
  }
  throw new Error(message);
}

test('skybox async jobs submit below a simulated transport ceiling and deduplicate provider calls', async (t) => {
  const db = fixtureDb();
  t.after(() => db.close());
  let providerCalls = 0;
  let nextId = 1;
  const store = new IsAsyncJobStore({
    db,
    idFactory: () => `job-${nextId++}`,
    logger: { error() {} },
    executors: {
      is_skybox_generate: async (request) => {
        providerCalls += 1;
        await wait(request.delayMs);
        return { id: `skybox-${request.prompt}` };
      },
    },
  });

  const simulatedTransportCeilingMs = 100;
  const began = performance.now();
  const first = store.submit({
    tool: 'is_skybox_generate',
    idempotencyKey: 'same-key',
    request: { prompt: 'one', delayMs: 250 },
  });
  const submitElapsed = performance.now() - began;
  assert.ok(submitElapsed < simulatedTransportCeilingMs, `submit took ${submitElapsed}ms`);
  assert.equal(first.job.status, 'queued');

  const duplicate = store.submit({
    tool: 'is_skybox_generate',
    idempotencyKey: 'same-key',
    request: { prompt: 'ignored', delayMs: 1 },
  });
  const distinct = store.submit({
    tool: 'is_skybox_generate',
    idempotencyKey: 'different-key',
    request: { prompt: 'two', delayMs: 20 },
  });
  assert.equal(duplicate.reused, true);
  assert.equal(duplicate.job.jobId, first.job.jobId);
  assert.notEqual(distinct.job.jobId, first.job.jobId);

  await waitFor(() => store.get(first.job.jobId)?.status === 'running', 'long job never entered running');
  await waitFor(() => store.get(first.job.jobId)?.status === 'succeeded', 'long job never succeeded');
  await waitFor(() => store.get(distinct.job.jobId)?.status === 'succeeded', 'distinct job never succeeded');
  assert.equal(providerCalls, 2);
  const completed = store.get(first.job.jobId);
  assert.ok(completed.submittedAt);
  assert.ok(completed.startedAt);
  assert.ok(completed.completedAt);
  assert.deepEqual(completed.result, { id: 'skybox-one' });
});

test('polling covers unknown, failed, concurrent, and never-polled list states', async (t) => {
  const db = fixtureDb();
  t.after(() => db.close());
  const store = new IsAsyncJobStore({
    db,
    logger: { error() {} },
    executors: {
      is_skybox_generate: async ({ prompt }) => {
        await wait(10);
        if (prompt === 'fail') {
          const error = new Error('stub provider rejected the skybox');
          error.code = 'STUB_REJECTED';
          throw error;
        }
        return { id: `skybox-${prompt}` };
      },
    },
  });

  assert.equal(store.get('unknown-job'), null);
  const failed = store.submit({
    tool: 'is_skybox_generate',
    idempotencyKey: 'failure-key',
    request: { prompt: 'fail' },
  });
  const neverPolled = store.submit({
    tool: 'is_skybox_generate',
    idempotencyKey: 'list-key',
    request: { prompt: 'listable' },
  });
  await waitFor(() => store.get(failed.job.jobId)?.status === 'failed', 'failed job never settled');
  await waitFor(() => store.list({ tool: 'is_skybox_generate' })
    .find(job => job.jobId === neverPolled.job.jobId)?.status === 'succeeded', 'unpolled job never became listable');

  const failedPoll = store.get(failed.job.jobId);
  assert.equal(failedPoll.error.code, 'STUB_REJECTED');
  assert.equal(failedPoll.error.message, 'stub provider rejected the skybox');
  const concurrent = await Promise.all(Array.from({ length: 50 }, async () => store.get(failed.job.jobId)));
  assert.ok(concurrent.every(job => job.status === 'failed' && job.error.code === 'STUB_REJECTED'));
  assert.ok(store.list({ tool: 'is_skybox_generate' }).some(job => job.jobId === neverPolled.job.jobId));
});

test('restart persistence fails interrupted work closed and never replays the provider', () => {
  const db = fixtureDb();
  const bootstrap = new IsAsyncJobStore({ db, schedule() {} });
  bootstrap.submit({
    tool: 'is_skybox_generate',
    idempotencyKey: 'restart-key',
    request: { prompt: 'do not replay', idempotencyKey: 'restart-key' },
  });
  db.prepare(`
    UPDATE is_async_jobs
       SET status = 'running', started_at = 'fixture-started'
     WHERE idempotency_key = 'restart-key'
  `).run();
  let providerCalls = 0;
  let scheduledCalls = 0;
  const store = new IsAsyncJobStore({
    db,
    now: () => 'fixture-reconciled',
    schedule: () => { scheduledCalls += 1; },
    executors: {
      is_skybox_generate: async () => {
        providerCalls += 1;
        return {};
      },
    },
  });

  const poll = store.list({ tool: 'is_skybox_generate' })[0];
  assert.equal(poll.status, 'failed');
  assert.equal(poll.error.code, 'IS_JOB_INTERRUPTED');
  const replay = store.submit({
    tool: 'is_skybox_generate',
    idempotencyKey: 'restart-key',
    request: { prompt: 'still do not replay' },
  });
  assert.equal(replay.reused, true);
  assert.equal(replay.job.jobId, poll.jobId);
  assert.equal(providerCalls, 0);
  assert.equal(scheduledCalls, 0);
  db.close();
});

test('MCP conversion is skybox-only and the synchronous compatibility route keeps its result shape', () => {
  const mcpSource = fs.readFileSync(path.join(process.cwd(), 'src', 'mcp-server.js'), 'utf8');
  const apolloSource = fs.readFileSync(path.join(process.cwd(), 'src', 'apollo', 'bindings', 'imagestudio.js'), 'utf8');

  assert.match(mcpSource, /name: 'is_job_poll'/);
  assert.match(mcpSource, /const idempotencyKey = String\(args\.idempotencyKey \|\| crypto\.randomUUID\(\)\)\.trim\(\)/);
  assert.match(mcpSource, /executors:[\s\S]*is_skybox_generate:[\s\S]*path: '\/api\/skybox\/generate'[\s\S]*timeoutMs: 300_000/);
  assert.match(apolloSource, /isPost\('\/api\/skybox\/generate', body, TIMEOUT_WORLD_SKYBOX\)/);

  const unchangedRoutes = [
    '/api/video/generate',
    '/api/world-gen/start',
    '/api/world-gen/expand',
    '/api/icon-gen/generate',
  ];
  for (const route of unchangedRoutes) {
    assert.ok(mcpSource.includes(`path: '${route}'`), `${route} compatibility path changed`);
    assert.ok(!mcpSource.includes(`path: '${route}/async'`), `${route} was converted unexpectedly`);
  }
});
