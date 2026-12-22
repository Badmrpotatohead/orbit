import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git as sanitizedGit } from './helpers/git.mjs';

import {
  canonicalModelKey,
  classifyBenchmarkRunReason,
  resolveBenchmarkConfigs,
  resolveBenchmarkModel,
  resolveBenchmarkRate,
  resolveCuratedBenchmarkModels,
} from '../src/benchmark-model-resolver.js';
import { callModel } from '../src/benchmark-egress.js';
import { buildProviderRequestBody, convertProviderMessages } from '../src/provider-message-format.js';
import { createBenchmarkJobV2, getBenchmarkJob } from '../src/benchmark-store.js';
import {
  createRunRows,
  listJobRuns,
  markRunFinished, markRunStarted,
  summarizeBenchmarkRuns,
} from '../src/benchmark-run-store.js';
import { aggregateTaskPassAtK } from '../src/benchmark-verify.js';
import { launchBenchmarkJob } from '../src/benchmark-runner.js';

function openMemoryDb() {
  const require = createRequire(import.meta.url);
  const { DatabaseSync } = require('./helpers/sqlite.cjs');
  const raw = new DatabaseSync(':memory:');
  return {
    exec: (sql) => raw.exec(sql),
    prepare: (sql) => raw.prepare(sql),
    transaction: (fn) => {
      const invoke = (begin, args) => {
        raw.exec(begin);
        try {
          const result = fn(...args);
          raw.exec('COMMIT');
          return result;
        } catch (error) {
          raw.exec('ROLLBACK');
          throw error;
        }
      };
      const transaction = (...args) => invoke('BEGIN', args);
      transaction.immediate = (...args) => invoke('BEGIN IMMEDIATE', args);
      return transaction;
    },
  };
}

function makeDb() {
  const db = openMemoryDb();
  db.exec(`
    CREATE TABLE benchmark_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'benchmark',
      status TEXT NOT NULL DEFAULT 'pending',
      model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER,
      error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      started_at DATETIME, completed_at DATETIME
    );
  `);
  return db;
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-5792-'));
  const git = (...args) => sanitizedGit(dir, args);
  git('init');
  git('config', 'user.email', 'benchmark-5792@test.local');
  git('config', 'user.name', 'Benchmark 5792');
  writeFileSync(join(dir, 'fixture.txt'), 'before\n');
  git('add', 'fixture.txt');
  git('commit', '-m', 'seed');
  return dir;
}

const appConfig = {
  modelTiers: {
    low: { provider: 'openai', model: 'gpt-5.6-luna', effort: 'high', authMode: 'subscription' },
    medium: { provider: 'openai', model: 'gpt-5.6-terra', effort: 'medium', authMode: 'subscription' },
    high: { provider: 'openai', model: 'gpt-5.6-sol', effort: 'high', authMode: 'subscription' },
    ludicrous: { provider: 'openai', model: 'gpt-5.6-sol', effort: 'high', authMode: 'subscription' },
    coordinatorReview: { provider: 'openai', model: 'gpt-5.6-sol', effort: 'high', authMode: 'subscription' },
  },
  settings: {
    modelState: {
      openai: [
        { id: 'gpt-5.6-luna', provider: 'openai', category: 'chat', curated: true },
        { id: 'gpt-5.6-terra', provider: 'openai', category: 'chat', curated: true },
        { id: 'gpt-5.6-sol', provider: 'openai', category: 'chat', curated: true },
      ],
      google: [{ id: 'gemini-3.1-pro-preview', provider: 'google', category: 'chat', curated: true }],
      anthropic: [
        { id: 'claude-sonnet-5', provider: 'anthropic', category: 'chat', curated: true },
        { id: 'claude-sonnet-5-5', provider: 'anthropic', category: 'chat', curated: true },
        { id: 'claude-opus-5-5', provider: 'anthropic', category: 'chat', curated: true },
        { id: 'claude-haiku-5-5', provider: 'anthropic', category: 'chat', curated: true },
      ],
      xai: [{ id: 'grok-4.6', provider: 'xai', category: 'chat', curated: true }],
    },
  },
};

test('canonical identity resolves provider/model aliases and all four target models', () => {
  assert.equal(canonicalModelKey('gemini', 'gemini-3.1-pro'), 'google:gemini-3.1-pro-preview');
  assert.equal(canonicalModelKey('openai', 'gpt-5.6-sol'), 'openai:gpt-5.6-sol');
  assert.equal(canonicalModelKey('openai', 'gpt-5.6'), 'openai:gpt-5.6-sol');
  assert.equal(canonicalModelKey('anthropic', 'claude-sonnet-5'), 'anthropic:claude-sonnet-5');
  assert.equal(canonicalModelKey('x-ai', 'grok-4.6'), 'xai:grok-4.6');

  for (const [provider, model] of [
    ['openai', 'gpt-5.6-sol'],
    ['google', 'gemini-3.1-pro-preview'],
    ['anthropic', 'claude-sonnet-5'],
    ['xai', 'grok-4.6'],
  ]) {
    const resolved = resolveBenchmarkModel({ provider, model }, appConfig);
    assert.equal(resolved.modelKey, `${provider}:${model}`);
    assert.equal(resolved.catalogAvailability, true);
    assert.equal(resolved.benchmarkSupport, 'supported');
    assert.equal(resolved.visionCapability.effective, 'supported');
  }
});

test('registry-known aliases retain canonical identity and declared vision capability', () => {
  const alias = resolveBenchmarkModel({ provider: 'gemini', model: 'gemini-3.1-pro' }, appConfig);
  assert.equal(alias.model, 'gemini-3.1-pro-preview');
  assert.equal(alias.modelKey, 'google:gemini-3.1-pro-preview');
  assert.equal(alias.visionCapability.effective, 'supported');

  const textOnly = resolveBenchmarkModel({ provider: 'openai', model: 'gpt-4o-mini' }, appConfig);
  assert.equal(textOnly.visionCapability.model, 'unsupported');
  assert.equal(textOnly.visionCapability.effective, 'unsupported');
});

test('curated slot membership deduplicates by canonical key and preserves every role', () => {
  const defaults = resolveCuratedBenchmarkModels(appConfig);
  assert.equal(defaults.length, 3);
  const sol = defaults.find((row) => row.modelKey === 'openai:gpt-5.6-sol');
  assert.deepEqual(sol.curatedRoles, ['high', 'ludicrous', 'coordinatorReview']);

  const differentSettings = resolveBenchmarkConfigs([
    { provider: 'openai', model: 'gpt-5.6-sol', authMode: 'api' },
    { provider: 'openai', model: 'gpt-5.6-sol', authMode: 'subscription' },
  ], appConfig);
  assert.equal(differentSettings.length, 2, 'explicitly different settings remain separate');
});

test('typed rate resolver prefers per-token catalog rates and converts fallback exactly once', () => {
  assert.deepEqual(
    resolveBenchmarkRate(
      { provider: 'openai', model: 'priced' },
      { priceTable: { priced: { provider: 'openai', input: 0, output: 0 } }, modelRates: {} },
    ),
    { inputUsdPerToken: 0, outputUsdPerToken: 0, source: 'catalog' },
  );
  assert.deepEqual(
    resolveBenchmarkRate(
      { provider: 'xai', model: 'fallback-only' },
      { priceTable: {}, modelRates: { 'fallback-only': { input: 2, output: 8, cachedInput: 1 } } },
    ),
    { inputUsdPerToken: 0.000002, outputUsdPerToken: 0.000008, source: 'model-rates-fallback' },
  );
  assert.deepEqual(
    resolveBenchmarkRate({ provider: 'anthropic', model: 'claude-sonnet-5' }, { priceTable: {} }),
    { inputUsdPerToken: 0.000002, outputUsdPerToken: 0.00001, source: 'model-rates-fallback' },
  );
  assert.deepEqual(
    resolveBenchmarkRate({ provider: 'xai', model: 'grok-4.6' }, { priceTable: {} }),
    { inputUsdPerToken: 0.000002, outputUsdPerToken: 0.000006, source: 'model-rates-fallback' },
  );
  assert.deepEqual(
    resolveBenchmarkRate(
      { provider: 'xai', model: 'missing' },
      { priceTable: {}, modelRates: {} },
    ),
    { inputUsdPerToken: null, outputUsdPerToken: null, source: 'missing' },
  );
});

test('requested-row invariant persists valid, unsupported, and unknown rows before terminal preflight', () => {
  const db = makeDb();
  const requested = resolveBenchmarkConfigs([
    { label: 'valid', provider: 'openai', model: 'gpt-5.6-sol' },
    { label: 'unsupported', provider: 'future-provider', model: 'future-model' },
    { label: 'unknown', provider: 'openai', model: 'unknown-future-model' },
  ], appConfig);
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit',
    prompt: 'Return a response.',
    configs: requested,
    runs_per_model: 1,
    catalogConfig: appConfig,
  });
  const job = getBenchmarkJob(db, id);
  const runIds = createRunRows(db, id, job.configs, 1);
  assert.equal(runIds.length, requested.length);
  assert.equal(listJobRuns(db, id).length, requested.length);

  markRunStarted(db, runIds[0]);
  markRunFinished(db, runIds[0], {
    status: 'done', failureMode: 'clean_completion_no_verify',
    runStatus: 'completed', runReason: null, costStatus: 'available',
  });
  markRunStarted(db, runIds[1]);
  markRunFinished(db, runIds[1], {
    status: 'abandoned', failureMode: 'abandoned',
    runStatus: 'skipped', runReason: 'unknown_model', costStatus: 'unavailable',
  });
  markRunStarted(db, runIds[2]);
  markRunFinished(db, runIds[2], {
    status: 'failed', failureMode: 'api_error',
    runStatus: 'failed', runReason: 'provider_error', costStatus: 'unavailable',
  });
  const rows = listJobRuns(db, id);
  assert.equal(rows.every((row) => row.runStatus && row.costStatus), true);
  assert.deepEqual(summarizeBenchmarkRuns(rows), {
    requested: 3, attempted: 2, completed: 1, skipped: 1, failed: 1,
  });
});

test('unknown vision is attempted and preserves the provider failure category', async () => {
  const unknown = resolveBenchmarkModel({ provider: 'openai', model: 'unknown-future-model' }, appConfig);
  assert.equal(unknown.visionCapability.effective, 'unknown');
  const result = await callModel({
    provider: 'future-provider',
    model: 'vision-ish-model',
    messages: [{ role: 'user', content: [{ type: 'image', data: 'AA==' }] }],
  });
  assert.equal(result.ok, false);
  assert.equal(classifyBenchmarkRunReason(result.error), 'unknown_model');
  assert.notEqual(classifyBenchmarkRunReason(result.error), 'no_vision');
});

test('missing rate does not block execution and reports cost unavailable', async () => {
  const result = await callModel({
    provider: 'xai',
    model: 'unpriced-but-runnable',
    messages: [{ role: 'user', content: 'hello' }],
    dryRun: true,
    dryRunResponder: () => ({ text: 'ok', usage: { input: 10, output: 5 } }),
    rateOptions: { priceTable: {}, modelRates: {} },
  });
  assert.equal(result.ok, true);
  assert.equal(result.costUSD, null);
  assert.equal(result.costStatus, 'unavailable');
  assert.equal(result.pricingAvailability.source, 'missing');
});

test('legacy rows remain readable and skipped rows are excluded from pass-rate n', () => {
  const db = makeDb();
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit',
    prompt: 'Legacy compatibility.',
    configs: [{ label: 'Historical Label', provider: 'openai', model: 'gpt-5.5' }],
  });
  const [runId] = createRunRows(db, id, [{ label: 'Historical Label', provider: 'openai', model: 'gpt-5.5' }], 1);
  db.prepare(`
    UPDATE benchmark_runs
    SET status = 'abandoned', failure_mode = 'abandoned',
        error = 'Historical Label cannot read images and was skipped',
        run_status = NULL, run_reason = NULL, cost_status = NULL
    WHERE id = ?
  `).run(runId);
  const [legacy] = listJobRuns(db, id);
  assert.equal(legacy.configLabel, 'Historical Label');
  assert.equal(legacy.runStatus, 'skipped');
  assert.equal(legacy.runReason, 'no_vision');

  const aggregate = aggregateTaskPassAtK([
    { runStatus: 'skipped', outcome: 'abandoned', verification: null },
    { runStatus: 'completed', outcome: 'clean_completion', verification: { ran: true, passed: true } },
  ], [1]);
  assert.equal(aggregate.n, 1);
  assert.equal(aggregate.c, 1);
  assert.equal(aggregate.pass_at_k[0].value, 1);
});

test('whole launch path keeps one explicit row per requested model and reaches canonical adapters', async () => {
  const db = makeDb();
  const projectRoot = makeRepo();
  const configs = [
    { provider: 'openai', model: 'gpt-5.6-sol' },
    { provider: 'gemini', model: 'gemini-3.1-pro' },
    { provider: 'anthropic', model: 'claude-sonnet-5' },
    { provider: 'xai', model: 'grok-4.6' },
    { provider: 'future-provider', model: 'future-model' },
  ];
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit',
    prompt: 'Update fixture.txt.',
    configs,
    runs_per_model: 1,
    catalogConfig: appConfig,
  });
  const calls = [];
  const validDiff = `\`\`\`diff
diff --git a/fixture.txt b/fixture.txt
--- a/fixture.txt
+++ b/fixture.txt
@@ -1 +1 @@
-before
+after
\`\`\``;
  try {
    const result = await launchBenchmarkJob({
      db,
      jobId: id,
      projectRoot,
      dryRun: true,
      dryRunResponder: (opts) => {
        calls.push({
          provider: opts.provider,
          adapterProvider: opts.benchConfig?.adapterProvider,
          model: opts.model,
        });
        return { text: validDiff, usage: { input: 10, output: 5 } };
      },
    });
    assert.equal(result.ok, true);
    const rows = listJobRuns(db, id);
    assert.equal(rows.length, configs.length);
    assert.equal(rows.every((row) => row.runStatus && row.costStatus), true);
    assert.deepEqual(summarizeBenchmarkRuns(rows), {
      requested: 5, attempted: 4, completed: 4, skipped: 1, failed: 0,
    });
    assert.deepEqual(calls.map((call) => [call.provider, call.model]), [
      ['openai', 'gpt-5.6-sol'],
      ['gemini', 'gemini-3.1-pro-preview'],
      ['anthropic', 'claude-sonnet-5'],
      ['xai', 'grok-4.6'],
    ]);
    assert.deepEqual(calls.map((call) => call.adapterProvider), ['openai', 'gemini', 'anthropic', 'xai']);
    assert.equal(rows.find((row) => row.model === 'future-model').runReason, 'unknown_model');
    assert.equal(rows.find((row) => row.model === 'claude-sonnet-5').costStatus, 'available');
    assert.equal(rows.find((row) => row.model === 'grok-4.6').costStatus, 'available');
  } finally {
    rmSync(projectRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});

test('Sonnet 5.5 none dry-run job previews between_tools request payload', async () => {
  const db = makeDb();
  const projectRoot = makeRepo();
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit',
    prompt: 'Update fixture.txt.',
    configs: [{ provider: 'anthropic', model: 'claude-sonnet-5-5', effort: 'none' }],
    runs_per_model: 1,
    catalogConfig: appConfig,
  });
  const validDiff = `\`\`\`diff
diff --git a/fixture.txt b/fixture.txt
--- a/fixture.txt
+++ b/fixture.txt
@@ -1 +1 @@
-before
+after
\`\`\``;
  let requestPayload;
  try {
    const result = await launchBenchmarkJob({
      db,
      jobId: id,
      projectRoot,
      dryRun: true,
      dryRunResponder: (opts) => {
        requestPayload = buildProviderRequestBody(opts.provider, {
          model: opts.model,
          providerMessages: convertProviderMessages(opts.provider, opts.messages),
          systemPrompt: opts.systemPrompt || '',
          stream: false,
          effort: opts.effort,
        });
        return { text: validDiff, usage: { input: 10, output: 5 } };
      },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(requestPayload.thinking, { type: 'between_tools' });
  } finally {
    rmSync(projectRoot, { recursive: true, force: true, maxRetries: 3 });
  }
});
