import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

import { normalizeAgenticOptions } from '../src/benchmark-agentic-executor.js';
import { createBenchmarkJobV2, getBenchmarkJob } from '../src/benchmark-store.js';
import { createBenchmarkLifecycle, normalizeBenchmarkCreateBody } from '../src/routes/benchmark.js';

const Database = createRequire(import.meta.url)('better-sqlite3');

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE benchmark_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
    job_type TEXT NOT NULL DEFAULT 'benchmark', status TEXT NOT NULL DEFAULT 'pending',
    model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER,
    error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, completed_at DATETIME
  )`);
  return db;
}

function input(overrides = {}) {
  return {
    project: 'fixture',
    mode: 'agentic',
    prompt: 'Edit the fixture.',
    configs: [{ agent: 'claude', model: 'claude-haiku-5-5', tier: 'none' }],
    ...overrides,
  };
}

test('agenticTimeoutMinutes is persisted as executor milliseconds and the REST normalizer preserves its alias', () => {
  const db = makeDb();
  try {
    const { id } = createBenchmarkJobV2(db, input({ agenticTimeoutMinutes: 25 }));
    assert.equal(getBenchmarkJob(db, id).config.agentic_timeout_ms, 1_500_000);
    assert.equal(normalizeAgenticOptions(getBenchmarkJob(db, id).config).timeoutMs, 1_500_000);
    assert.equal(normalizeBenchmarkCreateBody({ agentic_timeout_ms: '25' }).agentic_timeout_ms, 25);
  } finally {
    db.close();
  }
});

test('REST creation accepts the timeout and rejects invalid values with a plain validation message', async () => {
  const db = makeDb();
  try {
    const lifecycle = createBenchmarkLifecycle({
      getDb: () => db,
      resolveProject: () => ({ project: { path: process.cwd() } }),
      launchBenchmarkJobFn: async () => ({ ok: true }),
    });
    const created = await lifecycle.create(input({ goals: ['edit', 'verify', 'finish'], agenticTimeoutMinutes: 25 }));
    assert.equal(created.statusCode, 201);
    assert.equal(getBenchmarkJob(db, created.body.id).config.agentic_timeout_ms, 1_500_000);

    for (const value of [0, 61, 1.5, '1.5', 'minutes']) {
      assert.throws(() => createBenchmarkJobV2(db, input({ agenticTimeoutMinutes: value })), {
        message: `agenticTimeoutMinutes must be a whole number from 1 to 60 (got ${JSON.stringify(value)})`,
      });
    }
  } finally {
    db.close();
  }
});

test('omitting the timeout preserves the 15-minute executor default and API jobs do not store it', () => {
  const db = makeDb();
  try {
    const omitted = createBenchmarkJobV2(db, input());
    assert.equal(getBenchmarkJob(db, omitted.id).config.agentic_timeout_ms, undefined);
    assert.equal(normalizeAgenticOptions(getBenchmarkJob(db, omitted.id).config).timeoutMs, 900_000);

    const api = createBenchmarkJobV2(db, input({ mode: 'api', agenticTimeoutMinutes: 25, configs: [{ provider: 'openai', model: 'gpt-test' }] }));
    assert.equal(getBenchmarkJob(db, api.id).config.agentic_timeout_ms, undefined);
  } finally {
    db.close();
  }
});

test('MCP benchmark creation exposes the minute timeout and snake-case alias', () => {
  const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  const create = source.slice(source.indexOf("name: 'orbit_benchmark_create'"), source.indexOf("name: 'orbit_benchmark_status'"));
  assert.match(create, /agenticTimeoutMinutes:\s*\{[^}]*type: 'integer'[^}]*minimum: 1[^}]*maximum: 60/);
  assert.match(create, /agentic_timeout_ms:\s*\{[^}]*type: 'integer'[^}]*minimum: 1[^}]*maximum: 60/);
});
