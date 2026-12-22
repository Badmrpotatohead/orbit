// Warm-context preloading: real project files, honestly sized, identical
// across the fan-out, and never a relabeled cold run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

import {
  WARM_CONTEXT_LEVELS,
  buildWarmContext,
  estimateTokens,
  orderPreloadFiles,
  warmContextSummary,
  withWarmContext,
} from '../src/benchmark-warm-context.js';
import { runBenchmarkJob } from '../src/benchmark-executor.js';
import { createBenchmarkJobV2, getBenchmarkJob } from '../src/benchmark-store.js';

const require = createRequire(import.meta.url);
const dirs = [];

// better-sqlite3 when it is built for this runtime, else node:sqlite behind the
// same thin adapter src/benchmark-review.test.js uses (dev machines usually
// have better-sqlite3 built for Electron's ABI).
function openMemoryDb() {
  try {
    const Database = require('better-sqlite3');
    const db = new Database(':memory:');
    return db;
  } catch {
    const { DatabaseSync } = require('node:sqlite');
    const raw = new DatabaseSync(':memory:');
    return {
      exec: (sql) => raw.exec(sql),
      prepare: (sql) => raw.prepare(sql),
      transaction: (fn) => (...args) => {
        raw.exec('BEGIN');
        try { const result = fn(...args); raw.exec('COMMIT'); return result; }
        catch (err) { raw.exec('ROLLBACK'); throw err; }
      },
    };
  }
}
test.after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
const tempDir = (prefix) => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; };

// A fake repo: `count` files of `chars` characters each.
function fakeRepo(count, chars, extra = {}) {
  const files = {};
  for (let index = 0; index < count; index += 1) files[`src/file-${String(index).padStart(3, '0')}.js`] = 'x'.repeat(chars);
  Object.assign(files, extra);
  return {
    listFiles: async () => Object.keys(files),
    readFile: (_root, file) => files[file] ?? null,
  };
}

test('read order: task-named files, then their neighbours, then the rest; text sources only', () => {
  const ordered = orderPreloadFiles([
    'README.md', 'lib/other.js', 'src/b.js', 'src/a.js', 'src/target.js', 'package-lock.json',
    'node_modules/x/index.js', 'assets/logo.png', 'dist/bundle.min.js',
  ], ['src/target.js']);
  assert.deepEqual(ordered, ['src/target.js', 'src/a.js', 'src/b.js', 'README.md', 'lib/other.js']);
});

test('a preload fills the budget with whole files and reports what it loaded', async () => {
  // 60 files × 4000 chars ≈ 60k tokens available; 50k load wanted.
  const repo = fakeRepo(60, 4000);
  const preload = await buildWarmContext({ projectRoot: '/repo', contextLoad: '50k', ...repo });
  assert.equal(preload.targetTokens, 50_000);
  assert.ok(preload.estimatedTokens >= 45_000 && preload.estimatedTokens <= 50_000, String(preload.estimatedTokens));
  assert.equal(preload.estimatedTokens, estimateTokens(preload.text));
  assert.ok(preload.fileCount > 40 && preload.fileCount < 60);
  assert.match(preload.text, /^Session context: /);
  assert.match(preload.text, /===== src\/file-000\.js =====\n/);
  assert.doesNotMatch(preload.text, /x{4001}/, 'no file is split or duplicated');

  const again = await buildWarmContext({ projectRoot: '/repo', contextLoad: '50k', ...repo });
  assert.equal(again.digest, preload.digest, 'same repo + task => identical preload');
});

test('a project too small for the load fails instead of running a mislabeled warm run', async () => {
  const repo = fakeRepo(10, 4000); // ≈10k tokens
  await assert.rejects(
    buildWarmContext({ projectRoot: '/repo', contextLoad: '50k', ...repo }),
    /only has about 10k tokens of readable source, not enough for the 50k context load/,
  );
  await assert.rejects(buildWarmContext({ projectRoot: '/repo', contextLoad: 'cold', ...repo }), TypeError);
});

test('the preload is prepended to the first user message, text or multimodal, as its own tagged part', () => {
  const preload = { text: 'CTX\n', estimatedTokens: 1, targetTokens: 50_000, fileCount: 1, digest: 'd' };
  const stringCase = withWarmContext([{ role: 'user', content: 'task' }], preload);
  assert.deepEqual(stringCase, [{
    role: 'user',
    content: [{ type: 'text', text: 'CTX\n', cacheBreakpoint: true }, { type: 'text', text: 'task' }],
  }]);
  const parts = withWarmContext([{ role: 'user', content: [{ type: 'text', text: 'task' }, { type: 'image', data: 'x' }] }], preload);
  assert.deepEqual(parts[0].content.map((part) => part.text ?? part.type), ['CTX\n', 'task', 'image']);
  assert.equal(parts[0].content[0].cacheBreakpoint, true, 'the preload part alone carries the cache marker');
  assert.equal(parts[0].content[1].cacheBreakpoint, undefined, 'the task part is not tagged');
  assert.deepEqual(withWarmContext([{ role: 'user', content: 'task' }], null), [{ role: 'user', content: 'task' }]);
  assert.deepEqual(warmContextSummary(preload), {
    source: 'repo-files', targetTokens: 50_000, estimatedTokens: 1, fileCount: 1, digest: 'd',
  });
  assert.equal(Object.hasOwn(warmContextSummary(preload), 'text'), false);
});

test('levels are exactly the builder options', () => {
  assert.deepEqual(Object.keys(WARM_CONTEXT_LEVELS), ['50k', '200k', '500k']);
});

// ── executor + store integration ──────────────────────────────────────────

function makeDb() {
  const db = openMemoryDb();
  db.exec(`
    CREATE TABLE benchmark_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'benchmark', status TEXT NOT NULL DEFAULT 'pending',
      model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER,
      error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, completed_at DATETIME,
      config TEXT, runs TEXT, mode TEXT DEFAULT 'api', prompt TEXT, verification_cmd TEXT,
      configs TEXT, runs_per_model INTEGER, exec_mode TEXT, cap_usd REAL,
      cancel_requested INTEGER DEFAULT 0, goals TEXT, context_mode TEXT DEFAULT 'workspace',
      memtrace_condition TEXT DEFAULT 'unknown', apply_events TEXT, response_format TEXT DEFAULT 'diff'
    );
  `);
  return db;
}

function warmJob(db, contextLoad, overrides = {}) {
  return createBenchmarkJobV2(db, {
    project: 'warm-test', prompt: 'Fix the bug.', verification_cmd: null,
    configs: [{ label: 'Model', provider: 'openai', model: 'gpt-test' }], runs_per_model: 2,
    contextLoad, ...overrides,
  }).id;
}

test('job creation refuses warm loads where no preload can be built', () => {
  const db = makeDb();
  assert.throws(() => warmJob(db, '200k', { mode: 'agentic', configs: [{ label: 'A', agent: 'claude', model: 'm', tier: 'high' }] }),
    /warm context loads are supported only for API-mode/);
  assert.throws(() => warmJob(db, '120k'), /unknown context load/);
  assert.ok(Number.isInteger(warmJob(db, '50k')));
  assert.ok(Number.isInteger(warmJob(db, 'cold')));
});

test('every warm run carries the same real preload, and none is staged for the corpus', async () => {
  const db = makeDb();
  const id = warmJob(db, '50k');
  const seen = [];
  const staged = [];
  const worktree = tempDir('orbit-warm-wt-');
  writeFileSync(join(worktree, '.keep'), '');
  const preload = { contextLoad: '50k', targetTokens: 50_000, estimatedTokens: 48_000, fileCount: 12, digest: 'abc123', text: 'PRELOADED-REPO-CONTEXT\n' };
  const result = await runBenchmarkJob(id, {
    db, projectRoot: tempDir('orbit-warm-root-'), dryRun: true,
    buildWarmContext: async ({ contextLoad }) => { assert.equal(contextLoad, '50k'); return preload; },
    dryRunResponder: (opts) => { seen.push(opts.messages); return { text: 'no change', usage: { input: 48_010, output: 3 } }; },
    createWorktree: () => ({ ok: true, path: worktree }),
    cleanupWorktree: () => ({ ok: true }),
    durableRawResponsesDir: tempDir('orbit-warm-raw-'),
    onCorpusRunCompleted: (...args) => staged.push(args),
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(seen.length, 2);
  for (const messages of seen) {
    assert.ok(Array.isArray(messages[0].content), 'a warm run always carries array content (the preload as its own part)');
    assert.equal(messages[0].content[0].cacheBreakpoint, true);
    assert.match(messages[0].content[0].text, /^PRELOADED-REPO-CONTEXT\n/);
  }
  const runs = getBenchmarkJob(db, id).runs;
  for (const run of runs) {
    assert.deepEqual(run.contextPreload, {
      source: 'repo-files', targetTokens: 50_000, estimatedTokens: 48_000, fileCount: 12, digest: 'abc123',
    });
    assert.doesNotMatch(JSON.stringify(run), /PRELOADED-REPO-CONTEXT/, 'the preload text is never persisted');
  }
  assert.equal(staged.length, 0);
});

test('a preload that cannot be built fails the job before any run starts', async () => {
  const db = makeDb();
  const id = warmJob(db, '500k');
  let calls = 0;
  const result = await runBenchmarkJob(id, {
    db, projectRoot: tempDir('orbit-warm-root-'), dryRun: true,
    buildWarmContext: async () => { throw new Error('This project only has about 80k tokens of readable source'); },
    dryRunResponder: () => { calls += 1; return { text: '' }; },
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /only has about 80k tokens/);
  assert.equal(calls, 0);
  assert.equal(getBenchmarkJob(db, id).status, 'failed');
});

test('cold jobs never build a preload and still reach the corpus hook', async () => {
  const db = makeDb();
  const id = warmJob(db, 'cold');
  let built = 0;
  const staged = [];
  const worktree = tempDir('orbit-cold-wt-');
  const result = await runBenchmarkJob(id, {
    db, projectRoot: tempDir('orbit-cold-root-'), dryRun: true,
    buildWarmContext: async () => { built += 1; return null; },
    dryRunResponder: () => ({ text: 'no change', usage: { input: 5, output: 3 } }),
    createWorktree: () => ({ ok: true, path: worktree }),
    cleanupWorktree: () => ({ ok: true }),
    durableRawResponsesDir: tempDir('orbit-cold-raw-'),
    onCorpusRunCompleted: (...args) => staged.push(args),
  });
  assert.equal(result.ok, true, result.error);
  assert.equal(built, 0);
  assert.equal(staged.length, 2);
  assert.equal(getBenchmarkJob(db, id).runs[0].contextPreload, null);
});

test('buildWarmContext reads a real repository on disk', async () => {
  const root = tempDir('orbit-warm-real-');
  for (const name of ['a.js', 'b.js', 'c.js', 'd.js', 'e.js']) writeFileSync(join(root, name), 'y'.repeat(46_000));
  writeFileSync(join(root, 'big.js'), 'z'.repeat(300 * 1024)); // over the per-file cap: skipped
  writeFileSync(join(root, 'bin.js'), Buffer.from([0x61, 0x00, 0x62])); // binary despite .js: skipped
  const preload = await buildWarmContext({
    projectRoot: root,
    contextLoad: '50k',
    listFiles: async () => ['a.js', 'b.js', 'big.js', 'bin.js', 'c.js', 'd.js', 'e.js', 'missing.js'],
  });
  assert.equal(preload.fileCount, 4, 'four whole 46k-char files fit a 200k-char budget; the fifth does not');
  assert.ok(preload.estimatedTokens >= 45_000);
  assert.doesNotMatch(preload.text, /z{10}/);
});
