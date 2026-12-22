import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { calculateApiUsageCost } from '../src/api-usage-cost.js';
import { DEFAULT_API_PRICING } from '../src/config.js';

const dbPath = process.argv[2] || join(homedir(), '.orbit', 'queue.db');
const maxAttempts = 8;
const baseBackoffMs = 50;

function sleep(ms) {
  const view = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(view, 0, 0, ms);
}

function isBusyError(err) {
  const message = String(err?.message || err || '');
  return err?.code === 'SQLITE_BUSY' || /database is locked|SQLITE_BUSY/i.test(message);
}

function usageSnapshot(db) {
  return db.prepare(`
    SELECT
      COUNT(*) AS rows,
      SUM(COALESCE(prompt_tokens, 0)) AS prompt_tokens,
      SUM(COALESCE(completion_tokens, 0)) AS completion_tokens,
      SUM(COALESCE(cache_read_input_tokens, 0)) AS cache_read_input_tokens
    FROM api_usage
  `).get();
}

function nullableCostCount(db) {
  return db.prepare('SELECT COUNT(*) AS count FROM api_usage WHERE cost_usd IS NULL').get().count;
}

function isPricedModel(model) {
  const rates = DEFAULT_API_PRICING[String(model || '')];
  return rates && typeof rates === 'object';
}

function runBackfill(db) {
  const beforeNull = nullableCostCount(db);
  const beforeUsage = usageSnapshot(db);
  const rows = db.prepare(`
    SELECT id, model, prompt_tokens, completion_tokens, COALESCE(cache_read_input_tokens, 0) AS cache_read_input_tokens
    FROM api_usage
    WHERE cost_usd IS NULL
      AND prompt_tokens IS NOT NULL
      AND completion_tokens IS NOT NULL
    ORDER BY id
  `).all();

  let backfilled = 0;
  let backfilledSum = 0;
  let unpricedModel = 0;
  let missingTokens = beforeNull - rows.length;
  const samples = [];
  const update = db.prepare('UPDATE api_usage SET cost_usd = ? WHERE id = ? AND cost_usd IS NULL');

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const row of rows) {
      if (!isPricedModel(row.model)) {
        unpricedModel++;
        continue;
      }
      const cost = calculateApiUsageCost({
        pricing: DEFAULT_API_PRICING,
        model: row.model,
        promptTokens: row.prompt_tokens,
        completionTokens: row.completion_tokens,
        cacheReadInputTokens: row.cache_read_input_tokens,
        warn: null,
      });
      const result = update.run(cost, row.id);
      if (result.changes > 0) {
        backfilled++;
        backfilledSum += cost;
        if (samples.length < 5) {
          samples.push({
            id: row.id,
            model: row.model,
            prompt_tokens: row.prompt_tokens,
            completion_tokens: row.completion_tokens,
            cache_read_input_tokens: row.cache_read_input_tokens,
            cost_usd: cost,
          });
        }
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }

  const afterNull = nullableCostCount(db);
  const afterUsage = usageSnapshot(db);
  return {
    dbPath,
    null_cost_rows_before: beforeNull,
    backfilled_rows: backfilled,
    left_null: afterNull,
    left_null_reasons: {
      unpriced_model: unpricedModel,
      missing_tokens: Math.max(0, missingTokens),
      concurrent_or_other: Math.max(0, afterNull - unpricedModel - Math.max(0, missingTokens)),
    },
    backfilled_cost_sum_usd: backfilledSum,
    token_snapshot_before: beforeUsage,
    token_snapshot_after: afterUsage,
    sample_backfilled_rows: samples,
    pricing_source: 'DEFAULT_API_PRICING',
    cost_function: 'calculateApiUsageCost',
    updated_columns: ['cost_usd'],
  };
}

const db = new DatabaseSync(dbPath);
try {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = runBackfill(db);
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = 0;
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (!isBusyError(err) || attempt === maxAttempts) break;
      const waitMs = baseBackoffMs * attempt;
      console.warn(`[api-usage-backfill] queue.db busy; retrying attempt ${attempt + 1}/${maxAttempts} after ${waitMs}ms`);
      sleep(waitMs);
    }
  }
  if (lastErr) {
    console.error(`[api-usage-backfill] failed: ${lastErr?.message || lastErr}`);
    process.exitCode = 1;
  }
} finally {
  db.close();
}
