import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, writeFile, readFile, symlink, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { callGenerator } from '../src/benchmark-media-egress.js';
import { reconcileMediaGenerationCharge } from '../src/benchmark-media-cost.js';
import { archiveMediaArtifact, createMediaRunDirectory } from '../src/benchmark-media-artifacts.js';
import { normalizeBenchmarkMedia, MEDIA_MAX_PARALLEL } from '../src/benchmark-schema.js';
import { normalizeConfig, runBenchmarkJob } from '../src/benchmark-executor.js';
import { createBenchmarkJobV2, getBenchmarkJob } from '../src/benchmark-store.js';
import { launchBenchmarkJob } from '../src/benchmark-runner.js';
import { listJobRuns, markRunFinished } from '../src/benchmark-run-store.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const scratch = resolve('.orbit/tmp');
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(join(scratch, 'media-test-'));
const media = normalizeBenchmarkMedia({ mediaKind: 'image', prompt: 'Two colorful geometric shapes', aspectRatio: '1:1', resolution: '32x32' });
const encode = (events) => events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
const response = (events) => new Response(encode(events), { headers: { 'content-type': 'text/event-stream' } });
function dbForTest() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE benchmark_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, job_type TEXT,
    status TEXT, model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER, error TEXT,
    created_at TEXT, started_at TEXT, completed_at TEXT)`);
  return db;
}
function makeJob(db, extra = {}) {
  return createBenchmarkJobV2(db, { project: 'orbit', type: 'media', prompt: media.prompt, media,
    configs: [{ provider: 'flux-schnell', model: 'flux-schnell' }, { provider: 'flux-dev', model: 'flux-dev' }],
    runs_per_model: 1, ...extra }).id;
}
async function image(path) {
  return sharp({ create: { width: 32, height: 32, channels: 3, background: '#f09040' } }).png().toFile(path);
}

test('normalization: one sample axis, api only, rubric and serial limit', () => {
  const normalized = normalizeConfig({ type: 'media', media, prompt: media.prompt, runsPerModel: 4, maxParallel: 10 });
  assert.equal(normalized.maxParallel, MEDIA_MAX_PARALLEL);
  assert.equal(normalized.runsPerModel, 4);
  assert.deepEqual(normalized.tasks[0].media.resolution, { width: 32, height: 32 });
  assert.throws(() => normalizeConfig({ type: 'media', mode: 'agentic' }), /api/);
  assert.throws(() => normalizeBenchmarkMedia({ ...media, variationCount: 2 }), /runsPerModel/);
  assert.throws(() => normalizeConfig({ type: 'media', tasks: [{}, {}] }), /one prompt/);
  assert.throws(() => normalizeConfig({ type: 'media', runsPerModel: 1.5 }), /positive integer/);
});

test('POST stream requires done; all failure events and multiple artifacts fail', async () => {
  for (const events of [[], [{ type: 'item-done', filePath: '/own/a.png' }],
    [{ type: 'error', error: 'bad' }, { type: 'done', filePath: '/own/a.png' }],
    [{ type: 'item-error', error: 'bad' }, { type: 'done', filePath: '/own/a.png' }],
    [{ type: 'done', results: [{ filePath: '/own/a.png' }, { filePath: '/own/b.png' }] }]]) {
    const result = await callGenerator({ media, outputDir: root, fetchImpl: async () => response(events) });
    assert.equal(result.ok, false);
  }
  const result = await callGenerator({ media, outputDir: root, fetchImpl: async (url, opts) => {
    assert.equal(new URL(url).pathname, '/api/generate');
    assert.equal(opts.method, 'POST');
    assert.equal(JSON.parse(opts.body).variationCount, 1);
    return response([{ type: 'item-done', filePath: '/own/a.png' }, { type: 'done', results: [{ filePath: '/own/a.png' }] }]);
  } });
  assert.equal(result.ok, true);
});

test('archive rejects out-of-root, prefix siblings, symlinks and cancelled artifacts', async () => {
  const dirs = await createMediaRunDirectory(1, root);
  const outside = join(root, 'private.png');
  await image(outside);
  const args = { jobId: 1, artifactBaseDir: root, ...dirs };
  await assert.rejects(archiveMediaArtifact({ ...args, sourcePath: outside }), /not contained/);
  await assert.rejects(archiveMediaArtifact({ ...args, sourcePath: dirs.outputDir }), /not contained/);
  const sibling = `${dirs.outputDir}-other`;
  await mkdir(sibling);
  await image(join(sibling, 'outside.png'));
  await assert.rejects(archiveMediaArtifact({ ...args, sourcePath: join(sibling, 'outside.png') }), /not contained/);
  const link = join(dirs.outputDir, 'linked');
  await symlink(sibling, link, 'junction');
  await assert.rejects(archiveMediaArtifact({ ...args, sourcePath: join(link, 'outside.png') }), /not contained/);
  const sourcePath = join(dirs.outputDir, 'good.png');
  await image(sourcePath);
  await assert.rejects(archiveMediaArtifact({ ...args, sourcePath, isCancelled: () => true }), /cancelled/);
  const artifact = await archiveMediaArtifact({ ...args, sourcePath });
  assert.deepEqual(await readFile(artifact.filePath), await readFile(sourcePath));
  assert.equal(artifact.sha256.length, 64);
  // Replacing the requested root must not authorize the replacement's target.
  await rename(dirs.outputDir, `${dirs.outputDir}-original`);
  await symlink(sibling, dirs.outputDir, 'junction');
  await assert.rejects(archiveMediaArtifact({ ...args, sourcePath: join(sibling, 'outside.png') }), /not a symlink/);
});

test('video adapter sends normalized duration and resolution to its POST endpoint', async () => {
  const video = normalizeBenchmarkMedia({ mediaKind: 'video', prompt: 'moving shapes', aspectRatio: '16:9', resolution: '720p', durationSec: 4 });
  const result = await callGenerator({ media: video, outputDir: root, provider: 'fal', model: 'wan-t2v', fetchImpl: async (url, opts) => {
    assert.equal(new URL(url).pathname, '/api/generate-video');
    const body = JSON.parse(opts.body);
    assert.equal(body.provider, 'wan-t2v');
    assert.equal(body.duration, 4);
    assert.equal(body.resolution, '720p');
    assert.equal(body.variationCount, 1);
    return response([{ type: 'done', filePath: '/own/video.mp4' }]);
  } });
  assert.equal(result.ok, true);
  assert.deepEqual(video.resolution, { width: 1280, height: 720 });
});

test('two-model executor persists media rows and never invokes code machinery', async () => {
  const db = dbForTest();
  const id = makeJob(db);
  const events = [];
  const result = await launchBenchmarkJob({ db, jobId: id, projectRoot: root, artifactBaseDir: root, broadcast: (event) => events.push(event),
    mediaPricingOpts: { priceTable: { 'flux-schnell': { usdPerUnit: 0.01 }, 'flux-dev': { usdPerUnit: 0.02 } } },
    mediaEgressOpts: { fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const filePath = join(body.outputDir, 'image.png');
      await image(filePath);
      return response([...Array.from({ length: 50 }, () => ({ type: 'progress', message: 'generation frame' })), { type: 'done', results: [{ filePath }] }]);
    } },
  });
  assert.equal(result.ok, true);
  const rows = listJobRuns(db, id);
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(row.status, 'done');
    assert.equal(row.worktreePath, null);
    assert.equal(row.artifacts.length, 1);
    assert.equal(row.conformance[1].pass, true);
    assert.equal(row.mediaHealth.probe.decodable, true);
    assert.equal(JSON.stringify(row).includes('generation frame'), false);
  }
  assert.ok(events.some((event) => event.type === 'benchmark:media-progress'));
  db.prepare("UPDATE benchmark_runs SET status='abandoned' WHERE id=?").run(rows[0].id);
  markRunFinished(db, rows[0].id, { status: 'done', artifacts: rows[0].artifacts });
  assert.equal(listJobRuns(db, id).find((r) => r.id === rows[0].id).status, 'abandoned');
  const another = makeJob(db, { configs: [{ provider: 'flux-schnell', model: 'flux-schnell' }], verification_cmd: 'must never run' });
  const forbidden = () => { assert.fail('code machinery invoked'); };
  const run = await runBenchmarkJob(another, { db, projectRoot: root, artifactBaseDir: root,
    createWorktree: forbidden, cleanupWorktree: forbidden, runVerification: forbidden, applyToWorktree: forbidden,
    mediaPricingOpts: { priceTable: {} }, callGenerator: async ({ outputDir }) => {
      const filePath = join(outputDir, 'bad.png'); await writeFile(filePath, Buffer.from([137,80,78,71,13,10,26,10]));
      return { ok: true, filePath };
    } });
  assert.equal(run.ok, true);
  assert.equal(getBenchmarkJob(db, another).runs[0].runStatus, 'failed');
  db.close();
});

test('credit-billed corrupt media records an exact-ID actual charge before artifact rejection', async () => {
  const db = dbForTest();
  const id = makeJob(db, { configs: [{ provider: 'flux-schnell', model: 'flux-schnell', authMode: 'sub' }] });
  const recorded = [];
  const result = await launchBenchmarkJob({ db, jobId: id, projectRoot: root, artifactBaseDir: root,
    recordMediaUsage: (row) => recorded.push(row),
    mediaPricingOpts: { priceTable: { 'flux-schnell': { usdPerUnit: 0.01 } } },
    mediaEgressOpts: { fetchImpl: async (url, opts = {}) => {
      if (opts.method === 'GET') {
        assert.equal(new URL(url).pathname, '/api/credits/transactions');
        return Response.json({ transactions: [{ generation_id: 'provider-generation-1', cost_usd: 0.07 }] });
      }
      const body = JSON.parse(opts.body);
      const filePath = join(body.outputDir, 'corrupt.png');
      await writeFile(filePath, Buffer.from('not an image'));
      return response([{ type: 'done', generationId: 'provider-generation-1', results: [{ filePath }] }]);
    } },
  });
  assert.equal(result.ok, true);
  assert.equal(getBenchmarkJob(db, id).runs[0].runStatus, 'failed');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].callType, 'generation');
  assert.equal(recorded[0].benchmarkRunId, String(listJobRuns(db, id)[0].id));
  assert.equal(recorded[0].billingSource, 'sivants');
  assert.equal(recorded[0].costUsd, 0.07);
  assert.equal(recorded[0].imputedUsd, 0.01);
  assert.equal(recorded[0].usageSource, 'reported');
  db.close();
});

test('charge reconciliation never substitutes a nearby transaction without an exact identifier', async () => {
  const charge = await reconcileMediaGenerationCharge({
    identifiers: ['request-accepted-by-provider'],
    fetchImpl: async (_url, opts = {}) => {
      assert.equal(opts.method, 'GET');
      return Response.json({ transactions: [{ request_id: 'different-request', cost_usd: 9.99, created_at: 'same-minute' }] });
    },
  });
  assert.equal(charge.actualCostUSD, null);
  assert.equal(charge.usageSource, 'estimate');
  assert.match(charge.reason, /no transaction matched an exact request or generation identifier/);
});

test('BYOK media runs persist an estimate without fabricating an actual charge', async () => {
  const db = dbForTest();
  const id = makeJob(db, { configs: [{ provider: 'flux-schnell', model: 'flux-schnell', authMode: 'api' }] });
  const recorded = [];
  await launchBenchmarkJob({ db, jobId: id, projectRoot: root, artifactBaseDir: root,
    recordMediaUsage: (row) => recorded.push(row),
    mediaPricingOpts: { priceTable: { 'flux-schnell': { usdPerUnit: 0.01 } } },
    mediaEgressOpts: { fetchImpl: async (_url, opts = {}) => {
      assert.equal(opts.method, 'POST');
      const body = JSON.parse(opts.body); const filePath = join(body.outputDir, 'byok.png'); await image(filePath);
      return response([{ type: 'done', filePath }]);
    } },
  });
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].billingSource, 'byok');
  assert.equal(recorded[0].costUsd, null);
  assert.equal(recorded[0].imputedUsd, 0.01);
  assert.equal(recorded[0].usageSource, 'estimate');
  db.close();
});

test('media cost cap reserves before generation and out-of-root response fails the run', async () => {
  const db = dbForTest();
  const id = makeJob(db, { cap_usd: 0.015 });
  const outside = join(root, 'not-in-requested-output.png');
  await image(outside);
  let calls = 0;
  await runBenchmarkJob(id, { db, projectRoot: root, artifactBaseDir: root,
    mediaPricingOpts: { priceTable: { 'flux-schnell': { usdPerUnit: 0.01 }, 'flux-dev': { usdPerUnit: 0.02 } } },
    callGenerator: async () => { calls++; return { ok: true, filePath: outside }; },
  });
  assert.equal(calls, 1);
  const rows = getBenchmarkJob(db, id).runs;
  assert.equal(rows[0].runStatus, 'failed');
  assert.match(rows[0].error, /not contained/);
  assert.deepEqual(rows[0].artifacts, []);
  assert.equal(rows[1].runStatus, 'skipped');
  await writeFile(join(root, 'rejected-path.json'), JSON.stringify({ sourcePath: outside, error: rows[0].error, artifacts: rows[0].artifacts }));
  db.close();
});

test('cancelled generation cannot ingest a late artifact', async () => {
  const db = dbForTest(); const id = makeJob(db); let cancelled = false;
  await runBenchmarkJob(id, { db, projectRoot: root, artifactBaseDir: root, isCancelled: () => cancelled,
    mediaPricingOpts: { priceTable: {} }, callGenerator: async ({ outputDir }) => {
      const filePath = join(outputDir, 'late.png'); await image(filePath); cancelled = true;
      return { ok: true, filePath };
    } });
  const rows = getBenchmarkJob(db, id).runs;
  assert.equal(rows[0].outcome, 'abandoned');
  assert.deepEqual(rows[0].artifacts, []);
  db.close();
});

test('adapter serializes separate jobs and drains cancellation before next launch', async () => {
  let active = 0; let peak = 0;
  const fetchImpl = async () => {
    peak = Math.max(peak, ++active);
    return new Response(new ReadableStream({ start(controller) {
      setTimeout(() => {
        controller.enqueue(new TextEncoder().encode(encode([{ type: 'done', filePath: '/own/a.png' }])));
        active--; controller.close();
      }, 15);
    } }), { headers: { 'content-type': 'text/event-stream' } });
  };
  const results = await Promise.all([1,2,3].map(() => callGenerator({ media, outputDir: root, fetchImpl })));
  assert.equal(peak, MEDIA_MAX_PARALLEL);
  assert.ok(results.every((r) => r.ok));
});

test('live two-model image job', { skip: process.env.ORBIT_MEDIA_LIVE !== '1' }, async () => {
  const db = dbForTest();
  const liveMedia = { ...media, resolution: { width: 1024, height: 1024 }, generatorResolution: '1024x1024' };
  const id = makeJob(db, { media: liveMedia, cap_usd: 0.20 });
  const result = await launchBenchmarkJob({ db, jobId: id, projectRoot: root, artifactBaseDir: root });
  const rows = listJobRuns(db, id).map(({ id, model, status, error, artifacts, conformance, mediaHealth }) => ({ id, model, status, error, artifacts, conformance, mediaHealth }));
  await writeFile(join(root, 'live-evidence.json'), JSON.stringify({ ok: result.ok, rows }, null, 2));
  console.log('LIVE_EVIDENCE', join(root, 'live-evidence.json'));
  console.log(JSON.stringify(rows));
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.status === 'done'));
  db.close();
});

// Last: an interrupted upstream stream intentionally closes the process gate.
test('timeout fails and blocks subsequent launches with uncertain upstream state', async () => {
  const fetchImpl = async (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const result = await callGenerator({ media, outputDir: root, timeoutMs: 10, fetchImpl });
  assert.equal(result.ok, false);
  assert.match(result.error, /timed out/);
  const next = await callGenerator({ media, outputDir: root, fetchImpl: () => assert.fail('must stay blocked') });
  assert.equal(next.ok, false);
  assert.match(next.error, /uncertain/);
});
