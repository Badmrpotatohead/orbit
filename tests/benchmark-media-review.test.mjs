import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { execFileSync } from 'node:child_process';
import { createMediaRunDirectory, archiveMediaArtifact } from '../src/benchmark-media-artifacts.js';
import { probeMediaArtifact } from '../src/benchmark-media-verify.js';
import { normalizeMediaRubric, validateMediaScorecard, computeMediaAgreement } from '../src/benchmark-media-rubric.js';
import { evaluateMediaRun, buildMediaReviewPayload, mechanicalMediaVerdicts } from '../src/benchmark-media-review.js';
import { saveHumanMediaScorecard, getMediaJobReviews } from '../src/benchmark-media-review-store.js';
import { createBenchmarkJobV2, getBenchmarkJob } from '../src/benchmark-store.js';
import { launchBenchmarkJob, getJobRunResultsWithReview } from '../src/benchmark-runner.js';
import { listJobRuns } from '../src/benchmark-run-store.js';
import { reviewBenchmarkJobRuns } from '../src/benchmark-review.js';
import { createBenchmarkLifecycle, benchmarkMediaBrowserPayload } from '../src/routes/benchmark.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const rubric = [
  { kind: 'mechanical', label: 'Square', conformanceKey: 'aspectRatio' },
  { kind: 'perceptual', label: 'Warm', passCondition: 'The palette feels warm.' },
  { kind: 'perceptual', label: 'Simple', passCondition: 'The composition feels simple.' },
];
const criteria = [
  { criterionIndex: 1, verdict: 'pass', perceptualNote: 'The orange palette feels warm.' },
  { criterionIndex: 2, verdict: 'pass', perceptualNote: 'The composition feels simple.' },
];
const evaluator = { provider: 'openai', model: 'gpt-4o' };

test('media dashboard payload removes local paths without changing internal authority or code/prose responses', () => {
  const body = { job: { type: 'media', worktreePath: 'C:\\private\\project', config: { outputDir: '/home/private/output' } },
    runs: [{ id: 1, status: 'done', artifacts: [{ filePath: 'C:\\private\\image.png', path: 'run/image.png', rawBytes: 20 }],
      mediaHealth: { probe: { filePath: 'C:\\private\\image.png', decodable: true, exists: true, byteLength: 20, container: 'png', probeError: null } },
      error: 'Could not decode /arbitrary/local/image.png' }],
    mediaReviews: { scorecards: [{ scorecard: { criteria: [{ perceptualNote: 'file:///private/image.png' }] } }] } };
  const result = benchmarkMediaBrowserPayload(body);
  assert.doesNotMatch(JSON.stringify(result), /private|file:\/\/|run\/image|arbitrary|filePath|worktreePath|outputDir/);
  assert.equal(result.runs[0].mediaHealth.probe.decodable, true);
  assert.equal(result.runs[0].artifacts[0].rawBytes, 20);
  assert.equal(body.runs[0].artifacts[0].path, 'run/image.png');
  for (const type of ['code', 'prose']) {
    const original = { job: { type, worktreePath: 'unchanged' }, results: [{ det: {} }] };
    assert.equal(benchmarkMediaBrowserPayload(original), original);
  }
});

test('authoring preserves explicit ownership and splits an explicit mixed criterion', () => {
  assert.deepEqual(normalizeMediaRubric(rubric), rubric);
  const split = normalizeMediaRubric([{ ...rubric[0], perceptualRemainder: 'A red dragon appears.' }]);
  assert.equal(split.length, 2);
  assert.equal(split[1].kind, 'perceptual');
  assert.throws(() => normalizeMediaRubric([{ label: 'ambiguous', passCondition: 'looks good' }]), /kind/);
  assert.throws(() => normalizeMediaRubric([{ ...rubric[0], conformanceKey: 'made-up' }]), /conformanceKey/);
  assert.throws(() => normalizeMediaRubric([{ ...rubric[1], passCondition: '16:9 image of a red dragon' }]), /Split measured/);
  assert.throws(() => normalizeMediaRubric([{ ...rubric[1], passCondition: 'Smooth motion' }], { mediaKind: 'video' }), /sampled-frame perceptual review/);
});

test('strict perceptual schema rejects measured fields, missing, duplicate and mechanical indices', () => {
  assert.deepEqual(validateMediaScorecard(criteria, { rubric }), criteria);
  for (const invalid of [criteria.slice(0, 1), [...criteria, criteria[0]],
    [{ ...criteria[0], width: 32 }, criteria[1]], [{ ...criteria[0], criterionIndex: 0 }, criteria[1]],
    [{ ...criteria[0], criterionIndex: 7 }, criteria[1]], [{ ...criteria[0], perceptualNote: ' ' }, criteria[1]],
    [{ ...criteria[0], verdict: 'partial' }, criteria[1]]]) {
    assert.throws(() => validateMediaScorecard(invalid, { rubric }));
  }
  assert.deepEqual(validateMediaScorecard([], { rubric, source: 'human' }), []);
});

test('agreement uses only actual overlap, preserving a real zero and an unscored null', () => {
  const model = { evaluatorModel: evaluator.model, criteria };
  const agreement = computeMediaAgreement(model, { criteria: [{ ...criteria[0], verdict: 'fail' }] });
  assert.equal(agreement.agreementRate, 0);
  assert.equal(agreement.compared, 1);
  assert.equal(agreement.criteria[0].agreement, 'disagree');
  assert.equal(computeMediaAgreement(model, { criteria: [] }).agreementRate, null);
});

test('unverified evaluators and restrictive capability stamps refuse before loading or calling', async () => {
  for (const config of [{ provider: 'openai', model: 'invented' }, { ...evaluator, vision_capability: { effective: 'unsupported' } }]) {
    const outcome = await evaluateMediaRun({ job: {}, run: { id: 1 }, evaluatorConfig: { ...config, callModel: () => assert.fail('called') } });
    assert.match(outcome.reviewError, /refused.*vision-capable/);
  }
});

test('mechanical verdicts originate only in measured conformance/health and preserve unknown', () => {
  assert.deepEqual(mechanicalMediaVerdicts({ conformance: [{ key: 'aspectRatio', pass: false }] }, rubric), [
    { criterionIndex: 0, source: 'benchmark-media-verify', conformanceKey: 'aspectRatio', verdict: 'fail' },
  ]);
  assert.equal(mechanicalMediaVerdicts({}, rubric)[0].verdict, null);
});

test('completed artifact pipeline always invokes vision; append-only human/model storage and job agreement', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE benchmark_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, job_type TEXT,
    status TEXT, model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER, error TEXT,
    created_at TEXT, started_at TEXT, completed_at TEXT)`);
  await mkdir(resolve('.orbit/tmp'), { recursive: true });
  const root = await mkdtemp(resolve('.orbit/tmp/media-review-test-'));
  const media = { mediaKind: 'image', prompt: 'A warm simple composition', aspectRatio: '1:1', resolution: '32x32' };
  const { id } = createBenchmarkJobV2(db, { project: 'orbit', type: 'media', prompt: media.prompt, media, rubric,
    configs: [{ provider: 'flux-schnell', model: 'flux-schnell' }], runs_per_model: 1 });
  let calls = 0;
  const call = async ({ messages, systemPrompt }) => {
    calls++;
    assert.equal(messages[0].content[0].type, 'text');
    assert.equal(messages[0].content[1].type, 'image');
    assert.ok(messages[0].content[1].data.length > 0);
    assert.equal(messages[0].content[1].mimeType, 'image/png');
    assert.doesNotMatch(messages[0].content[0].text, /aspectRatio|Square|32x32/);
    assert.match(systemPrompt, /measured conformance is resolved elsewhere/);
    return { ok: true, text: JSON.stringify(criteria) };
  };
  await launchBenchmarkJob({ db, jobId: id, projectRoot: root, artifactBaseDir: root,
    reviewOptions: { autoTrigger: false, evaluatorConfig: { ...evaluator, callModel: call } },
    mediaPricingOpts: { priceTable: { 'flux-schnell': { usdPerUnit: 0.01 } } },
    mediaEgressOpts: { fetchImpl: async (_url, opts) => {
      const path = join(JSON.parse(opts.body).outputDir, 'image.png');
      await sharp({ create: { width: 32, height: 32, channels: 3, background: '#f09040' } }).png().toFile(path);
      return new Response(`data: ${JSON.stringify({ type: 'done', results: [{ filePath: path }] })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } });
    } },
  });
  assert.equal(calls, 1);
  const [run] = listJobRuns(db, id);
  assert.equal(run.runStatus, 'completed');
  const before = getMediaJobReviews(db, id);
  assert.equal(getBenchmarkJob(db, id).status, 'completed', 'job completes before any human input');
  assert.equal(before.scorecards[0].source, 'model');
  assert.equal(before.agreements.length, 0);
  const human = saveHumanMediaScorecard(db, { jobId: id, runId: run.id, criteria: [{ ...criteria[0], verdict: 'fail', perceptualNote: 'Fixture human disagreement, not a real user judgment.' }] });
  const reviewed = getMediaJobReviews(db, id);
  assert.deepEqual(reviewed.scorecards.find(c => c.source === 'model'), before.scorecards[0]);
  assert.equal(human.evaluatorModel, null);
  assert.equal(reviewed.agreements[0].agreementRate, 0);
  assert.equal(reviewed.evaluatorAgreement[0].criteria[0].compared, 1);
  assert.equal(getJobRunResultsWithReview(db, id).mechanicalVerdicts[0].criteria[0].verdict, 'pass');
  assert.throws(() => saveHumanMediaScorecard(db, { jobId: id, runId: run.id, criteria: [{ ...criteria[0], criterionIndex: 0 }] }), /mechanical/);
  assert.throws(() => saveHumanMediaScorecard(db, { jobId: id + 1, runId: run.id, criteria: [] }), /belong/);
  await reviewBenchmarkJobRuns({ db, jobId: id, evaluatorConfig: { ...evaluator, artifactBaseDir: root, callModel: call } });
  assert.equal(calls, 2);
  assert.equal(getMediaJobReviews(db, id).evaluatorAgreement[0].compared, 1);
  saveHumanMediaScorecard(db, { jobId: id, runId: run.id, criteria: [] });
  assert.equal(getMediaJobReviews(db, id).evaluatorAgreement[0].agreementRate, null);
  const lifecycle = createBenchmarkLifecycle({ getDb: () => db });
  assert.equal(lifecycle.humanMediaScore({ jobId: id, runId: run.id, body: { criteria: [criteria[1]] } }).statusCode, 201);
  assert.equal(lifecycle.reviews({ jobId: id }).body.mediaReviews.evaluatorAgreement[0].compared, 1);
  const invalid = await reviewBenchmarkJobRuns({ db, jobId: id, evaluatorConfig: { ...evaluator, artifactBaseDir: root,
    callModel: async () => ({ ok: true, text: JSON.stringify([{ ...criteria[0], measuredWidth: 32 }, criteria[1]]) }) } });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.outcomes[0].scorecard, null);
  assert.match(invalid.outcomes[0].reviewError, /only criterionIndex/);
  assert.ok(getMediaJobReviews(db, id).scorecards.some(c => c.source === 'human' && c.scorecard));
  const job = getBenchmarkJob(db, id);
  await writeFile(run.artifacts[0].filePath, 'corrupt');
  await assert.rejects(buildMediaReviewPayload({ job, run, artifactBaseDir: root }), /corrupt|changed/);
  db.close();
});

test('sampled-frame perceptual review extracts three distinct real frames and fails closed on extraction errors', async () => {
  await mkdir(resolve('.orbit/tmp'), { recursive: true });
  const root = await mkdtemp(resolve('.orbit/tmp/media-frames-test-'));
  const directories = await createMediaRunDirectory(1, root);
  const sourcePath = join(directories.outputDir, 'sample.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10', '-t', '1', '-pix_fmt', 'yuv420p', sourcePath], { windowsHide: true });
  const artifact = await archiveMediaArtifact({ jobId: 1, sourcePath, ...directories, artifactBaseDir: root });
  const probe = await probeMediaArtifact(artifact.filePath);
  const job = { id: 1, rubric, config: { media: { mediaKind: 'video' } } };
  const run = { id: 1, artifacts: [artifact], mediaHealth: { probe } };
  const payload = await buildMediaReviewPayload({ job, run, artifactBaseDir: root });
  assert.match(payload.systemPrompt, /sampled-frame perceptual review/);
  const frames = payload.messages[0].content.slice(1);
  assert.equal(frames.length, 3);
  assert.equal(new Set(frames.map(f => f.data)).size, 3);
  for (const frame of frames) assert.equal((await sharp(Buffer.from(frame.data, 'base64')).metadata()).format, 'png');
  await assert.rejects(buildMediaReviewPayload({ job, run, artifactBaseDir: root, ffmpegBin: 'nonexistent-ffmpeg-for-test' }), /extraction failed/);
});
