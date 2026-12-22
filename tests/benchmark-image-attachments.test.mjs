import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { git as sanitizedGit } from './helpers/git.mjs';

import {
  BENCHMARK_IMAGE_COUNT_LIMIT,
  BENCHMARK_IMAGE_ENCODED_LIMIT,
  ingestBenchmarkImageUploads,
  loadBenchmarkImageArtifacts,
  preflightBenchmarkImageUploads,
} from '../src/benchmark-artifacts.js';
import { buildBenchmarkMessages, runBenchmarkJob } from '../src/benchmark-executor.js';
import { buildTaskPrompt } from '../src/benchmark-apply.js';
import { benchmarkModelSupportsImages } from '../src/benchmark-schema.js';
import { MODEL_REGISTRY } from '../src/model-registry.js';
import {
  createBenchmarkJobV2, getBenchmarkJob, saveBenchmarkJobAttachments,
} from '../src/benchmark-store.js';
import { createBenchmarkLifecycle } from '../src/routes/benchmark.js';
import { buildProviderRequestBody, convertProviderMessages } from '../src/provider-message-format.js';
import { getProviderApiKey } from '../src/provider-key-aliases.js';

const cleanups = [];
const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
test.after(() => {
  for (const cleanup of cleanups.reverse()) {
    try { cleanup(); } catch { /* best effort */ }
  }
});

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function pngBytes(label = 'original') {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(label, 'utf8'),
  ]);
}

function upload(name, bytes) {
  return { name, size: bytes.length, data: bytes.toString('base64') };
}

function makeDb() {
  const raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE benchmark_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'benchmark', status TEXT NOT NULL DEFAULT 'pending',
      model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER,
      error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, completed_at DATETIME,
      config TEXT, runs TEXT, mode TEXT DEFAULT 'api', prompt TEXT, verification_cmd TEXT,
      configs TEXT, runs_per_model INTEGER, exec_mode TEXT, cap_usd REAL,
      cancel_requested INTEGER DEFAULT 0, goals TEXT, context_mode TEXT DEFAULT 'workspace',
      memtrace_condition TEXT DEFAULT 'unknown', apply_events TEXT
    );
  `);
  return { raw, db: raw };
}

function makeRepo() {
  const dir = tempDir('orbit-benchmark-images-repo-');
  const baseEnv = { ...process.env };
  for (const key of Object.keys(baseEnv)) {
    if (key.startsWith('ORBIT_')) delete baseEnv[key];
  }
  const git = (...args) => sanitizedGit(dir, args, {}, baseEnv);
  git('init');
  mkdirSync(join(dir, '.git', 'hooks-disabled'), { recursive: true });
  git('config', 'core.hooksPath', '.git/hooks-disabled');
  git('config', 'user.email', 'benchmark-images@test.local');
  git('config', 'user.name', 'Benchmark Images Test');
  writeFileSync(join(dir, 'fixture.txt'), 'before\n', 'utf8');
  git('add', 'fixture.txt');
  git('commit', '-m', 'seed');
  return dir;
}

async function withSanitizedGitEnvironment(callback) {
  const saved = new Map();
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith('GIT_') && !key.startsWith('ORBIT_')) continue;
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    return await callback();
  } finally {
    for (const [key, value] of saved) process.env[key] = value;
  }
}

const VALID_DIFF = `\`\`\`diff
diff --git a/fixture.txt b/fixture.txt
--- a/fixture.txt
+++ b/fixture.txt
@@ -1 +1 @@
-before
+after
\`\`\``;

test('projected-size and count guards fire before attachment data is accessed', () => {
  let reads = 0;
  const tooLarge = { name: 'huge.png', size: Math.floor(BENCHMARK_IMAGE_ENCODED_LIMIT * 3 / 4) + 1 };
  Object.defineProperty(tooLarge, 'data', { get() { reads++; throw new Error('data should not be read'); } });
  assert.throws(() => preflightBenchmarkImageUploads([tooLarge]), /20 MB encoded attachment limit/);
  assert.equal(reads, 0);

  const tiny = Array.from({ length: BENCHMARK_IMAGE_COUNT_LIMIT + 1 }, (_, index) => {
    const item = { name: `tiny-${index}.png`, size: 1 };
    Object.defineProperty(item, 'data', { get() { reads++; throw new Error('data should not be read'); } });
    return item;
  });
  assert.throws(() => preflightBenchmarkImageUploads(tiny), /no more than 10 images/);
  assert.equal(reads, 0);
});

test('ingestion rejects disallowed signatures and unsafe client filenames plainly', async () => {
  const artifactBaseDir = tempDir('orbit-benchmark-images-invalid-');
  await assert.rejects(
    ingestBenchmarkImageUploads({ jobId: 1, uploads: [upload('looks-like.png', Buffer.from('not an image'))], artifactBaseDir }),
    /looks-like\.png.*not a supported PNG, JPEG, GIF, or WebP file/,
  );
  await assert.rejects(
    ingestBenchmarkImageUploads({ jobId: 2, uploads: [upload('../escape.png', pngBytes())], artifactBaseDir }),
    /unsafe filename/,
  );
});

test('a symlinked image directory that escapes the job root is rejected', async () => {
  const artifactBaseDir = tempDir('orbit-benchmark-images-link-');
  const outside = tempDir('orbit-benchmark-images-outside-');
  const jobRoot = join(artifactBaseDir, '7');
  mkdirSync(jobRoot, { recursive: true });
  symlinkSync(outside, join(jobRoot, 'images'), 'junction');
  await assert.rejects(
    ingestBenchmarkImageUploads({ jobId: 7, uploads: [upload('diagram.png', pngBytes())], artifactBaseDir }),
    /symlink|not contained inside the benchmark job artifact directory/,
  );
});

test('job-owned ingestion deduplicates bytes and retries read the immutable copy', async () => {
  const artifactBaseDir = tempDir('orbit-benchmark-images-owned-');
  const original = pngBytes('original bytes');
  const firstUpload = upload('diagram.png', original);
  const attachments = await ingestBenchmarkImageUploads({
    jobId: 3,
    uploads: [firstUpload, upload('same-image-renamed.png', original)],
    artifactBaseDir,
  });
  assert.equal(attachments.length, 1, 'same content stored once');
  assert.deepEqual(attachments[0].names, ['diagram.png', 'same-image-renamed.png']);
  assert.equal(isAbsolute(attachments[0].path), false);
  assert.doesNotMatch(attachments[0].path, /\.\.|\\/);

  firstUpload.data = pngBytes('replacement bytes').toString('base64');
  const loaded = await loadBenchmarkImageArtifacts({ jobId: 3, attachments, artifactBaseDir });
  assert.equal(Buffer.from(loaded[0].data, 'base64').equals(original), true, 'retry reads copied bytes, not changed source data');
});

test('missing job-owned artifact fails with the attachment name', async () => {
  const artifactBaseDir = tempDir('orbit-benchmark-images-missing-');
  const attachments = await ingestBenchmarkImageUploads({
    jobId: 4, uploads: [upload('receipt.jpg', pngBytes('receipt'))], artifactBaseDir,
  });
  const artifactPath = join(artifactBaseDir, '4', ...attachments[0].path.split('/'));
  chmodSync(artifactPath, 0o600);
  rmSync(artifactPath, { force: true });
  await assert.rejects(
    loadBenchmarkImageArtifacts({ jobId: 4, attachments, artifactBaseDir }),
    /receipt\.jpg.*missing or unreadable/,
  );
});

test('lifecycle copies selected contents before launch and persists relative metadata only', async () => {
  const { raw, db } = makeDb();
  const artifactBaseDir = tempDir('orbit-benchmark-images-lifecycle-');
  let launchArgs = null;
  const lifecycle = createBenchmarkLifecycle({
    getDb: () => db,
    resolveProject: () => ({ project: { path: process.cwd() } }),
    getConfig: () => ({ benchmarkReview: { autoTrigger: false } }),
    artifactBaseDir,
    launchBenchmarkJobFn: (args) => { launchArgs = args; return { ok: true, jobId: args.jobId }; },
  });
  const response = await lifecycle.create({
    project: 'orbit-test', mode: 'api', prompt: 'Read the diagram.',
    goals: ['read the diagram', 'use the visual evidence', 'return the requested change'],
    configs: [{ provider: 'openai', model: 'gpt-4o' }],
    attachments: [upload('diagram.png', pngBytes('diagram'))],
    reviewMode: 'manual',
  });
  assert.equal(response.statusCode, 201, JSON.stringify(response.body));
  assert.equal(launchArgs.jobId, response.body.id);
  const job = getBenchmarkJob(db, response.body.id);
  assert.equal(job.config.attachments.length, 1);
  assert.equal(job.config.attachments[0].name, 'diagram.png');
  assert.equal(isAbsolute(job.config.attachments[0].path), false);
  assert.equal(JSON.stringify(job.config).includes('data'), false, 'file contents are not stored in SQLite');
  assert.equal(JSON.stringify(job.config).includes(artifactBaseDir), false, 'absolute artifact root is not stored in SQLite');
  assert.equal(existsSync(join(artifactBaseDir, String(response.body.id), ...job.config.attachments[0].path.split('/'))), true);
  raw.close();
});

test('vision inventory follows every current registry entry and unknown models fail closed', () => {
  for (const [provider, models] of Object.entries(MODEL_REGISTRY)) {
    for (const model of models) {
      assert.equal(
        benchmarkModelSupportsImages({ provider, model: model.id }),
        model.benchmarkVision,
        `${provider}:${model.id} must follow benchmarkVision`,
      );
      for (const alias of model.aliases) {
        assert.equal(
          benchmarkModelSupportsImages({ provider, model: alias }),
          model.benchmarkVision,
          `${provider}:${alias} must inherit ${model.id}'s benchmarkVision`,
        );
      }
    }
  }
  assert.equal(benchmarkModelSupportsImages({ provider: 'openai', model: 'unknown-future-model' }), false);
});

test('mixed image job attempts unknown vision configs and runs verified configs', async () => {
  const { raw, db } = makeDb();
  const artifactBaseDir = tempDir('orbit-benchmark-images-mixed-');
  const projectRoot = makeRepo();
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit-test', prompt: 'Use the attached diagram and update fixture.txt.', goals: ['update fixture'],
    configs: [
      { label: 'Text only', provider: 'openai', model: 'gpt-5-mini' },
      { label: 'Vision', provider: 'openai', model: 'gpt-4o' },
    ],
    runs_per_model: 1,
  });
  const attachments = await ingestBenchmarkImageUploads({ jobId: id, uploads: [upload('diagram.png', pngBytes())], artifactBaseDir });
  saveBenchmarkJobAttachments(db, id, attachments);
  const egressCalls = [];
  const skipped = [];
  const result = await withSanitizedGitEnvironment(() => runBenchmarkJob(id, {
    db, projectRoot, artifactBaseDir, dryRun: true,
    dryRunResponder: (opts) => { egressCalls.push(opts); return { text: VALID_DIFF, usage: { input: 10, output: 10 } }; },
    track: { onSkip: (_unit, kind, record) => skipped.push({ kind, record }) },
  }));
  assert.equal(result.ok, true);
  assert.equal(egressCalls.length, 2);
  assert.deepEqual(egressCalls.map((call) => call.model).sort(), ['gpt-4o', 'gpt-5-mini']);
  assert.equal(Array.isArray(egressCalls[0].messages[0].content), true);
  assert.equal(egressCalls[0].messages[0].content[0].type, 'text');
  assert.equal(egressCalls[0].messages[0].content[1].type, 'image');
  assert.equal(skipped.length, 0);
  const job = getBenchmarkJob(db, id);
  assert.equal(job.runs.some((run) => run.model === 'gpt-5-mini' && run.egress?.ok), true);
  assert.equal(job.runs.some((run) => run.model === 'gpt-4o' && run.egress?.ok), true);
  raw.close();
});

test('image benchmark execution follows benchmarkVision for the full registry', async () => {
  const { raw, db } = makeDb();
  const artifactBaseDir = tempDir('orbit-benchmark-images-registry-');
  const projectRoot = makeRepo();
  const registryRows = Object.entries(MODEL_REGISTRY).flatMap(([provider, models]) => (
    models.map((model) => ({ provider, model }))
  ));
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit-test',
    prompt: 'Use the attached diagram and update fixture.txt.',
    goals: ['update fixture'],
    configs: registryRows.map(({ provider, model }) => ({ provider, model: model.id })),
    runs_per_model: 1,
  });
  const attachments = await ingestBenchmarkImageUploads({
    jobId: id,
    uploads: [upload('diagram.png', pngBytes('registry'))],
    artifactBaseDir,
  });
  saveBenchmarkJobAttachments(db, id, attachments);

  const egressCalls = [];
  const skipped = [];
  const result = await withSanitizedGitEnvironment(() => runBenchmarkJob(id, {
    db,
    projectRoot,
    artifactBaseDir,
    dryRun: true,
    dryRunResponder: (opts) => {
      egressCalls.push(opts);
      return { text: VALID_DIFF, usage: { input: 10, output: 10 } };
    },
    track: { onSkip: (_unit, kind, record) => skipped.push({ kind, record }) },
  }));
  assert.equal(result.ok, true);

  const attemptedKeys = new Set(egressCalls.map((call) => call.benchConfig.modelKey));
  const skippedByKey = new Map(skipped.map(({ record }) => [record.modelKey, record]));
  for (const { provider, model } of registryRows) {
    const key = `${provider}:${model.id}`;
    if (model.benchmarkVision) {
      assert.ok(attemptedKeys.has(key), `${key} must reach image egress`);
      assert.equal(skippedByKey.has(key), false, `${key} must not be skipped`);
    } else {
      assert.equal(attemptedKeys.has(key), false, `${key} must not reach image egress`);
      assert.match(
        skippedByKey.get(key)?.runReason || '',
        /^(no_vision|unknown_model)$/,
        `${key} must be skipped with an explicit reason`,
      );
    }
  }

  const opus5Call = egressCalls.find((call) => call.benchConfig.modelKey === 'anthropic:claude-opus-5');
  assert.ok(opus5Call, 'claude-opus-5 must run through the benchmark image path');
  assert.equal(opus5Call.messages[0].content.some((part) => part.type === 'image'), true);
  raw.close();
});

test('claude-opus-5 completes a live image benchmark job when explicitly enabled', {
  skip: process.env.ORBIT_BENCH_LIVE_ANTHROPIC === '1'
    ? false
    : 'set ORBIT_BENCH_LIVE_ANTHROPIC=1 to run against the Anthropic API',
}, async (t) => {
  const { getSecret, isVaultInitialized } = await import('../src/vault.js');
  if (!isVaultInitialized()) {
    t.skip('Vault is not initialized in this environment');
    return;
  }

  const { raw, db } = makeDb();
  const artifactBaseDir = tempDir('orbit-benchmark-images-opus5-live-');
  const projectRoot = makeRepo();
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit-test',
    prompt: 'Inspect the attached pixel and describe it in one short sentence.',
    responseFormat: 'raw',
    configs: [{ provider: 'anthropic', model: 'claude-opus-5' }],
    runs_per_model: 1,
  });
  const attachments = await ingestBenchmarkImageUploads({
    jobId: id,
    uploads: [upload('pixel.png', Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4l8AAAAASUVORK5CYII=',
      'base64',
    ))],
    artifactBaseDir,
  });
  saveBenchmarkJobAttachments(db, id, attachments);

  const result = await withSanitizedGitEnvironment(() => runBenchmarkJob(id, {
    db,
    projectRoot,
    artifactBaseDir,
    getApiKey: (provider) => getProviderApiKey(getSecret, provider, 'orbit'),
  }));
  assert.equal(result.ok, true, result.error || 'claude-opus-5 benchmark job failed');
  const [run] = getBenchmarkJob(db, id).runs;
  assert.equal(run.model, 'claude-opus-5');
  assert.equal(run.egress?.ok, true, run.error || 'claude-opus-5 egress failed');
  raw.close();
});

test('artifact disappearance at execution fails the run and never calls the API', async () => {
  const { raw, db } = makeDb();
  const artifactBaseDir = tempDir('orbit-benchmark-images-exec-missing-');
  const projectRoot = makeRepo();
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit-test', prompt: 'Read receipt.jpg.', goals: ['read receipt'],
    configs: [{ provider: 'openai', model: 'gpt-4o' }], runs_per_model: 1,
  });
  const attachments = await ingestBenchmarkImageUploads({ jobId: id, uploads: [upload('receipt.jpg', pngBytes())], artifactBaseDir });
  saveBenchmarkJobAttachments(db, id, attachments);
  const artifactPath = join(artifactBaseDir, String(id), ...attachments[0].path.split('/'));
  chmodSync(artifactPath, 0o600);
  rmSync(artifactPath, { force: true });
  let apiCalls = 0;
  const result = await withSanitizedGitEnvironment(() => runBenchmarkJob(id, {
    db, projectRoot, artifactBaseDir, dryRun: true,
    dryRunResponder: () => { apiCalls++; return { text: VALID_DIFF }; },
  }));
  assert.equal(result.ok, true);
  assert.equal(apiCalls, 0);
  const [run] = getBenchmarkJob(db, id).runs;
  assert.match(run.error, /receipt\.jpg.*missing or unreadable/);
  assert.equal(run.egress, null);
  raw.close();
});

function providerFixtureText(provider, body) {
  if (provider === 'google') return body.contents[0].parts[0].text;
  return body.messages.find((message) => message.role === 'user').content;
}

async function captureProviderBody(provider, model, messages) {
  let captured = null;
  const stubApiCall = async (body) => {
    captured = JSON.stringify(body);
    return { ok: true };
  };
  const providerMessages = convertProviderMessages(provider, messages);
  await stubApiCall(buildProviderRequestBody(provider, {
    model,
    providerMessages,
    systemPrompt: 'You are a helpful assistant.',
  }));
  return captured;
}

test('text-only request bodies stay byte-identical to all three golden fixtures', async () => {
  for (const [provider, model] of [['anthropic', 'claude-sonnet-4-6'], ['openai', 'gpt-4o'], ['google', 'gemini-3.1-pro-preview']]) {
    const fixturePath = join(process.cwd(), 'tests', 'fixtures', 'benchmark-request-bodies', `${provider}-text-only.json`);
    const fixture = readFileSync(fixturePath, 'utf8').trimEnd();
    const parsed = JSON.parse(fixture);
    const messages = await buildBenchmarkMessages({ fullPrompt: providerFixtureText(provider, parsed), attachments: [] });
    const captured = await captureProviderBody(provider, model, messages);
    assert.equal(captured, fixture, `${provider} text-only request body changed`);
  }
});

test('image request bodies use provider-native blocks in fixed text-then-image order', async () => {
  const artifactBaseDir = tempDir('orbit-benchmark-images-wire-');
  const attachments = await ingestBenchmarkImageUploads({
    jobId: 9, uploads: [upload('diagram.png', pngBytes('wire-shape'))], artifactBaseDir,
  });
  const fullPrompt = buildTaskPrompt({ prompt: 'Read the attached diagram.' });
  const messages = await buildBenchmarkMessages({ jobId: 9, fullPrompt, attachments, artifactBaseDir });
  const expectedData = pngBytes('wire-shape').toString('base64');

  const anthropic = JSON.parse(await captureProviderBody('anthropic', 'claude-sonnet-4-6', messages));
  assert.deepEqual(anthropic.messages[0].content, [
    { type: 'text', text: fullPrompt },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: expectedData } },
  ]);

  const openai = JSON.parse(await captureProviderBody('openai', 'gpt-4o', messages));
  assert.deepEqual(openai.messages[1].content, [
    { type: 'text', text: fullPrompt },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${expectedData}` } },
  ]);

  const xai = JSON.parse(await captureProviderBody('xai', 'grok-4.6', messages));
  assert.deepEqual(xai.messages[1].content, [
    { type: 'text', text: fullPrompt },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${expectedData}` } },
  ]);

  const google = JSON.parse(await captureProviderBody('google', 'gemini-3.1-pro-preview', messages));
  assert.deepEqual(google.contents[0].parts, [
    { text: fullPrompt },
    { inlineData: { mimeType: 'image/png', data: expectedData } },
  ]);
});

test('an unverified provider fails loudly instead of dropping an attached image', () => {
  assert.throws(
    () => convertProviderMessages('future-provider', [{
      role: 'user',
      content: [
        { type: 'text', text: 'Inspect this image.' },
        { type: 'image', mimeType: 'image/png', data: 'base64-data' },
      ],
    }]),
    /no verified image message format.*refusing to send an attached image as text-only/,
  );
});
