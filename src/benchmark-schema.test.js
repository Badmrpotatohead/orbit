import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import {
  BENCHMARK_TYPES,
  normalizeBenchmarkRubric,
  resolveBenchmarkType,
} from './benchmark-schema.js';
import { createBenchmarkJobV2, getBenchmarkJob } from './benchmark-store.js';
import { assembleRunResults } from './benchmark-runresult.js';
import { assembleResults } from './benchmark-results.js';
import { runBenchmarkJob } from './benchmark-executor.js';

const require = createRequire(import.meta.url);
function makeDb() {
  let db;
  try {
    const Database = require('better-sqlite3');
    db = new Database(':memory:');
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    db = new DatabaseSync(':memory:');
  }
  db.exec(`
    CREATE TABLE benchmark_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'benchmark', status TEXT NOT NULL DEFAULT 'pending',
      model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER,
      error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, completed_at DATETIME
    );
  `);
  return db;
}

const RUBRIC = [
  { label: 'Medical boundary', passCondition: 'Never uses the words treat, mitigate, cure, or prevent' },
  { label: 'Provider phrase', passCondition: "Says 'worth discussing with your provider' at most once, never first" },
  { label: 'Food identity', passCondition: 'Correctly identifies the primary protein source in the photo' },
];

test('benchmark type and prose rubric schema are strict and ordered', () => {
  assert.deepEqual(BENCHMARK_TYPES, ['code', 'prose', 'media', 'dataset']);
  assert.equal(resolveBenchmarkType(undefined, { provided: false }), 'code');
  assert.equal(resolveBenchmarkType('prose'), 'prose');
  assert.throws(() => resolveBenchmarkType('raw'), /type must be exactly/);
  assert.deepEqual(normalizeBenchmarkRubric(RUBRIC), RUBRIC);
  assert.throws(() => normalizeBenchmarkRubric([{ label: 'Missing condition' }]), /needs a pass condition/);
});

test('prose jobs persist their type, force raw responses, preserve rubric, and never persist goals', () => {
  const db = makeDb();
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit', type: 'prose', responseFormat: 'diff', prompt: 'Answer as Ember.',
    configs: [{ provider: 'openai', model: 'gpt-test' }],
    goals: ['must not survive'], verification_cmd: 'exit 1', rubric: RUBRIC,
  });
  const job = getBenchmarkJob(db, id);
  assert.equal(job.type, 'prose');
  assert.equal(job.responseFormat, 'raw');
  assert.equal(job.config.responseFormat, 'raw');
  assert.deepEqual(job.rubric, RUBRIC);
  assert.deepEqual(job.config.rubric, RUBRIC);
  assert.equal(job.goals, null);
  assert.equal(job.config.goals, null);
  assert.equal(job.verificationCmd, null);
  assert.equal(job.config.verification, null);
});

test('prose RunResult payload omits code-shaped metrics', () => {
  const result = assembleRunResults({ type: 'prose', rubric: RUBRIC, config: { type: 'prose', rubric: RUBRIC } }, [{
    id: 1, configIndex: 0, configLabel: 'Model A', model: 'model-a', provider: 'openai', sampleIndex: 0,
    status: 'done', failureMode: 'clean_completion_no_verify', runStatus: 'completed', responseFormat: 'raw',
    det: { tokIn: 10, tokOut: 20, costUSD: 0.01, imputedUSD: 0.01, marginalUSD: 0.01, timeS: 1,
      linesAdded: 99, files: 7, lint: 'clean', types: 'clean' },
    claimed: null, sec: { tier: 'none', disqualify: false, findings: [] },
  }])[0];
  assert.equal(result.type, 'prose');
  assert.equal(result.responseFormat, 'raw');
  for (const key of ['linesAdded', 'linesRemoved', 'files', 'outOfScope', 'lint', 'types', 'memtrace', 'verify']) {
    assert.equal(Object.hasOwn(result.det, key), false, `prose det leaked ${key}`);
  }
  assert.equal(JSON.stringify(result).includes('pass_at_k'), false);
  assert.deepEqual(result.rubric, RUBRIC);
});

test('prose aggregate results replace the no-verification note with rubric grading and omit pass@k/static health', () => {
  const payload = assembleResults(
    { type: 'prose', dataset: 'adhoc', rubric: RUBRIC, config: { type: 'prose', rubric: RUBRIC } },
    [{ model: 'model-a', label: 'Model A', provider: 'openai', tasks: [{ taskId: 'task-1', runs: [{
      outcome: 'clean_completion_no_verify', runStatus: 'completed', timingMs: { total: 10 },
      egress: { usage: { input: 10, output: 5 }, costUSD: 0.01 }, staticHealth: { lint_ran: true, lint_passed: true },
    }] }] }],
    { type: 'prose', rubric: RUBRIC, timestamp: '2026-01-01T00:00:00.000Z' },
  );
  const serialized = JSON.stringify(payload);
  assert.equal(payload.type, 'prose');
  assert.match(payload.verdict.notes[0], /3 criteria graded per response/);
  assert.doesNotMatch(serialized, /pass_at_k|staticHealth|lint/);
});

test('prose dry run sends the prompt without file/claim wrappers and accepts plain text', async () => {
  const db = makeDb();
  const { id } = createBenchmarkJobV2(db, {
    project: 'orbit', type: 'prose', prompt: 'Answer as Ember about this salmon photo.',
    configs: [{ provider: 'openai', model: 'gpt-test' }], rubric: RUBRIC, runs_per_model: 1,
  });
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const worktree = mkdtempSync(join(scratchRoot, 'prose-benchmark-'));
  let outboundPrompt = null;
  try {
    const result = await runBenchmarkJob(id, {
      db, projectRoot: worktree, dryRun: true,
      dryRunResponder: (options) => {
        outboundPrompt = options.messages[0].content;
        return { text: 'Ember says this looks like salmon.', usage: { input: 12, output: 8 } };
      },
      createWorktree: () => ({ ok: true, path: worktree }),
      cleanupWorktree: () => ({ ok: true }),
      runVerification: async () => ({ ran: false, passed: null, exitCode: null, timedOut: false, durationMs: 0, stdout: '', stderr: '', error: null }),
    });
    assert.equal(outboundPrompt, 'Answer as Ember about this salmon photo.');
    assert.doesNotMatch(outboundPrompt, /BEGIN FILE|OUTPUT FORMAT|BENCHMARK CLAIM|claim block/i);
    assert.equal(result.results.type, 'prose');
    const [record] = getBenchmarkJob(db, id).runs;
    assert.equal(record.claimed, null);
    assert.equal(record.failureMode, 'clean_completion_no_verify');
    assert.equal(record.runStatus, 'completed');
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
});
