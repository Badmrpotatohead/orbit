import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const testDir = mkdtempSync(join(tmpdir(), 'orbit-api-usage-schema-'));
process.env.ORBIT_CONFIG_DIR = testDir;

let Database = null;
let setupError = null;
try {
  Database = createRequire(import.meta.url)('better-sqlite3');
} catch (err) {
  setupError = err;
}

let queue = null;
if (Database && !setupError) {
  try {
    const dbPath = join(testDir, 'queue.db');
    const oldDb = new Database(dbPath);
    oldDb.exec(`
      CREATE TABLE api_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        call_type TEXT NOT NULL,
        project TEXT,
        session_id TEXT,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        billing_source TEXT,
        cost_usd REAL
      );
    `);
    oldDb.prepare(`
      INSERT INTO api_usage (ts, provider, model, call_type, project, session_id, prompt_tokens, completion_tokens, billing_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(100, 'openai', 'gpt-test', 'legacy', 'orbit', 'sess_1', 12, 4, 'byok');
    oldDb.prepare(`
      INSERT INTO api_usage (ts, provider, model, call_type, project, session_id, prompt_tokens, completion_tokens, billing_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(110, 'openai', 'gpt-5.5', 'agent-session', 'orbit', 'sess_sub_old_cost', 1000, 1000, 'subscription');
    oldDb.exec(`UPDATE api_usage SET cost_usd = 0.123 WHERE session_id = 'sess_sub_old_cost'`);
    oldDb.prepare(`
      INSERT INTO api_usage (ts, provider, model, call_type, project, session_id, prompt_tokens, completion_tokens, billing_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(120, 'openai', 'gpt-5.5', 'agent-session', 'orbit', 'sess_sub_zero_cost', 1000, 1000, 'subscription');
    oldDb.exec(`UPDATE api_usage SET cost_usd = 0 WHERE session_id = 'sess_sub_zero_cost'`);
    oldDb.prepare(`
      INSERT INTO api_usage (ts, provider, model, call_type, project, session_id, prompt_tokens, completion_tokens, billing_source)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(130, 'anthropic', 'claude-opus-4-8', 'claude_subscription', 'orbit', 'sess_mislabeled_sub', 1500, 500, 'sivants');
    oldDb.exec(`UPDATE api_usage SET cost_usd = 5 WHERE session_id = 'sess_mislabeled_sub'`);
    oldDb.close();
    queue = await import('../src/queue.js');
  } catch (err) {
    setupError = err;
  }
}

test.after(() => {
  try { queue?.getDb().close(); } catch {}
  rmSync(testDir, { recursive: true, force: true });
});

test('api_usage migration additively adds capture columns and leaves existing rows readable', {
  skip: setupError ? `better-sqlite3 unavailable in this Node runtime: ${setupError.message}` : false,
}, async () => {
  await queue.initQueue();
  const db = queue.getDb();
  const columns = new Map(db.prepare('PRAGMA table_info(api_usage)').all().map((column) => [column.name, column]));

  for (const name of ['agent', 'task_id', 'latency_ms', 'ttft_ms', 'tokens_per_sec', 'usage_source', 'cost_flag', 'benchmark_run_id', 'imputed_usd']) {
    assert.equal(columns.has(name), true, `${name} column should exist`);
  }

  const legacy = db.prepare('SELECT * FROM api_usage WHERE call_type = ?').get('legacy');
  assert.equal(legacy.agent, null);
  assert.equal(legacy.task_id, null);
  assert.equal(legacy.latency_ms, null);
  assert.equal(legacy.ttft_ms, null);
  assert.equal(legacy.tokens_per_sec, null);
  assert.equal(legacy.usage_source, null);
  assert.equal(legacy.cost_flag, null);
  assert.equal(legacy.benchmark_run_id, null);
  assert.equal(legacy.imputed_usd, null);

  const repairedOldCost = db.prepare('SELECT cost_usd, imputed_usd FROM api_usage WHERE session_id = ?').get('sess_sub_old_cost');
  assert.equal(repairedOldCost.cost_usd, 0);
  assert.equal(repairedOldCost.imputed_usd, 0.123);

  const repairedZeroCost = db.prepare('SELECT cost_usd, imputed_usd FROM api_usage WHERE session_id = ?').get('sess_sub_zero_cost');
  assert.equal(repairedZeroCost.cost_usd, 0);
  assert.equal(repairedZeroCost.imputed_usd, 0.035);

  const repairedSubscriptionEstimate = db.prepare('SELECT billing_source, cost_usd, imputed_usd FROM api_usage WHERE session_id = ?').get('sess_mislabeled_sub');
  assert.equal(repairedSubscriptionEstimate.billing_source, 'subscription');
  assert.equal(repairedSubscriptionEstimate.cost_usd, 0);
  assert.equal(repairedSubscriptionEstimate.imputed_usd, 5);

  queue.insertApiUsage({
    ts: 200,
    provider: null,
    model: null,
    callType: 'capture-proxy',
    project: null,
    sessionId: null,
    agent: 'codex',
    taskId: 'q7539',
    prompt_tokens: null,
    completion_tokens: null,
    cache_read_input_tokens: null,
    billing_source: 'byok',
    imputed_usd: 0.01,
    usage_source: 'unsupported_estimation',
    latency_ms: 50,
    ttft_ms: 5,
    tokens_per_sec: null,
    cost_flag: 'price_missing',
    benchmark_run_id: '42',
  });

  const rows = queue.listApiUsage({ since: 0, until: 1000 });
  const captured = rows.find(row => row.call_type === 'capture_proxy');
  assert.equal(captured.agent, 'codex');
  assert.equal(captured.task_id, 'q7539');
  assert.equal(captured.usage_source, 'unsupported_estimation');
  assert.equal(captured.prompt_tokens, null);
  assert.equal(captured.completion_tokens, null);
  assert.equal(captured.cache_read_input_tokens, null);
  assert.equal(captured.billing_source, 'byok');
  assert.equal(captured.imputed_usd, 0.01);
  assert.equal(captured.latency_ms, 50);
  assert.equal(captured.ttft_ms, 5);
  assert.equal(captured.cost_flag, 'price_missing');
  assert.equal(captured.benchmark_run_id, '42');

  queue.insertApiUsage({
    ts: 201,
    provider: 'image-studio',
    model: 'flux-schnell',
    callType: 'generation',
    project: 'orbit',
    prompt_tokens: 0,
    completion_tokens: 0,
    billing_source: 'byok',
    cost_usd: null,
    imputed_usd: 0.01,
    usage_source: 'estimate',
    benchmark_run_id: '43',
  });
  const estimatedGeneration = queue.listApiUsage({ since: 0, until: 1000 }).find((row) => row.benchmark_run_id === '43');
  assert.equal(estimatedGeneration.usage_source, 'estimate');
  assert.equal(estimatedGeneration.cost_usd, null);
  assert.equal(estimatedGeneration.imputed_usd, 0.01);

  await queue.initQueue();
  const repairedAgainOldCost = db.prepare('SELECT cost_usd, imputed_usd FROM api_usage WHERE session_id = ?').get('sess_sub_old_cost');
  const repairedAgainZeroCost = db.prepare('SELECT cost_usd, imputed_usd FROM api_usage WHERE session_id = ?').get('sess_sub_zero_cost');
  const repairedAgainSubscriptionEstimate = db.prepare('SELECT billing_source, cost_usd, imputed_usd FROM api_usage WHERE session_id = ?').get('sess_mislabeled_sub');
  assert.deepEqual(repairedAgainOldCost, repairedOldCost);
  assert.deepEqual(repairedAgainZeroCost, repairedZeroCost);
  assert.deepEqual(repairedAgainSubscriptionEstimate, repairedSubscriptionEstimate);
});
