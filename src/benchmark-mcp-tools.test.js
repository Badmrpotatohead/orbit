// ============================================================================
// Benchmark MCP lifecycle tool helpers (#4466)
// ----------------------------------------------------------------------------
// Verifies the MCP-facing create shape uses the same benchmark lifecycle path
// while preserving rows/config arrays as structured arrays.
// Run: node --test src/benchmark-mcp-tools.test.js
// ============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { createBenchmarkLifecycle } from './routes/benchmark.js';
import { launchBenchmarkJob } from './benchmark-runner.js';
import { normalizeAgenticOptions } from './benchmark-agentic-executor.js';
import { getBenchmarkJob } from './benchmark-store.js';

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
  dbSkipReason = `no SQLite driver available in this runtime: ${err.message}`;
}

test('benchmark MCP create preserves rows as a real 2-model array and can cancel', { skip: dbSkipReason || false }, async () => {
  let launchArgs = null;
  const lifecycle = createBenchmarkLifecycle({
    getDb: () => db,
    resolveProject: (slug) => slug === 'unit'
      ? { project: { path: 'C:\\Sivants Projects\\Orbit' } }
      : { error: `Project '${slug}' not found.` },
    getConfig: () => ({ benchmarkReview: { autoTrigger: false } }),
    launchBenchmarkJobFn: (args) => { launchArgs = args; return { ok: true, jobId: args.jobId }; },
  });

  const create = await lifecycle.create({
    project: 'unit',
    prompt: 'Add a deterministic benchmark test artifact.',
    verificationCmd: 'node --version',
    mode: 'api',
    rows: [
      { label: 'Flash', agent: 'gemini', model: 'gemini-2.5-flash' },
      { label: 'Sonnet', provider: 'anthropic', model: 'claude-sonnet-4-5' },
    ],
    runsPerModel: 1,
    spendCap: 0,
    dryRun: true,
    goals: ['create a deterministic artifact', 'verify the command runs', 'record the result'],
    reviewMode: 'manual',
  });

  assert.equal(create.statusCode, 201);
  assert.equal(create.body.started, false, 'the injected launcher did not claim execution');
  assert.equal(launchArgs.dryRun, true);
  assert.equal(typeof launchArgs.db.prepare, 'function');

  const job = getBenchmarkJob(db, create.body.jobId);
  assert.equal(job.project, 'unit');
  assert.equal(Array.isArray(job.configs), true);
  assert.equal(job.configs.length, 2);
  assert.deepEqual(job.configs.map((row) => [row.label, row.provider, row.model]), [
    ['Flash', 'gemini', 'gemini-2.5-flash'],
    ['Sonnet', 'anthropic', 'claude-sonnet-4-5'],
  ]);
  assert.equal(Array.isArray(job.config.configs), true);
  assert.equal(job.config.configs.length, 2);

  const cancel = lifecycle.cancel({ jobId: create.body.jobId });
  assert.equal(cancel.statusCode, 202);
  assert.equal(cancel.body.cancelRequested, true);
});

test('benchmark MCP create persists prose type, raw response format, and an intact user rubric', { skip: dbSkipReason || false }, async () => {
  let launchArgs = null;
  const lifecycle = createBenchmarkLifecycle({
    getDb: () => db,
    resolveProject: () => ({ project: { path: process.cwd() } }),
    getConfig: () => ({ benchmarkReview: { autoTrigger: false } }),
    launchBenchmarkJobFn: (args) => { launchArgs = args; return { ok: true, jobId: args.jobId }; },
  });
  const rubric = [
    { label: 'Voice', passCondition: 'Never uses the word cure' },
    { label: 'Provider phrase', passCondition: 'Uses the provider phrase at most once and never first' },
    { label: 'Food', passCondition: 'Correctly identifies salmon' },
  ];
  const created = await lifecycle.create({
    project: 'unit', mode: 'api', type: 'prose', responseFormat: 'diff', prompt: 'Answer as Ember.',
    configs: [{ provider: 'openai', model: 'gpt-test' }], rubric, verification_cmd: 'exit 1', dryRun: true, reviewMode: 'manual',
  });
  assert.equal(created.statusCode, 201, JSON.stringify(created.body));
  assert.equal(created.body.type, 'prose');
  assert.equal(created.body.responseFormat, 'raw');
  assert.equal(launchArgs.dryRun, true);
  const job = getBenchmarkJob(db, created.body.id);
  assert.equal(job.type, 'prose');
  assert.equal(job.responseFormat, 'raw');
  assert.deepEqual(job.rubric, rubric);
  assert.equal(job.goals, null);
  assert.equal(job.verificationCmd, null);

  const withoutRubric = await lifecycle.create({
    project: 'unit', mode: 'api', type: 'prose', prompt: 'Capture only.',
    configs: [{ provider: 'openai', model: 'gpt-test' }], dryRun: true, reviewMode: 'manual',
  });
  assert.equal(withoutRubric.statusCode, 201);
  assert.match(withoutRubric.body.warning, /did not invent any/);
  assert.deepEqual(getBenchmarkJob(db, withoutRubric.body.id).rubric, []);
});

test('agentic create validates and stores parallelism; a dry run is the setup check and launches nothing', { skip: dbSkipReason || false }, async () => {
  let launches = 0;
  const gateCalls = [];
  const fakeGate = async args => {
    gateCalls.push(args);
    return { ok: true, reason: null, skipKeys: new Set(),
      report: { replayCheck: null, preflight: { rows: [{}], summary: ['grok-4.7 via grok: ready'], warnings: [] } } };
  };
  const lifecycle = createBenchmarkLifecycle({ getDb: () => db, resolveProject: () => ({ project: { path: process.cwd() } }),
    launchBenchmarkJobFn: () => { launches++; }, agenticSetupCheckFn: fakeGate });
  const body = { project: 'unit', prompt: 'Edit', mode: 'agentic', goals: ['edit', 'test', 'check'],
    configs: [{ agent: 'grok', model: 'grok-4.7', tier: 'none' }] };
  // #8670 — an agentic dryRun runs only the setup check and creates no job.
  const dry = await lifecycle.create({ ...body, dryRun: true });
  assert.equal(dry.statusCode, 200, JSON.stringify(dry.body));
  assert.equal(dry.body.jobCreated, false);
  assert.equal(dry.body.ready, true);
  assert.equal(gateCalls.length, 1);
  for (const value of [0, 17, 1.5, 'two']) assert.equal((await lifecycle.create({ ...body, maxParallel: value })).statusCode, 400);
  assert.equal(launches, 0);
  for (const [key, value] of [['maxParallel', 1], ['agentic_max_parallel', 16]]) {
    const created = await lifecycle.create({ ...body, [key]: value });
    assert.equal(created.statusCode, 201, JSON.stringify(created.body));
    assert.equal(normalizeAgenticOptions(getBenchmarkJob(db, created.body.id).config).maxParallel, value);
    let spawns = 0;
    const countSpawn = () => { spawns++; throw new Error('unexpected agent spawn'); };
    await assert.rejects(launchBenchmarkJob({ db, jobId: created.body.id, projectRoot: process.cwd(), dryRun: true,
      executorDeps: { spawnImpl: countSpawn, ptyHost: { spawnPty: countSpawn } } }), /dryRun/);
    assert.equal(spawns, 0);
    assert.equal(getBenchmarkJob(db, created.body.id).status, 'pending');
    const rerun = await lifecycle.run({ jobId: created.body.id, body: { dryRun: true } });
    assert.equal(rerun.statusCode, 200, JSON.stringify(rerun.body));
    assert.equal(rerun.body.started, false);
    assert.equal(getBenchmarkJob(db, created.body.id).status, 'pending');
  }
  assert.equal(launches, 2);
  // #8670 — numeric strings from MCP clients are coerced, not refused.
  const fromString = await lifecycle.create({ ...body, maxParallel: '3' });
  assert.equal(fromString.statusCode, 201, JSON.stringify(fromString.body));
  assert.equal(normalizeAgenticOptions(getBenchmarkJob(db, fromString.body.id).config).maxParallel, 3);
});

test('MCP lifecycle starts a saved replay with its verification override', { skip: dbSkipReason || false }, async () => {
  let launch;
  const lifecycle = createBenchmarkLifecycle({ getDb: () => db, resolveProject: () => ({ project: { path: process.cwd() } }),
    launchBenchmarkJobFn: args => { launch = args; } });
  const created = await lifecycle.create({ project: 'hereforit', replay_id: 'hereforit-1470', verify_command: 'fixture-verify',
    rows: [{ agent: 'opencode', model: 'opencode-go/deepseek-v4.1-flash', tier: 'none' }] });
  assert.equal(created.statusCode, 201, JSON.stringify(created.body));
  const job = getBenchmarkJob(db, launch.jobId);
  assert.equal(job.mode, 'agentic');
  assert.equal(job.config.replay_id, 'hereforit-1470');
  assert.equal(job.verificationCmd, 'fixture-verify');
});

test('benchmark MCP schema exposes image and response-format aliases without adding a dispatch filter', () => {
  const source = readFileSync(new URL('./mcp-server.js', import.meta.url), 'utf8');
  const toolBlock = source.slice(source.indexOf("name: 'orbit_benchmark_create'"), source.indexOf("name: 'orbit_benchmark_status'"));
  for (const field of ['replay_id', 'verify_command', 'maxParallel', 'agentic_max_parallel']) assert.ok(toolBlock.includes(field + ':'));
  assert.doesNotMatch(toolBlock, /required: \['project', 'prompt'\]/);
  assert.match(toolBlock, /images:\s*\{/);
  assert.match(toolBlock, /attachments:\s*\{/);
  assert.match(toolBlock, /responseFormat:\s*\{[^}]*enum: \['diff', 'raw'\]/);
  assert.match(toolBlock, /type:\s*\{[^}]*enum: \['code', 'prose'\]/);
  assert.match(toolBlock, /rubric:\s*\{\s*type: 'array'/);
  assert.match(toolBlock, /passCondition/);
  assert.match(toolBlock, /response_format:\s*\{[^}]*enum: \['diff', 'raw'\]/);
  assert.match(toolBlock, /MCP request bodies are limited to 100 KB/);
  assert.match(source, /benchmarkLifecycle\.create\(args\)/);
});

test('benchmark MCP create aliases reuse lifecycle image and response-format validation', { skip: dbSkipReason || false }, async () => {
  const artifactBaseDir = mkdtempSync(join(tmpdir(), 'orbit-benchmark-mcp-'));
  const dbForTest = openMemoryDb();
  dbForTest.exec(`
    CREATE TABLE benchmark_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, job_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', model TEXT, dataset TEXT, worktree_path TEXT,
      results TEXT, prompt_id INTEGER, error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      started_at DATETIME, completed_at DATETIME
    );
  `);
  const lifecycle = createBenchmarkLifecycle({
    getDb: () => dbForTest,
    resolveProject: () => ({ project: { path: process.cwd() } }),
    getConfig: () => ({ benchmarkReview: { autoTrigger: false } }),
    artifactBaseDir,
    launchBenchmarkJobFn: () => ({ ok: true }),
  });
  const image = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('mcp image fixture'),
  ]).toString('base64');
  try {
    const created = await lifecycle.create({
      project: 'unit', mode: 'api', prompt: 'Use the image.',
      configs: [{ provider: 'openai', model: 'gpt-4o' }], goals: ['use image', 'analyze image', 'complete task'],
      images: [{ name: 'fixture.png', size: Buffer.from(image, 'base64').length, data: image }], responseFormat: 'raw', reviewMode: 'manual',
    });
    assert.equal(created.statusCode, 201, JSON.stringify(created.body));
    const job = getBenchmarkJob(dbForTest, created.body.id);
    assert.equal(job.responseFormat, 'raw');
    assert.equal(job.config.attachments.length, 1);

    const responseFormatAlias = await lifecycle.create({
      project: 'unit', mode: 'api', prompt: 'Keep raw output.',
      configs: [{ provider: 'openai', model: 'gpt-4o' }], goals: ['keep output', 'preserve text', 'complete task'],
      response_format: 'raw', reviewMode: 'manual',
    });
    assert.equal(responseFormatAlias.statusCode, 201);
    assert.equal(getBenchmarkJob(dbForTest, responseFormatAlias.body.id).responseFormat, 'raw');

    const invalid = await lifecycle.create({
      project: 'unit', mode: 'api', prompt: 'Reject invalid format.', configs: [{ provider: 'openai', model: 'gpt-4o' }],
      goals: ['validate format', 'reject invalid input', 'complete task'], responseFormat: 'structured', reviewMode: 'manual',
    });
    assert.equal(invalid.statusCode, 400);
    assert.match(invalid.body.error, /responseFormat must be exactly 'diff' or 'raw'/);

    const imageOutsideApi = await lifecycle.create({
      project: 'unit', mode: 'agentic', prompt: 'Reject images.', configs: [{ provider: 'openai', model: 'gpt-4o' }],
      goals: ['reject images', 'enforce api mode', 'complete task'], images: [{ name: 'fixture.png', size: Buffer.from(image, 'base64').length, data: image }], reviewMode: 'manual',
    });
    assert.equal(imageOutsideApi.statusCode, 400);
    assert.equal(imageOutsideApi.body.error, 'Agentic image attachments require a prose benchmark.');
  } finally {
    try { dbForTest.close(); } catch { /* no-op for node:sqlite fallback */ }
    rmSync(artifactBaseDir, { recursive: true, force: true });
  }
});
